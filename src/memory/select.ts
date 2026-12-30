import { z } from "zod";
import { check } from "./core.js";

export const functions = ["count", "min", "max", "coalesce", "length"];
export const specification = z.object({
  sql: z.string().min(1).max(4096),
  values: z.array(z.union([z.string().max(1024), z.number().safe().int(), z.null()])).max(32).default([]),
}).strict();

// Generate SQL from the closed grammar. All schema and source names come
// from the reader, never from request parameters.
export function compile(input: string, valueCount: number, schema: Record<string, string>,
  sources: Record<string, string> = {}, allowed = functions) {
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
    if (kind === "alias") columns.add(token);
    if (kind === "column") check(columns.has(token), "QUERY_REJECTED");
    if (kind === "table") {
      check(Object.hasOwn(schema, token), "QUERY_REJECTED");
      tables.add(token);
    }
    output.push('"' + (kind === "table" ? sources[token] ?? token : token) + '"');
    return token;
  }
  function column() {
    if (tokens[pos + 1] === ".") { name("alias"); expect("."); }
    name("column");
  }
  function expression(depth = 0) {
    check(depth < 8, "QUERY_REJECTED");
    if (accept("?")) { bindings++; return; }
    const fn = tokens[pos];
    if (allowed.includes(fn) && tokens[pos + 1] === "(") {
      expect(fn);
      expect("(");
      if (!(fn === "count" && accept("*"))) {
        expression(depth + 1);
        if (fn === "json_extract") { expect(","); expect("?"); bindings++; }
        if (fn === "coalesce") while (accept(",")) expression(depth + 1);
      }
      expect(")");
    } else column();
  }
  function table() {
    const token = name("table");
    if (accept("as")) name("alias");
    else if (sources[token]) output.push('AS "' + token + '"');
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
      check(["=", "<>", ">", ">=", "<", "<="].some(op => accept(op)) || (allowed.includes("like") && accept("like")), "QUERY_REJECTED");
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
  return { tables: [...tables], limit, sql: output.join(" ") + " " + limit };
}
