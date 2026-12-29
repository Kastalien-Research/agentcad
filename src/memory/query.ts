import { spawnSync } from "node:child_process";
import { z } from "zod";
import { check } from "./core.js";
import { schema, type Tables } from "./projection.js";

const functions = ["count", "min", "max", "coalesce", "length"];
const specification = z.object({
  sql: z.string().min(1).max(4096),
  values: z.array(z.union([z.string().max(1024), z.number().safe().int(), z.null()])).max(32).default([]),
}).strict();

// Parse the small SELECT dialect into newly generated SQL. No raw SQL text,
// path, database connection, user function, or extension goes to the worker.
function compile(input: string, valueCount: number) {
  const tokens: string[] = [];
  const tokenizer = /\s+|[a-z_]\w*|\d+|[.,()?*=]|<>|<=|>=|[<>]/iy;
  let at = 0;
  while (at < input.length) {
    const part = tokenizer.exec(input);
    check(part, "QUERY_REJECTED");
    if (part[0].trim()) tokens.push(part[0].toLowerCase());
    at = tokenizer.lastIndex;
  }
  let pos = 0;
  let bindings = 0;
  let joins = 0;
  const tables = new Set<string>();
  const output: string[] = [];
  const columns = new Set(Object.values(schema).join(" ").split(" "));
  const accept = (word: string) => {
    if (tokens[pos] !== word) return false;
    pos++;
    output.push(word);
    return true;
  };
  const expect = (word: string) => check(accept(word), "QUERY_REJECTED");
  function name(kind: "column" | "table" | "alias") {
    const token = tokens[pos++];
    check(token && /^[a-z][a-z0-9_]{0,31}$/.test(token), "QUERY_REJECTED");
    if (kind === "column") check(columns.has(token), "QUERY_REJECTED");
    if (kind === "table") {
      check(Object.hasOwn(schema, token), "QUERY_REJECTED");
      tables.add(token);
    }
    output.push('"' + token + '"');
  }
  function column() {
    if (tokens[pos + 1] === ".") { name("alias"); expect("."); }
    name("column");
  }
  function expression(depth = 0) {
    check(depth < 8, "QUERY_REJECTED");
    if (accept("?")) { bindings++; return; }
    const fn = tokens[pos];
    if (functions.includes(fn) && tokens[pos + 1] === "(") {
      expect(fn);
      expect("(");
      if (!(fn === "count" && accept("*"))) {
        expression(depth + 1);
        if (fn === "coalesce") while (accept(",")) expression(depth + 1);
      }
      expect(")");
    } else column();
  }
  function table() {
    name("table");
    if (accept("as")) name("alias");
  }
  expect("select");
  if (!accept("*")) {
    do {
      expression();
      if (accept("as")) name("alias");
    } while (accept(","));
  }
  expect("from");
  table();
  while (accept("join")) {
    check(++joins <= 4, "QUERY_REJECTED");
    table();
    expect("on");
    column();
    expect("=");
    column();
  }
  if (accept("where")) {
    do {
      column();
      check(["=", "<>", ">", ">=", "<", "<="].some(op => accept(op)), "QUERY_REJECTED");
      expect("?");
      bindings++;
    } while (accept("and"));
  }
  if (accept("group")) {
    expect("by");
    do { column(); } while (accept(","));
  }
  if (accept("order")) {
    expect("by");
    do { column(); if (!accept("desc")) accept("asc"); } while (accept(","));
  }
  let limit = 50;
  if (accept("limit")) {
    limit = Number(tokens[pos++]);
    check(Number.isInteger(limit) && limit > 0 && limit <= 50, "QUERY_REJECTED");
  } else output.push("limit");
  check(pos === tokens.length && bindings === valueCount, "QUERY_REJECTED");
  return { tables: [...tables], sql: output.join(" ") + " " + limit };
}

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
  const plan = compile(sql, values.length);
  const window = Object.fromEntries(plan.tables.map(name => [name, tables[name as keyof Tables]]));
  const input = JSON.stringify({ tables: window, values, schema, sql: plan.sql, functions });
  check(Buffer.byteLength(input) <= 4 * 1024 * 1024, "LIMIT");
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
