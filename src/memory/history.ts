import { Failure, type Data, canonical, hash, id, integer, list, object, oneOf, random, requireThat, text } from "./kernel.js";
import type { Session } from "./authority.js";
import type { Vault } from "./vault.js";
import { actionTables } from "./links.js";

const page = 65536;
function intact(bytes: Buffer, index: number, segmenter: Intl.Segments): boolean {
  if (index === 0 || index === bytes.length) return true;
  if ((bytes[index] & 0xc0) === 0x80) return false;
  const units = bytes.toString("utf8", 0, index).length;
  return segmenter.containing(units)?.index === units;
}

export function exact(v: Vault, input: Data) {
  const p = object(input, "ref lo hi encoding");
  const mode = oneOf(p.encoding ?? "base64", "base64 text");
  const lo = integer(p.lo ?? 0);
  if (p.hi !== undefined) integer(p.hi, lo, lo + page);
  const e = v.event(p.ref);
  requireThat(e.digest, "UNAVAILABLE");
  const hi = integer(p.hi ?? Math.min(lo + page, e.bytes), lo, e.bytes);
  const bytes = v.readBody(e);
  const piece = bytes.subarray(lo, hi);
  if (mode === "text") {
    let data: string;
    try { data = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { throw new Failure("BYTE_BOUNDARY"); }
    const segments = new Intl.Segmenter("und", { granularity: "grapheme" }).segment(data);
    requireThat(intact(bytes, lo, segments) && intact(bytes, hi, segments), "BYTE_BOUNDARY");
  }
  const links = v.db.all("SELECT target,relation FROM v.edges WHERE source=? ORDER BY relation,target", e.eid)
    .map(r => ({ ref: v.ref(r.target), relation: r.relation }));
  return { ref: p.ref, kind: e.kind, scope: e.scope, observed: e.observed, provenance: e.provenance,
    fields: JSON.parse(e.fields), run: e.run, range: [lo, hi], total: e.bytes, digest: e.digest, spanDigest: hash(piece),
    data: piece.toString(mode === "base64" ? "base64" : "utf8"), encoding: mode, fidelity: e.fidelity, links };
}

function terms(raw: unknown): string[] {
  const tokens = list(raw, token => text(token, 80), 12);
  requireThat(tokens.length && tokens.every(t => /[\p{L}\p{N}]/u.test(t)));
  return tokens;
}

export function search(v: Vault, p: Data, max = 65, selection?: string[]) {
  const tokens = terms(p.terms);
  const filter = ["docs MATCH ?"];
  const bindings: (string | number)[] = [tokens.map(t => '"' + t.replaceAll('"', '""') + '"').join(" OR ")];
  for (const col of ["scope", "run", "sid", "task"]) {
    if (p[col]) { filter.push("e." + col + "=?"); bindings.push(id(p[col])); }
  }
  if (p.kinds) {
    const kinds = list(p.kinds, id);
    filter.push("e.kind IN (" + kinds.map(() => "?").join(",") + ")");
    bindings.push(...kinds);
  }
  if (selection) {
    filter.push("e.eid IN (" + selection.map(() => "?").join(",") + ")");
    bindings.push(...selection);
  }
  if (p.after !== undefined) { filter.push("e.admitted>=?"); bindings.push(integer(p.after)); }
  if (p.before !== undefined) { filter.push("e.admitted<?"); bindings.push(integer(p.before)); }
  const order = p.sort === "recent" ? "e.seq DESC" : "score,e.eid";
  const rows = v.db.all(`SELECT e.*, bm25(docs) score FROM v.docs JOIN v.events e ON e.seq=docs.rowid
    WHERE ${filter.join(" AND ")} ORDER BY ${order} LIMIT ?`, ...bindings, max);
  requireThat(rows.reduce((sum, e) => sum + e.bytes, 0) <= 64 * 1024 * 1024, "LIMIT");
  return rows.map(e => {
    const bytes = v.readBody(e);
    const value = bytes.toString();
    // FTS5 matches original tokens after unicode61 folding. Applying offsets
    // from a separately lowercased copy breaks on expansions such as İ.
    // Use the first engine marker only, before any inserted text changes offsets.
    const marker = value.includes("\u0001") ? "\u0001" + random().slice(0, 8) : "\u0001";
    requireThat(!value.includes(marker), "UNAVAILABLE");
    const hit = v.db.one("SELECT highlight(docs,0,?,'') AS marked FROM v.docs WHERE rowid=? AND docs MATCH ?",
      marker, e.seq, bindings[0]);
    const at = hit?.marked?.indexOf(marker);
    requireThat(at >= 0 && at < value.length && hit?.marked.slice(0, at) === value.slice(0, at), "UNAVAILABLE");
    const segments = new Intl.Segmenter("und", { granularity: "grapheme" }).segment(value);
    const anchor = segments.containing(at)!.index;
    const start = Buffer.byteLength(value.slice(0, anchor));
    let hi = Math.min(start + 256, bytes.length);
    while (hi > start && (bytes[hi] & 0xc0) === 0x80) hi--;
    if (hi < bytes.length) {
      const end = anchor + bytes.toString("utf8", start, hi).length;
      const boundary = segments.containing(end)!.index;
      hi = start + Buffer.byteLength(value.slice(anchor, boundary));
    }
    return { ref: v.ref(e.eid), session: e.sid, turn: e.turn, action: e.action, kind: e.kind, run: e.run,
      scope: e.scope, provenance: e.provenance, fidelity: e.fidelity, range: [start, hi],
      snippet: bytes.toString("utf8", start, hi), score: e.score };
  });
}

export function nearby(v: Vault, p: Data) {
  const event = v.event(p.ref);
  const direction = oneOf(p.direction ?? "both", "both in out");
  const relations = p.relations ? list(p.relations, id) : null;
  const rows = v.db.all(`SELECT source,relation,target FROM v.edges WHERE source=? OR target=? ORDER BY source,relation,target`, event.eid, event.eid);
  return rows.filter(r => (direction === "both" || (direction === "out" ? r.source === event.eid : r.target === event.eid))
    && (!relations || relations.includes(r.relation.split("@")[0])))
    .map(r => ({ source: v.ref(r.source), target: v.ref(r.target), relation: r.relation }));
}

export function inventory(v: Vault, sid?: string): Data[] {
  const rows = v.db.all("SELECT * FROM v.events" + (sid ? " WHERE sid=?" : "") + " ORDER BY seq LIMIT 2001", ...(sid ? [id(sid)] : []));
  requireThat(rows.length <= 2000, "LIMIT");
  return rows;
}
export function coverage(v: Vault) {
  const rows = v.db.all(`SELECT s.sid,s.actor,s.host,s.run,s.task,s.child,s.opened,s.closed,s.capabilities,
    sum(CASE WHEN e.kind='gap' OR e.fidelity IN ('quota','truncated','withheld') THEN 1 ELSE 0 END) AS omissions
    FROM v.sessions s JOIN v.events e ON s.sid=e.sid GROUP BY s.sid ORDER BY s.sid LIMIT 2001`);
  const items = rows.map(r => ({ session_ref: r.sid, actor_ref: r.actor, host: r.host, run_ref: r.run,
    task: r.task, child: Boolean(r.child), started: r.opened, closed: r.closed,
    coverage: r.omissions || !r.opened || v.meta.suppression ? "partial" : r.closed ? "closed" : "open",
    capabilities: r.capabilities }));
  return { items, statement: { roster: "unknown", interval: "admitted events only", knownGaps: items.some(r => r.coverage === "partial"),
    complete: false, sessionsLimited: rows.length > 2000 } };
}

export function turns(v: Vault, events: Data[], includeText = false): Data[] {
  const groups = new Map<string, Data>();
  const counters = new Map<string, number>();
  let size = 0;
  for (const e of events) {
    const ordinal = (counters.get(e.sid) ?? 0) + 1;
    counters.set(e.sid, ordinal);
    const turn = e.turn ?? "unassigned_" + e.eid;
    const ref = e.sid + "/" + turn;
    if (!groups.has(ref)) groups.set(ref, { session_ref: e.sid, turn_ref: turn, first_ordinal: ordinal, events: [] });
    const group = groups.get(ref)!;
    group.last_ordinal = ordinal;
    const item: Data = { ref: v.ref(e.eid), ordinal, kind: e.kind, call: e.call, action: e.action, epoch: e.epoch,
      role: e.provenance, step: e.step, fidelity: e.fidelity, bytes: e.bytes, fields: JSON.parse(e.fields) };
    if (includeText && e.media === "text/plain" && e.digest) {
      size += e.bytes;
      requireThat(size <= page, "LIMIT");
      item.text = v.readBody(e).toString();
    }
    group.events.push(item);
  }
  return [...groups.values()].map(g => {
    const items: Data[] = g.events;
    const unresolved = items.some(r => r.kind === "proposal" && !items.some(o =>
      r.action && r.action === o.action && ["test_result", "effect", "denied"].includes(o.kind)));
    return { ...g, status: unresolved || items.some(r => r.kind === "gap" || r.fidelity !== "exact") ? "partial" : "observed",
      incompleteCalls: unresolved };
  });
}

export function cutToken(s: Session, v: Vault, kind: string, payload: Data) {
  const token = random();
  const expiry = Math.min(s.now + 60000, s.principal.expires, v.db.one("SELECT min(expires) AS n FROM v.events")?.n ?? Infinity);
  v.db.run("DELETE FROM v.cuts WHERE until<=?", s.now);
  requireThat(v.db.one("SELECT count(*) n FROM v.cuts WHERE principal=?", s.principal.digest)!.n < 256, "LIMIT");
  v.db.run("INSERT INTO v.cuts VALUES(?,?,?,?,?,?,?)", token, s.principal.digest, v.meta.cut, s.authority.control().epoch,
    expiry, kind, JSON.stringify(payload));
  return token;
}
export function redeem(s: Session, v: Vault, kind: string, token: string) {
  const row = v.db.one(`SELECT payload FROM v.cuts WHERE token=? AND principal=? AND cut=? AND epoch=? AND until>? AND kind=?`,
    id(token), s.principal.digest, v.meta.cut, s.authority.control().epoch, s.now, kind);
  requireThat(row, "STALE_VIEW");
  return JSON.parse(row.payload);
}

export function pageRows(s: Session, v: Vault, op: string, params: Data, rows: Data[]) {
  const { cursor, ...filter } = params;
  const signature = hash(canonical([op, filter]));
  const limit = integer(params.limit ?? 8, 1, 50);
  const position = cursor ? redeem(s, v, "cursor", cursor) : { signature, start: 0 };
  requireThat(signature === position.signature, "STALE_VIEW");
  const items = rows.slice(position.start, position.start + limit);
  const truncated = rows.length > position.start + items.length;
  const next = truncated ? cutToken(s, v, "cursor", { signature, start: position.start + items.length }) : undefined;
  return { items, truncated, next };
}
