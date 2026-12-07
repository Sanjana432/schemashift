import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMigration, operate, snapshot, GateClosed, SEED_ROWS } from "../migration.mts";

test("backfill, transactional dual writing, parity rejection and target-only cutover", async () => {
  const db = await openMigration();
  try {
    const initial = await snapshot(db);
    assert.equal(initial.source, SEED_ROWS);
    assert.equal(initial.target, 0);
    await assert.rejects(operate(db, "cutover"), GateClosed);
    await operate(db, "start");
    const first = await operate(db, "batch", 80);
    assert.equal(first.cursor, 80);
    assert.equal(first.target, 80);
    const appended = await operate(db, "append");
    assert.equal(appended.source, SEED_ROWS + 1);
    assert.equal(appended.target, 81);
    await operate(db, "revise");
    await operate(db, "batch", 80);
    const copied = await operate(db, "batch", 80);
    assert.equal(copied.cursor, SEED_ROWS);
    assert.equal(copied.parity?.count, 0);
    const drifted = await operate(db, "drift");
    assert.equal(drifted.parity?.count, 1);
    assert.equal(drifted.parity?.examples[0].problem, "different");
    await assert.rejects(operate(db, "cutover"), /source and target differ/);
    assert.equal((await snapshot(db)).phase, "dual");
    assert.equal((await operate(db, "repair")).parity?.count, 0);
    assert.equal((await operate(db, "cutover")).phase, "target");
    const targetWrite = await operate(db, "append");
    assert.equal(targetWrite.source, SEED_ROWS + 1);
    assert.equal(targetWrite.target, SEED_ROWS + 2);
  } finally {
    await db.close();
  }
});

test("disk journal preserves a partial checkpoint and resumes without duplicate rows", async () => {
  const dir = await mkdtemp(join(tmpdir(), "schemashift-test-"));
  let db = await openMigration(dir);
  try {
    await operate(db, "start");
    await operate(db, "batch", 40);
    await db.close();
    db = await openMigration(dir);
    assert.equal((await snapshot(db)).cursor, 40);
    assert.equal((await operate(db, "batch", 100)).target, 140);
    const done = await operate(db, "batch", 100);
    assert.equal(done.target, 240);
    assert.equal(done.parity?.count, 0);
  } finally {
    await db.close();
  }
});

test("updated source rows survive a later backfill of the same ID", async () => {
  const db = await openMigration();
  try {
    await operate(db, "start");
    await operate(db, "revise");
    await operate(db, "batch", 100);
    await operate(db, "batch", 100);
    const verified = await operate(db, "batch", 100);
    assert.equal(verified.parity?.count, 0);
    const order = await db.query("SELECT revision FROM target_orders WHERE order_id=$1", [SEED_ROWS]);
    assert.equal(order.rows[0].revision, 2);
  } finally {
    await db.close();
  }
});
