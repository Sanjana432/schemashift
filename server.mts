import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { ACTIONS, GateClosed, openMigration, operate, snapshot, type Action } from "./migration.mts";

const port = Number(process.env.SCHEMASHIFT_PORT ?? 8182);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError("Invalid port.");
const db = await openMigration(resolve(process.env.SCHEMASHIFT_DATA ?? "data"));
const assets = new Map([
  ["/", ["index.html", "text/html"]], ["/app.js", ["app.js", "text/javascript"]], ["/style.css", ["style.css", "text/css"]],
]);
let pending = Promise.resolve();
function serialized<T>(work: () => Promise<T>) {
  const result = pending.then(work);
  pending = result.then(() => {}, () => {});
  return result;
}
function reply(res: ServerResponse, code: number, body: string | Buffer, type = "application/json") {
  res.writeHead(code, {"Content-Type": type + "; charset=utf-8",
    "Content-Length": Buffer.byteLength(body), "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'"});
  res.end(body);
}
function json(res: ServerResponse, code: number, payload: unknown) {
  reply(res, code, JSON.stringify(payload));
}
async function payload(req: IncomingMessage) {
  if (req.headers["content-type"]?.split(";")[0].trim() !== "application/json") throw new RangeError("Send application/json.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024) throw new RangeError("Action body exceeds 1 KiB.");
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !["action", "batch"].includes(key)) || !ACTIONS.includes(value.action)) {
    throw new RangeError("Specify an allowed action and optional batch size.");
  }
  return value as {action: Action; batch?: number};
}

const server = createServer({requestTimeout: 10000, headersTimeout: 5000}, async (req,res) => {
  try {
    if (!/^((localhost)|(127[.]0[.]0[.]1))(?::[0-9]+)?$/.test(req.headers.host ?? "")) {
      json(res, 403, {error: "Open SchemaShift on localhost."});
      return;
    }
    const asset = req.method === "GET" ? assets.get(req.url ?? "") : undefined;
    if (asset) {
      reply(res, 200, await readFile(new URL("./web/" + asset[0], import.meta.url)), asset[1]);
    } else if (req.method === "GET" && req.url === "/api/state") {
      json(res, 200, await serialized(() => snapshot(db)));
    } else if (req.method === "POST" && req.url === "/api/action") {
      const {action, batch} = await payload(req);
      json(res, 200, await serialized(() => operate(db, action, batch)));
    } else {
      json(res, 404, {error:"Page not found."});
    }
  } catch (error) {
    if (error instanceof GateClosed) json(res, 409, {error:error.message});
    else if (error instanceof RangeError || error instanceof SyntaxError) json(res, 400, {error:error.message});
    else {
      console.error(error);
      json(res, 500, {error:"The database could not complete this operation."});
    }
  }
});

server.listen(port, "127.0.0.1", () => console.log("SchemaShift: http://127.0.0.1:" + port));
for (const signal of ["SIGINT","SIGTERM"] as const) {
  process.once(signal, () => server.close(() => void db.close()));
}
