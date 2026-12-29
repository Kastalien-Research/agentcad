import { spawnSync } from "node:child_process";
import { z } from "zod";
import { check, Refusal } from "./common.js";

export const catalog = {
  events:
    "ref session_ref turn_ref step_ref action_ref call_ref ordinal observed_at kind provenance fidelity scope_ref run_ref text",
  sessions: "session_ref actor_ref host run_ref started closed coverage",
  turns: "session_ref turn_ref first_ordinal last_ordinal status",
  links: "source relation target",
  claims: "ref subject predicate object status scope_ref expires",
  coverage: "session_ref kind interval_ref state reason",
  actions: "action_ref proposal_ref declaration_ref grounding_status result outcome_ref",
  action_sources:
    "row_ref action_ref declaration_ref module_ref mapping_ref resource_ref revision_ref locator property relation result",
  module_links:
    "row_ref action_ref declaration_ref module_ref mapping_ref resource_ref revision_ref locator property relation result",
};
export type Relations = Partial<Record<keyof typeof catalog, unknown[]>>;
const columns = new Set(Object.values(catalog).flatMap((names) => names.split(" ")));
const reject = (): never => {
  throw new Refusal("QUERY_REJECTED");
};

// Compile one small, positive grammar. No caller SQL reaches SQLite. Every leaf
// is a known column, a bound value, an identifier re-quoted here, or a limit.
function compile(input: string, tables: Relations) {
  const lex = /\s+|[a-z_][a-z0-9_]*|\d+|[<>=!]=|<>|[.*(),?=<>]/iy;
  const tokens: string[] = [];
  for (let i = 0; i < input.length; ) {
    lex.lastIndex = i;
    const term = lex.exec(input)?.[0] ?? reject();
    if (term.trim()) tokens.push(term.toLowerCase());
    i += term.length;
  }
  let n = 0;
  const take = (s: string) => (tokens[n] === s ? (++n, true) : false);
  const want = (s: string) => {
    if (!take(s)) reject();
  };
  const word = () => {
    const text = tokens[n++];
    if (!text || !/^[a-z_][a-z_0-9]{0,48}$/.test(text) || text.startsWith("sqlite_")) reject();
    return text;
  };
  const quote = (w: string) => '"' + w + '"';
  const column = () => {
    const first = word();
    const qualified = take(".");
    const key = qualified ? word() : first;
    if (!columns.has(key)) reject();
    return (qualified ? quote(first) + "." : "") + quote(key);
  };
  const value = () => (take("?") ? "?" : column());
  const alias = () => (take("as") ? " AS " + quote(word()) : "");
  const expr = () => {
    let result;
    if (take("*")) result = "*";
    else if (tokens[n + 1] === "(") {
      const fn = word();
      if (!["min", "max", "count", "length", "coalesce"].includes(fn)) reject();
      want("(");
      let args = fn === "count" && take("*") ? "*" : column();
      if (fn === "coalesce") {
        want(",");
        args += ", " + value();
      }
      want(")");
      result = fn + "(" + args + ")";
    } else result = column();
    return result + alias();
  };
  const list = (parse: () => string) => {
    const items = [parse()];
    while (take(",")) items.push(parse());
    if (items.length > 20) reject();
    return items.join(",");
  };
  const table = () => {
    const name = word();
    if (!Object.hasOwn(tables, name) || !Object.hasOwn(catalog, name)) reject();
    return quote(name) + alias();
  };
  want("select");
  let sql = "SELECT " + list(expr);
  want("from");
  sql += " FROM " + table();
  let joins = 0;
  while (take("join")) {
    if (++joins > 4) reject();
    const other = table();
    want("on");
    const lhs = column();
    want("=");
    sql += " JOIN " + other + " ON " + lhs + "=" + column();
  }
  if (take("where")) {
    let count = 0;
    do {
      if (++count > 20) reject();
      const left = column();
      const sign = tokens[n++];
      if (!["=", "!=", "<", ">", "<=", ">=", "<>"].includes(sign)) reject();
      want("?");
      sql += (count === 1 ? " WHERE " : " AND ") + left + sign + "?";
    } while (take("and"));
  }
  if (take("group")) {
    want("by");
    sql += " GROUP BY " + list(column);
  }
  if (take("order")) {
    want("by");
    sql += " ORDER BY " + list(() => column() + (take("desc") ? " DESC" : take("asc") ? " ASC" : ""));
  }
  if (take("limit")) {
    const limit = Number(tokens[n++]);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) reject();
    sql += " LIMIT " + limit;
  } else sql += " LIMIT 51";
  if (n !== tokens.length) reject();
  return sql;
}

const worker = String.raw`
const {DatabaseSync}=require("node:sqlite");
const {catalog,tables,sql,args}=JSON.parse(require("node:fs").readFileSync(0,"utf8"));
const db=new DatabaseSync(":memory:",{allowExtension:false,enableDoubleQuotedStringLiterals:false});
db.exec("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA hard_heap_limit=33554432; BEGIN");
for(const [name,rows] of Object.entries(tables)){
  const cols=catalog[name].split(" ");
  db.exec("CREATE TABLE "+name+" ("+cols.join(",")+")");
  const insert=db.prepare("INSERT INTO "+name+" VALUES ("+cols.map(()=>"?").join(",")+")");
  for(const row of rows) insert.run(...cols.map(k=>row[k]??null));
}
db.exec("COMMIT; PRAGMA query_only=ON");
const statement=db.prepare(sql);
const rows=[];
let size=0;
for(const row of statement.iterate(...args)){
  if(rows.length===50 || (size+=Buffer.byteLength(JSON.stringify(row))+1)>16380) process.exit(2);
  rows.push(row);
}
db.close();
process.stdout.write(JSON.stringify(rows));
`;

export function query(tables: Relations, statement: unknown, bindings: unknown = []) {
  const parsed = z.string().safeParse(statement);
  if (!parsed.success || Buffer.byteLength(parsed.data) > 4096) reject();
  const args = z
    .array(z.union([z.string().max(1024), z.number().int().safe(), z.null()]))
    .max(32)
    .safeParse(bindings);
  if (!args.success) reject();
  const sql = compile(parsed.data!, tables);
  if ((sql.match(/\?/g) ?? []).length !== args.data!.length) reject();
  const input = JSON.stringify({ tables, catalog, sql, args: args.data });
  check(Buffer.byteLength(input) <= 4194304 && (tables.events?.length ?? 0) <= 2000, "LIMIT");
  const child = spawnSync(
    process.execPath,
    ["--permission", "--no-warnings", "--max-old-space-size=64", "--input-type=commonjs", "-e", worker],
    {
      env: {},
      cwd: "/",
      input,
      encoding: "utf8",
      timeout: 500,
      killSignal: "SIGKILL",
      maxBuffer: 16384,
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  // spawnSync reports a deadline through error.code, usually with a
  // termination signal. Discard any buffered output before checking status.
  if (child.error && "code" in child.error && child.error.code === "ETIMEDOUT") throw new Refusal("BUSY");
  check(!child.error && child.signal === null && child.status !== null, "UNAVAILABLE");
  if (child.status !== 0) reject();
  return JSON.parse(child.stdout) as unknown[];
}
