import { spawnSync } from "node:child_process";
import { compile, functions, specification } from "./select.js";
import { check } from "./core.js";
import { schema, type Tables } from "./projection.js";

// The worker sends complete rows on success. Recognized refusals use
// dedicated exit codes so the broker never has to interpret SQLite stderr.
const rejected = 64;
const oversized = 65;
const worker = String.raw`
const { DatabaseSync, constants } = require("node:sqlite");
const { sql, values, schema, tables, functions } = JSON.parse(require("node:fs").readFileSync(0,"utf8"));
const db = new DatabaseSync(":memory:", { allowExtension: false });
db.exec("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA hard_heap_limit=33554432");
for (const [name, items] of Object.entries(tables)) {
  const columns = schema[name].split(" ");
  db.exec("CREATE TABLE " + name + "(" + columns.map(c => '"' + c + '"').join(",") + ")");
  const insert = db.prepare("INSERT INTO " + name + " VALUES(" + columns.map(() => "?").join(",") + ")");
  for (const record of items) insert.run(...columns.map(c =>
    typeof record[c] === "boolean" ? Number(record[c]) : record[c] ?? null));
}
db.exec("PRAGMA query_only=ON");
if (db.setAuthorizer) db.setAuthorizer((code, first, second) => {
  if (code === constants.SQLITE_SELECT || (code === constants.SQLITE_READ && Object.hasOwn(tables,first)) ||
    (code === constants.SQLITE_FUNCTION && functions.includes(second))) return constants.SQLITE_OK;
  return constants.SQLITE_DENY;
});
const result = [];
let budget = 16384;
let statement;
try { statement = db.prepare(sql); }
catch (error) {
  // SQLITE_ERROR (e.g. an unresolved column) or SQLITE_AUTH.
  if (error.errcode === 1 || error.errcode === 23) process.exit(${rejected});
  process.exit(1);
}
for (const item of statement.iterate(...values)) {
  budget -= Buffer.byteLength(JSON.stringify(item)) + 1;
  if (budget < 2) process.exit(${oversized});
  result.push(item);
}
db.close();
process.stdout.write(JSON.stringify(result));
`;

export function query(tables: Tables, params: unknown): unknown[] {
  const parsed = specification.safeParse(params);
  check(parsed.success, "QUERY_REJECTED");
  const { sql, values } = parsed.data;
  const plan = compile(sql, values.length, schema);
  const window = Object.fromEntries(plan.tables.map(name => [name, tables[name as keyof Tables]]));
  const input = JSON.stringify({ tables: window, values, schema, sql: plan.sql, functions });
  const result = spawnSync(process.execPath,
    ["--permission", "--max-old-space-size=64", "--no-warnings", "--input-type=commonjs", "-e", worker],
    { input, encoding: "utf8", env: {}, cwd: "/", timeout: 500, maxBuffer: 16384, killSignal: "SIGKILL" });
  // A deadline can leave both a kill signal and buffered output. Check the
  // timeout first and discard all output on every unsuccessful attempt.
  const failure: NodeJS.ErrnoException | undefined = result.error;
  check(failure?.code !== "ETIMEDOUT", "BUSY");
  check(!failure && !result.signal, "UNAVAILABLE");
  check(result.status !== rejected, "QUERY_REJECTED");
  check(result.status !== oversized, "LIMIT");
  check(result.status === 0, "UNAVAILABLE");
  let output: unknown;
  try { output = JSON.parse(result.stdout); }
  catch { check(false, "UNAVAILABLE"); }
  check(Array.isArray(output), "UNAVAILABLE");
  return output;
}
