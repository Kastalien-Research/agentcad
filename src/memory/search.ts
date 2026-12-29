import { z } from "zod";
import { check, distinct, id, int, uid } from "./common.js";
import type { Event, Vault } from "./vault.js";

export const filter = z.object({
  session: z.string().max(128).optional(),
  task: id.optional(),
  actor: id.optional(),
  run: id.optional(),
  scope: id.optional(),
  after: int.optional(),
  before: int.optional(),
  kinds: z.array(id).max(32).optional(),
});
type Filter = z.infer<typeof filter>;
function where(p: Filter, cut: number) {
  const clauses = ["seq<=?"];
  const args: (number | string)[] = [cut];
  for (const [key, value] of [
    ["sid", p.session],
    ["actor", p.actor],
    ["task", p.task],
    ["run", p.run],
    ["scope", p.scope],
  ] as const) {
    if (value !== undefined) {
      clauses.push(key + "=?");
      args.push(value);
    }
  }
  if (p.after !== undefined) {
    clauses.push("at>?");
    args.push(p.after);
  }
  if (p.before !== undefined) {
    clauses.push("at<?");
    args.push(p.before);
  }
  if (p.kinds?.length) {
    clauses.push("kind IN (" + p.kinds.map(() => "?").join(",") + ")");
    args.push(...p.kinds);
  }
  return { condition: clauses.join(" AND "), args };
}

export function windowOf(v: Vault, p: Filter, cut = v.mark.head) {
  const { condition, args } = where(p, cut);
  const rows = v.all<Event>(
    "SELECT * FROM v.events WHERE " + condition + " ORDER BY seq LIMIT 2001",
    ...args,
  );
  check(rows.length <= 2000, "LIMIT");
  return rows;
}

export const terms = z.array(z.string().trim().min(1).max(96)).min(1).max(16);
function literal(query: string[]) {
  return distinct(terms.parse(query))
    .map((t) => '"' + t.replaceAll('"', '""') + '"')
    .join(" OR ");
}

export function hits(v: Vault, p: Filter, query: string[], cut = v.mark.head, limit = 2001) {
  const { condition, args } = where(p, cut);
  const match = literal(query);
  return v.all<{ eid: string; score: number }>(
    `SELECT eid,bm25(search) AS score FROM v.search JOIN v.events e ON e.seq=search.rowid
    WHERE search MATCH ? AND ` +
      condition +
      " ORDER BY score,eid LIMIT ?",
    match,
    ...args,
    limit,
  );
}

// Let the same FTS tokenizer identify the match. Case folding may change
// the number of code points, and accent-insensitive hits may have no literal
// substring. Never apply positions from a normalized string to source bytes.
function matchedRange(v: Vault, e: Event, body: Buffer, query: string[]) {
  if (!query.length) return [0, 0];
  // Use a short non-overlapping delimiter. Bound both collision checks
  // and expansion for an 8 MiB unit with a large number of matches.
  let marker = "\u0001";
  for (let n = 0; n < 4 && body.includes(marker); n++) marker = "[" + uid().slice(0, 6) + "]";
  check(!body.includes(marker), "LIMIT");
  const row = v.one<{ marked: Uint8Array }>(
    "SELECT CAST(highlight(search,0,?,?) AS BLOB) AS marked FROM v.search WHERE rowid=? AND search MATCH ?",
    marker,
    marker,
    e.seq,
    literal(query),
  );
  check(row, "INCOMPLETE");
  const highlighted = Buffer.from(row.marked.buffer, row.marked.byteOffset, row.marked.byteLength);
  const lo = highlighted.indexOf(marker);
  const hi = highlighted.indexOf(marker, lo + marker.length) - marker.length;
  check(
    lo >= 0 &&
      hi > lo &&
      hi <= body.length &&
      highlighted.subarray(0, lo).equals(body.subarray(0, lo)) &&
      highlighted.subarray(lo + marker.length, hi + marker.length).equals(body.subarray(lo, hi)),
    "INCOMPLETE",
  );
  return [lo, hi];
}

export function card(v: Vault, e: Event, query: string[] = []) {
  let excerpt: { snippet: string; range: number[] } | undefined;
  if (e.digest && JSON.parse(e.payload).media === "text") {
    const body = v.bytes(e);
    const text = body.toString();
    const [lo, hi] = matchedRange(v, e, body, query);
    const segments = new Intl.Segmenter("und", { granularity: "grapheme" }).segment(text);
    const first = body.toString("utf8", 0, lo).length;
    const last = segments.containing(Math.max(0, body.toString("utf8", 0, hi).length - 1));
    const needed = last ? Buffer.byteLength(text.slice(0, last.index + last.segment.length)) : hi;
    let start = segments.containing(Math.max(0, first - 40))?.index ?? 0;
    if (needed - Buffer.byteLength(text.slice(0, start)) > 256)
      start = segments.containing(first)?.index ?? first;
    const begin = Buffer.byteLength(text.slice(0, start));
    let end = Math.min(begin + 256, body.length);
    if (end !== body.length) {
      while (end > begin && (body[end] & 192) === 128) end--;
      const until = body.toString("utf8", 0, end).length;
      end = Buffer.byteLength(text.slice(0, segments.containing(until)?.index ?? until));
    }
    excerpt = { snippet: body.toString("utf8", begin, end), range: [begin, end] };
  }
  return {
    ref: v.ref(e.eid),
    kind: e.kind,
    role: e.role,
    session: e.sid,
    action: e.action,
    turn: e.turn,
    task: e.task,
    run: e.run,
    epoch: e.epoch,
    scope: e.scope,
    fidelity: e.fidelity,
    at: e.at,
    ...excerpt,
  };
}
