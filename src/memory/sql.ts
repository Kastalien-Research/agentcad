import { spawnSync } from "node:child_process";
import { Refusal, requireThat } from "./base.js";

/** Logical schema only. No physical database object or rowid can be named. */
export const schema = {
  sessions: "session_ref actor_ref host run_ref started closed coverage adapter",
  turns: "session_ref turn_ref first_ordinal last_ordinal status",
  events:
    "ref session_ref turn_ref step_ref action_ref call_ref ordinal observed_at kind provenance fidelity scope_ref run_ref text",
  links: "source relation target",
  claims: "ref subject predicate object status scope_ref expires",
  coverage: "session_ref kind interval_ref state reason",
  actions: "action_ref proposal_ref declaration_ref grounding_status result outcome_ref",
  action_sources:
    "row_ref action_ref declaration_ref module_ref resource_ref revision_ref locator property relation result",
  module_links: "row_ref module_ref resource_ref revision_ref relation basis_ref mapping_ref",
};
export type Relation = keyof typeof schema;
export type Scalar = string | number | null;
export type Row = Record<string, Scalar>;
export type Tables = Record<Relation, Row[]>;

/** Parse and reconstruct a strict SELECT dialect. All identifiers come from the
 * approved schema. The only caller-supplied literals are parameter bindings. */
export function compile(input: string, bindings: Scalar[], allowed: Relation[]) {
  const check = (ok: unknown) => requireThat(ok, "QUERY_REJECTED");
  check(typeof input === "string" && input.length <= 4096 && bindings.length <= 32);
  const words = input.toLowerCase().match(/[a-z_][a-z_0-9]*|[0-9]+|[().*,=?]|\s+|./gu) ?? [];
  const tokens = words.filter((w) => w.trim());
  let i = 0;
  const take = (want: string) => (tokens[i] === want ? (i++, true) : false);
  const need = (want: string) => check(take(want));
  const word = () => {
    const name = tokens[i++];
    check(typeof name === "string" && /^[a-z][a-z0-9_]{0,40}$/.test(name));
    return name;
  };
  const aliases = new Map<string, string[]>();
  const used = new Set<Relation>();
  function table() {
    const rel = word() as Relation;
    check(allowed.includes(rel) && Object.hasOwn(schema, rel) && !used.has(rel));
    used.add(rel);
    const alias = take("as") ? word() : rel;
    check(!aliases.has(alias));
    aliases.set(alias, schema[rel].split(" "));
    return `"${rel}" AS "${alias}"`;
  }
  const refs: { alias?: string; col: string }[] = [];
  function column() {
    const name = word();
    const alias = take(".") ? name : undefined;
    const col = alias ? word() : name;
    refs.push({ alias, col });
    return (alias ? `"${alias}".` : "") + `"${col}"`;
  }
  function list(parse: () => string) {
    const result = [parse()];
    while (take(",")) {
      check(result.length < 32);
      result.push(parse());
    }
    return result.join(",");
  }
  need("select");
  const columns = list(() => {
    let value;
    if (tokens[i + 1] === "(") {
      const op = word();
      check(["count", "min", "max", "length"].includes(op));
      need("(");
      const arg = op === "count" && take("*") ? "*" : column();
      need(")");
      value = op + "(" + arg + ")";
    } else value = column();
    return take("as") ? value + ` AS "${word()}"` : value;
  });
  need("from");
  let statement = "SELECT " + columns + " FROM " + table();
  while (take("join")) {
    check(used.size < 3);
    const right = table();
    const joined = [...aliases.keys()].at(-1);
    need("on");
    const first = column();
    need("=");
    const second = column();
    const [a, b] = refs.slice(-2);
    check(a.alias && b.alias && a.alias !== b.alias && (a.alias === joined || b.alias === joined));
    check(aliases.has(a.alias!) && aliases.has(b.alias!));
    statement += " JOIN " + right + " ON " + first + "=" + second;
  }
  let params = 0;
  if (take("where")) {
    const clauses = [];
    do {
      const c = column();
      need("=");
      need("?");
      params++;
      clauses.push(c + "=?");
    } while (take("and"));
    statement += " WHERE " + clauses.join(" AND ");
  }
  if (take("group")) {
    need("by");
    statement += " GROUP BY " + list(column);
  }
  if (take("order")) {
    need("by");
    statement += " ORDER BY " + list(() => column() + (take("desc") ? " DESC" : take("asc") ? " ASC" : ""));
  }
  let limit = 50;
  if (take("limit")) {
    const n = tokens[i++];
    check(/^[1-9][0-9]?$/.test(n));
    limit = Number(n);
  }
  check(limit <= 50 && i === tokens.length && params === bindings.length);
  for (const { alias, col } of refs) {
    check(
      alias
        ? aliases.get(alias)?.includes(col)
        : [...aliases.values()].filter((cols) => cols.includes(col)).length === 1,
    );
  }
  return { statement: statement + " LIMIT " + limit, relations: [...used] };
}

// The worker has fixed code, no project path, no grants, no environment, no
// user JS, no attachments and no extension loading. It receives only selected
// typed columns. Node 22 lacks SQLite's authorizer, so no arbitrary SQL is run.
const worker = String.raw`
const db = new (require("node:sqlite").DatabaseSync)(":memory:");
const {tables,statement,bindings} = JSON.parse(require("node:fs").readFileSync(0,"utf8"));
db.exec("PRAGMA trusted_schema=OFF;PRAGMA temp_store=MEMORY;PRAGMA cache_size=-4096");
for(const [table,{cols,rows}] of Object.entries(tables)) {
  db.exec("CREATE TABLE "+table+"("+cols.join(",")+")");
  const insert = db.prepare("INSERT INTO "+table+" VALUES("+cols.map(()=>"?").join(",")+")");
  for(const row of rows) insert.run(...row);
}
db.exec("PRAGMA query_only=ON");
process.stdout.write(JSON.stringify(db.prepare(statement).all(...bindings)));
`;

export function query(tables: Tables, statement: string, bindings: Scalar[], state: boolean) {
  try {
    const allowed = (Object.keys(schema) as Relation[]).filter((t) => state || t !== "claims");
    const compiled = compile(statement, bindings, allowed);
    const payload = Object.fromEntries(
      compiled.relations.map((rel) => {
        const cols = schema[rel].split(" ");
        requireThat(tables[rel].length <= 2000, "LIMIT");
        return [rel, { cols, rows: tables[rel].map((r) => cols.map((c) => r[c] ?? null)) }];
      }),
    );
    const input = JSON.stringify({ tables: payload, statement: compiled.statement, bindings });
    requireThat(Buffer.byteLength(input) <= 4 * 1024 * 1024, "LIMIT");
    const r = spawnSync(process.execPath, ["--permission", "--no-warnings", "--max-old-space-size=64", "-e", worker], {
      input,
      env: {},
      encoding: "utf8",
      cwd: "/",
      timeout: 500,
      maxBuffer: 16 * 1024,
      killSignal: "SIGKILL",
    });
    // A killed worker may already have written valid JSON. Check termination
    // before releasing any rows, even if the output looks complete.
    if (r.error) throw r.error;
    requireThat(r.status === 0 && !r.signal, "UNAVAILABLE");
    const rows = JSON.parse(r.stdout);
    requireThat(Array.isArray(rows), "UNAVAILABLE");
    return rows as Row[];
  } catch (error) {
    if (error instanceof Refusal) throw error;
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ETIMEDOUT") throw new Refusal("BUSY");
    if (code === "ENOBUFS") throw new Refusal("LIMIT");
    throw new Refusal("UNAVAILABLE");
  }
}
