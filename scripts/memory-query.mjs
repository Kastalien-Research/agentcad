/**
 * Disposable structured query worker. Parse a small SQL dialect into
 * projections and typed comparisons. Neither SQLite nor eval sees user SQL.
 * Only caller-approved ordinary rows arrive here. No imports beyond stdio.
 */
import { readFileSync } from "node:fs";
class QueryError extends Error {}
function test(ok, code = "QUERY_REJECTED") {
  if (!ok) throw new QueryError(code);
}
export function evaluate({ schema, tables, sql, bindings }) {
  test(
    typeof sql === "string" &&
      Buffer.byteLength(sql) <= 4096 &&
      Array.isArray(bindings) &&
      bindings.length <= 32,
  );
  let rest = sql.trim().toLowerCase();
  const tokens = [];
  while (rest) {
    const hit = /^(?:[a-z_][a-z_0-9]*|\d+|<>|!=|<=|>=|[?*,().=<>])/.exec(rest);
    test(hit && tokens.length < 512);
    tokens.push(hit[0]);
    rest = rest.slice(hit[0].length).trimStart();
  }
  let i = 0,
    b = 0;
  const is = (token) => tokens[i] === token;
  const eat = (token) => (is(token) ? (++i, true) : false);
  const need = (token) => test(eat(token));
  const name = () => {
    const key = tokens[i++];
    test(key && /^[a-z_]/.test(key) && !Object.hasOwn(Object.prototype, key));
    return key;
  };
  const list = (fn) => {
    const result = [fn()];
    while (eat(",")) result.push(fn());
    return result;
  };
  function col() {
    const key = name();
    return eat(".") ? [key, name()] : [null, key];
  }
  const aliases = new Map();
  function table() {
    const key = name();
    test(Object.hasOwn(schema, key));
    const alias = eat("as") ? name() : key;
    test(!aliases.has(alias));
    aliases.set(alias, key);
    return { key, alias };
  }
  function column([alias, key]) {
    if (!alias) {
      const candidates = [...aliases].filter(([, t]) => schema[t].includes(key));
      test(candidates.length === 1);
      alias = candidates[0][0];
    }
    test(aliases.has(alias) && schema[aliases.get(alias)].includes(key));
    return alias + "." + key;
  }
  function values(t) {
    return tables[t.key].map((row) =>
      Object.fromEntries(schema[t.key].map((key) => [t.alias + "." + key, row[key] ?? null])),
    );
  }
  function equal(x, y) {
    return x !== null && y !== null && x === y;
  }
  need("select");
  const star = eat("*");
  const columns = star
    ? []
    : list(() => {
        const fn =
          ["count", "min", "max", "length", "coalesce"].includes(tokens[i]) && tokens[i + 1] === "("
            ? name()
            : null;
        if (fn) need("(");
        const field = fn === "count" && eat("*") ? null : col();
        const alternative = fn === "coalesce" ? (need(","), col()) : null;
        if (fn) need(")");
        const label = eat("as") ? name() : (fn ?? field[1]);
        return { fn, field, label, alternative };
      });
  need("from");
  const base = table();
  let result = values(base);
  if (eat("join")) {
    const right = table();
    need("on");
    let x = column(col());
    need("=");
    let y = column(col());
    if (y.startsWith(base.alias + ".")) [x, y] = [y, x];
    test(x.startsWith(base.alias + ".") && y.startsWith(right.alias + "."));
    const by = new Map();
    for (const row of values(right)) {
      if (row[y] === null) continue;
      if (!by.has(row[y])) by.set(row[y], []);
      by.get(row[y]).push(row);
    }
    const combined = [];
    for (const row of result)
      for (const next of by.get(row[x]) ?? []) {
        test(combined.length < 5000, "LIMIT");
        combined.push({ ...row, ...next });
      }
    result = combined;
  }
  if (eat("where"))
    do {
      const key = column(col()),
        op = tokens[i++];
      test(["=", "!=", "<>", "<", ">", "<=", ">="].includes(op));
      need("?");
      const arg = bindings[b++];
      test(typeof arg === "string" || Number.isSafeInteger(arg));
      result = result.filter((row) => {
        const value = row[key];
        if (typeof value !== typeof arg) return false;
        switch (op) {
          case "=":
            return equal(value, arg);
          case "<":
            return value < arg;
          case ">":
            return value > arg;
          case "<=":
            return value <= arg;
          case ">=":
            return value >= arg;
          default:
            return !equal(value, arg);
        }
      });
    } while (eat("and"));
  test(b === bindings.length);
  const group = eat("group") ? (need("by"), list(() => column(col()))) : [];
  if (eat("order")) {
    need("by");
    const order = list(() => {
      const key = column(col());
      const sign = eat("desc") ? -1 : (eat("asc"), 1);
      return { key, sign };
    });
    result.sort((a, b) => {
      for (const { key, sign } of order) {
        if (a[key] !== b[key])
          return (a[key] === null || (b[key] !== null && a[key] < b[key]) ? -1 : 1) * sign;
      }
      return 0;
    });
  }
  const max = eat("limit") ? Number(tokens[i++]) : 50;
  test(Number.isInteger(max) && max > 0 && max <= 50 && i === tokens.length);
  if (star) {
    test(aliases.size === 1);
    for (const key of schema[base.key]) columns.push({ field: [base.alias, key], label: key });
  }
  test(new Set(columns.map((c) => c.label)).size === columns.length);
  const compiled = columns.map((c) => ({
    ...c,
    key: c.field ? column(c.field) : null,
    alt: c.alternative ? column(c.alternative) : null,
  }));
  const aggregate = (c) => ["count", "min", "max"].includes(c.fn);
  const reduce = group.length || compiled.some(aggregate);
  if (reduce) test(compiled.every((c) => aggregate(c) || (group.includes(c.key) && !c.fn)));
  let groups;
  if (group.length) {
    const buckets = new Map();
    for (const row of result) {
      const key = JSON.stringify(group.map((k) => row[k]));
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(row);
    }
    groups = [...buckets.values()];
  } else groups = reduce ? [result] : result.map((row) => [row]);
  const items = groups.slice(0, max).map((g) =>
    Object.fromEntries(
      compiled.map((c) => {
        const xs = c.key ? g.map((row) => row[c.key]).filter((x) => x !== null) : g;
        let value = g[0]?.[c.key] ?? null;
        if (c.fn === "count") value = xs.length;
        if (c.fn === "length") value = value === null ? null : [...String(value)].length;
        if (c.fn === "coalesce") value ??= g[0]?.[c.alt] ?? null;
        if (c.fn === "min" || c.fn === "max")
          value = xs.length ? xs.reduce((x, y) => ((c.fn === "min" ? x < y : x > y) ? x : y)) : null;
        return [c.label, value];
      }),
    ),
  );
  test(Buffer.byteLength(JSON.stringify(items)) <= 16384, "LIMIT");
  return { items, truncated: groups.length > max };
}
try {
  const request = JSON.parse(readFileSync(0, "utf8"));
  process.stdout.write(JSON.stringify(evaluate(request)));
} catch (e) {
  if (e instanceof QueryError) process.stdout.write(JSON.stringify({ error: e.message }));
  else process.exitCode = 1;
}
