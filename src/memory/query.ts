import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { z } from "zod";
import { type Tables, schema } from "./projection.js";
import { check, Fault } from "./trust.js";

const querySchema = z
  .object({
    sql: z.string().min(1).max(4096),
    bindings: z
      .array(z.union([z.string().max(2048), z.number().int().safe(), z.null()]))
      .max(32)
      .default([]),
  })
  .strict();

// Positive grammar. Re-emit every identifier and operator. Never prepare caller SQL.
// This subset is also available on Node 22, which has no JS authorizer callback.
export function compile(sql: string) {
  const tokens = sql.match(/[A-Za-z_][A-Za-z_0-9]*|[0-9]+|<=|>=|!=|\S/g)?.map((t) => t.toLowerCase()) ?? [];
  const columns = new Set(Object.values(schema).flatMap((s) => s.split(" ")));
  let pos = 0;
  const accept = (word: string) => tokens[pos] === word && ++pos;
  const expect = (word: string) => check(accept(word), "QUERY_REJECTED");
  const identifier = (word: string) => {
    check(/^[a-z][a-z0-9_]{0,62}$/.test(word) && !word.startsWith("sqlite"), "QUERY_REJECTED");
    return '"' + word + '"';
  };
  const qualifiers = new Set<string>();
  const used = new Set<string>();
  const aliases = new Set<string>();
  function column(order = false) {
    const first = tokens[pos++];
    let name = first;
    let prefix = "";
    if (accept(".")) {
      used.add(first);
      prefix = identifier(first) + ".";
      name = tokens[pos++];
    }
    check(columns.has(name) || (order && aliases.has(name)), "QUERY_REJECTED");
    return prefix + identifier(name);
  }
  function list(read: () => string, limit: number) {
    const out = [read()];
    while (accept(",")) {
      check(out.length < limit, "QUERY_REJECTED");
      out.push(read());
    }
    return out.join(",");
  }
  function selection() {
    const fn = tokens[pos];
    let text: string;
    if (["count", "min", "max", "length", "coalesce"].includes(fn)) {
      pos++;
      expect("(");
      const arg = fn === "count" && accept("*") ? "*" : column();
      if (fn === "coalesce") {
        expect(",");
        expect("?");
      }
      expect(")");
      text = fn + "(" + arg + (fn === "coalesce" ? ",?" : "") + ")";
    } else text = column();
    if (accept("as")) {
      const alias = tokens[pos++];
      aliases.add(alias);
      text += " AS " + identifier(alias);
    }
    return text;
  }
  function table() {
    const tableName = tokens[pos++];
    check(Object.hasOwn(schema, tableName), "QUERY_REJECTED");
    const alias = accept("as") ? tokens[pos++] : tableName;
    check(!qualifiers.has(alias), "QUERY_REJECTED");
    qualifiers.add(alias);
    return identifier(tableName) + " AS " + identifier(alias);
  }
  expect("select");
  let text = "SELECT " + list(selection, 24);
  expect("from");
  text += " FROM " + table();
  while (accept("join")) {
    check(qualifiers.size <= 4, "QUERY_REJECTED");
    text += " JOIN " + table();
    expect("on");
    const source = column();
    expect("=");
    text += " ON " + source + "=" + column();
  }
  if (accept("where")) {
    const terms: string[] = [];
    do {
      check(terms.length < 16, "QUERY_REJECTED");
      const field = column();
      const op = tokens[pos++];
      check(["=", "!=", "<", ">", "<=", ">="].includes(op), "QUERY_REJECTED");
      expect("?");
      terms.push(field + op + "?");
    } while (accept("and"));
    text += " WHERE " + terms.join(" AND ");
  }
  if (accept("group")) {
    expect("by");
    text += " GROUP BY " + list(() => column(), 8);
  }
  if (accept("order")) {
    expect("by");
    text += " ORDER BY " + list(() => column(true) + (accept("desc") ? " DESC" : accept("asc") ? " ASC" : ""), 8);
  }
  let limit = 50;
  if (accept("limit")) {
    limit = Number(tokens[pos++]);
    check(Number.isInteger(limit) && limit >= 1 && limit <= 50, "QUERY_REJECTED");
  }
  check(pos === tokens.length && [...used].every((q) => qualifiers.has(q)), "QUERY_REJECTED");
  return text + " LIMIT " + limit;
}

const worker = String.raw`
const {DatabaseSync,constants:c}=require("node:sqlite");
const fs=require("node:fs");
const {tables,schema,sql,bindings}=JSON.parse(fs.readFileSync(0,"utf8"));
const db=new DatabaseSync(":memory:", { allowExtension:false, enableDoubleQuotedStringLiterals:false });
db.exec("PRAGMA trusted_schema=OFF;PRAGMA temp_store=MEMORY;PRAGMA cache_size=-4096;PRAGMA hard_heap_limit=33554432");
for (const [name,definition] of Object.entries(schema)) {
 const columns=definition.split(" ");
 db.exec("CREATE TABLE "+name+"("+columns.join(",")+")");
 const insert=db.prepare("INSERT INTO "+name+" VALUES("+columns.map(()=>"?").join(",")+")");
 for (const row of tables[name]) insert.run(...columns.map(k=>row[k]));
}
db.exec("PRAGMA query_only=ON");
if (db.setAuthorizer) db.setAuthorizer((op,a,b)=>
 (op === c.SQLITE_SELECT || (op === c.SQLITE_READ && Object.hasOwn(schema,a)) ||
 (op === c.SQLITE_FUNCTION && ["count","min","max","length","coalesce"].includes(b))) ? c.SQLITE_OK : c.SQLITE_DENY);
let prepared;
try {
 prepared=db.prepare(sql);
} catch (error) {
 // Reserve a distinct outcome for SQLite statement errors and authorizer denials.
 if (error.errcode===1 || error.errcode===23) process.exit(2);
 process.exit(1);
}
const rows=prepared.all(...bindings);
const encoded=JSON.stringify(rows);
if (Buffer.byteLength(encoded)>16384) process.exit(3);
process.stdout.write(encoded);
`;

export function runQuery(tables: Tables, input: unknown) {
  const { sql: source, bindings } = querySchema.parse(input);
  const sql = compile(source);
  check((sql.match(/\?/g)?.length ?? 0) === bindings.length, "QUERY_REJECTED");
  const body = JSON.stringify({ tables, schema, sql, bindings });
  check(Buffer.byteLength(body) <= 4 * 1024 * 1024 && tables.events.length <= 2000, "LIMIT");
  const result = spawnSync(
    process.execPath,
    ["--permission", "--no-warnings", "--max-old-space-size=48", "--input-type=commonjs", "-e", worker],
    { env: {}, input: body, encoding: "utf8", cwd: tmpdir(), timeout: 500, maxBuffer: 32768, killSignal: "SIGKILL" }
  );
  // A deadline can race with exit or leave buffered output. Discard it before
  // interpreting worker outcomes, and never retry against a different cut.
  if (result.error && "code" in result.error && result.error.code === "ETIMEDOUT") throw new Fault("BUSY");
  check(!result.error && !result.signal, "UNAVAILABLE");
  if (result.status === 2) throw new Fault("QUERY_REJECTED");
  if (result.status === 3) throw new Fault("LIMIT");
  check(result.status === 0, "UNAVAILABLE");
  let rows: unknown;
  try {
    rows = JSON.parse(result.stdout);
  } catch {
    throw new Fault("UNAVAILABLE");
  }
  check(Array.isArray(rows), "UNAVAILABLE");
  return rows;
}
