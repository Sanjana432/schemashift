import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";

export const SEED_ROWS = 240;
export const ACTIONS = ["start", "batch", "append", "revise", "drift", "repair", "cutover"] as const;
export type Action = typeof ACTIONS[number];
type Phase = "source" | "dual" | "target";
type Control = { phase: Phase; cursor: number; ceiling: number };
type Executor = Pick<PGlite, "exec" | "query">;
type Difference = { order_id: number; problem: "missing" | "extra" | "different" };
type Audit = { seq: number; action: string; detail: string };

export class GateClosed extends Error {}

const SCHEMA = await readFile(new URL("./schema.sql", import.meta.url), "utf8");
const PARITY = [
  "SELECT coalesce(l.order_id,t.order_id) AS order_id,",
  "CASE WHEN l.order_id IS NULL THEN 'extra' WHEN t.order_id IS NULL THEN 'missing' ELSE 'different' END AS problem",
  "FROM legacy_orders l FULL JOIN target_orders t USING (order_id)",
  "WHERE l.order_id IS NULL OR t.order_id IS NULL OR",
  "(l.email,l.amount_minor,l.status,l.revision) IS DISTINCT FROM (t.email,t.amount_minor,t.status,t.revision)",
].join(" ");

export async function openMigration(dataDir?: string) {
  const db = new PGlite(dataDir);
  try {
    await db.transaction(async trx => {
      await trx.exec(SCHEMA);
      const created = await trx.query("INSERT INTO rollout(singleton) VALUES(true) ON CONFLICT DO NOTHING RETURNING singleton");
      if (created.rows.length) {
        await trx.query(
          "INSERT INTO legacy_orders SELECT n, 'customer-'||((n-1)%32+1)||'@example.test', 500+(n*79)%12000, CASE WHEN n%3=0 THEN 'open' ELSE 'paid' END, 1 FROM generate_series(1,$1::integer)n",
          [SEED_ROWS],
        );
        await event(trx, "seed", "Loaded " + SEED_ROWS + " fictional orders.");
      }
    });
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}

export async function control(db: Executor, lock = false) {
  const result = await db.query<Control>(
    "SELECT phase,cursor,ceiling FROM rollout WHERE singleton" + (lock ? " FOR UPDATE" : ""),
  );
  return result.rows[0];
}

async function event(db: Executor, action: string, detail: string) {
  await db.query("INSERT INTO rollout_events(action,detail) VALUES ($1,$2)", [action, detail]);
}

export async function snapshot(db: Executor) {
  const state = await control(db);
  const stats = (await db.query<{ source: number; target: number; customers: number }>(
    "SELECT (SELECT count(*) FROM legacy_orders)::integer AS source, (SELECT count(*) FROM normalized_orders)::integer AS target, (SELECT count(*) FROM customers)::integer AS customers",
  )).rows[0];
  const recent = (await db.query<Audit>("SELECT seq,action,detail FROM rollout_events ORDER BY seq DESC LIMIT 12")).rows;
  const parity = state.phase === "target" ? null : {
    count: (await db.query<{ n: number }>("SELECT count(*)::integer n FROM (" + PARITY + ") x")).rows[0].n,
    examples: (await db.query<Difference>(PARITY + " ORDER BY (CASE WHEN l.order_id IS NULL OR t.order_id IS NULL THEN 1 ELSE 0 END), order_id LIMIT 8")).rows,
  };
  return { ...state, ...stats, parity, recent };
}

export async function operate(db: PGlite, action: Action, batch = 60) {
  if (!ACTIONS.includes(action)) throw new RangeError("Choose a supported migration action.");
  if (!Number.isInteger(batch) || batch < 1 || batch > 100) throw new RangeError("Batch size must be 1–100 rows.");
  return db.transaction(async trx => {
    const current = await control(trx, true);
    switch (action) {
      case "start": {
        if (current.phase !== "source") throw new GateClosed("Dual writes can start from the legacy phase.");
        await trx.exec("UPDATE rollout SET phase='dual', ceiling=(SELECT coalesce(max(order_id),0) FROM legacy_orders) WHERE singleton");
        await event(trx, action, "Dual writes enabled. Captured the backfill high-water mark.");
        break;
      }
      case "append":
      case "revise": {
        const target = current.phase === "target";
        const relation = target ? "normalized_orders" : "legacy_orders";
        const { id } = (await trx.query<{ id: number }>("SELECT max(order_id) AS id FROM " + relation)).rows[0];
        if (action === "revise") {
          await trx.query("UPDATE " + relation + " SET amount_minor=amount_minor+125, revision=revision+1 WHERE order_id=$1", [id]);
        } else if (target) {
          await trx.query("INSERT INTO normalized_orders SELECT $1,customer_id,3450,'paid',1 FROM normalized_orders WHERE order_id=$2", [id + 1, id]);
        } else {
          await trx.query("INSERT INTO legacy_orders SELECT $1,email,3450,'paid',1 FROM legacy_orders WHERE order_id=$2", [id + 1, id]);
        }
        await event(trx, action, (action === "append" ? "Created order " + (id + 1) : "Revised order " + id) + " in " + current.phase + " mode.");
        break;
      }
      case "batch": {
        if (current.phase !== "dual") throw new GateClosed("Backfill runs in dual-write mode.");
        if (current.cursor >= current.ceiling) throw new GateClosed("Backfill reached its high-water mark.");
        const { rows } = await trx.query<{ order_id: number }>(
          "SELECT order_id, mirror_order(l) FROM legacy_orders l WHERE order_id>$1 AND order_id<=$2 ORDER BY order_id LIMIT $3",
          [current.cursor, current.ceiling, batch],
        );
        const cursor = rows.at(-1)?.order_id ?? current.ceiling;
        await trx.query("UPDATE rollout SET cursor=$1 WHERE singleton", [cursor]);
        await event(trx, action, "Copied or replayed " + rows.length + " orders. Saved checkpoint " + cursor + ".");
        break;
      }
      case "drift": {
        if (current.phase !== "dual") throw new GateClosed("The drift demo runs in dual-write mode.");
        const changed = await trx.query<{ order_id: number }>(
          "UPDATE normalized_orders SET amount_minor=amount_minor+7 WHERE order_id=(SELECT min(order_id) FROM normalized_orders) RETURNING order_id",
        );
        if (!changed.rows.length) throw new GateClosed("Copy at least one order first.");
        await event(trx, action, "Changed the target amount on order " + changed.rows[0].order_id + " by 7 minor units.");
        break;
      }
      case "repair": {
        if (current.phase !== "dual" || current.cursor < current.ceiling) throw new GateClosed("Finish the backfill before repairing parity.");
        await trx.exec("SELECT mirror_order(l) FROM legacy_orders l JOIN (" + PARITY + ") d USING (order_id) WHERE d.problem <> 'extra'");
        await trx.exec("DELETE FROM normalized_orders n WHERE NOT EXISTS (SELECT FROM legacy_orders l WHERE l.order_id=n.order_id)");
        await event(trx, action, "Replayed source rows for parity differences.");
        break;
      }
      case "cutover": {
        if (current.phase !== "dual" || current.cursor < current.ceiling) throw new GateClosed("Complete the backfill before cutover.");
        if ((await trx.query(PARITY + " LIMIT 1")).rows.length) throw new GateClosed("Cutover blocked because source and target differ.");
        await trx.exec("UPDATE rollout SET phase='target' WHERE singleton");
        await event(trx, action, "Parity verified. New writes now use the normalized schema.");
      }
    }
    return snapshot(trx);
  });
}
