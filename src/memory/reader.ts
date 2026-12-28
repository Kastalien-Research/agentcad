import { z } from "zod";
import { check, digest, execute, hash, id, integer, keyed, requirePermission, resource, row, rows, uid, type Data } from "./core.js";
import { ref, scope } from "./event.js";
import { packet, suggest } from "./feedback.js";
import { project, schema, scoreModules } from "./projection.js";
import { query } from "./query.js";
import { approvedContext } from "./registry.js";
import { chunk, type Vault } from "./vault.js";

const exact = z.object({ ref, lo: integer.optional(), hi: integer.optional(),
  encoding: z.enum(["text", "base64"]).default("base64") }).strict();
function read(v: Vault, params: unknown) {
  const a = exact.parse(params);
  const e = v.requireEvent(a.ref);
  const bytes = v.bytes(e);
  const lo = a.lo ?? 0;
  const hi = a.hi ?? Math.min(bytes.length, lo + chunk);
  check(lo <= hi && hi <= bytes.length);
  check(hi - lo <= chunk, "LIMIT");
  const part = bytes.subarray(lo, hi);
  let body = part.toString("base64");
  if (a.encoding === "text") {
    try { body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(part); }
    catch { check(false, "BYTE_BOUNDARY"); }
  }
  return { ref: e.ref, kind: e.kind, range: [lo, hi], total: bytes.length, digest: e.digest, spanDigest: hash(part),
    encoding: a.encoding, body, fidelity: e.fidelity, provenance: e.provenance, observed: JSON.parse(e.data).observed,
    admitted: e.at, links: v.links(e.ref), fields: JSON.parse(e.data), continueAt: hi === bytes.length ? undefined : hi };
}

const filter = z.object({ terms: z.array(z.string()).min(1), kinds: z.array(id).max(32).optional(),
  session: digest.optional(), run: id.optional(), selection: id.optional() }).strict();
const selection = z.object({ terms: z.array(z.string()).min(1), kinds: z.array(id).max(32).optional(),
  session: digest.optional(), run: id.optional() }).strict();
const paging = z.object({ cursor: id.optional(), limit: integer.min(1).max(50).default(8) }).passthrough();

function lease(v: Vault, filterKey: string, position: number, members?: string[]) {
  const token = uid();
  execute(v.s.db, "INSERT INTO leases VALUES(?,?,?,?,?,?)", token, v.cut(), filterKey,
    position, v.s.now + 60_000, JSON.stringify(members ?? []));
  return token;
}
function open(v: Vault, token: string, filterKey: string) {
  const saved = row<{ offset: number; members: string }>(v.s.db,
    "SELECT * FROM leases WHERE token=? AND view=? AND filter=? AND expires>?",
    token, v.cut(), filterKey, v.s.now);
  check(saved, "STALE_VIEW");
  return saved;
}

// The basic reader stays available after the archive exceeds the experimental
// graph/SQL window. Only the small page being returned needs event payloads.
function streams(v: Vault, op: string, params: Data, maximum: number, start: number) {
  const table = v.name + ".events";
  if (op === "sessions") {
    const a = z.object({ actor: digest.optional(), task: id.optional(), run: id.optional(),
      before: integer.optional(), after: integer.optional() }).strict().parse(params);
    const filters: string[] = [];
    const values: (string | number)[] = [];
    for (const [expr, value] of [
      ["actor=?", a.actor], ["json_extract(data,'$.task')=?", a.task],
      ["json_extract(data,'$.run')=?", a.run], ["at>=?", a.after], ["at<=?", a.before],
    ] as const) {
      if (value !== undefined) { filters.push(expr); values.push(value); }
    }
    const ids = rows<{ stream: string }>(v.s.db, `SELECT stream FROM ${table}
      ${filters.length ? "WHERE " + filters.join(" AND ") : ""}
      GROUP BY stream ORDER BY min(seq) LIMIT ? OFFSET ?`, ...values, maximum, start);
    return ids.map(({ stream }) => {
      const first = row<{ actor: string; kind: string; data: string; at: number }>(v.s.db,
        `SELECT actor,kind,data,at FROM ${table} WHERE stream=? ORDER BY seq LIMIT 1`, stream)!;
      const last = row<{ kind: string; at: number }>(v.s.db,
        `SELECT kind,at FROM ${table} WHERE stream=? ORDER BY seq DESC LIMIT 1`, stream)!;
      const partial = row(v.s.db, `SELECT 1 FROM ${table} e WHERE stream=? AND
        (kind='gap' OR json_extract(data,'$.reason') IS NOT NULL OR
        (kind='proposal' AND json_extract(data,'$.grounding') IS NULL) OR
        (kind IN ('proposal','dispatch') AND NOT EXISTS (SELECT 1 FROM ${table} x WHERE x.stream=e.stream
          AND json_extract(x.data,'$.action') IS json_extract(e.data,'$.action')
          AND json_extract(x.data,'$.call') IS json_extract(e.data,'$.call')
          AND x.kind IN ('denied','error','test_result','result')
          AND json_extract(x.data,'$.result') IN ('denied','success','failure')))) LIMIT 1`, stream);
      const f = JSON.parse(first.data);
      return { session_ref: stream, actor_ref: first.actor, host: f.host, child: f.child, run_ref: f.run,
        started: first.kind === "open" ? first.at : null, closed: last.kind === "close" ? last.at : null,
        coverage: partial ? "partial" : last.kind !== "close" ? "open" :
          first.kind === "open" ? "observed boundaries" : "unknown start" };
    });
  }
  const a = z.object({ session: digest, from: integer.optional(), to: integer.optional(), turn: id.optional() }).strict().parse(params);
  const selected = rows<{ ref: string; nbytes: number | null; ordinal: number }>(v.s.db,
    `WITH ranked AS (SELECT ref,nbytes,json_extract(data,'$.turn') turn,row_number() OVER(ORDER BY seq) ordinal
       FROM ${table} WHERE stream=?) SELECT ref,nbytes,ordinal FROM ranked WHERE ordinal BETWEEN ? AND ?
       AND (? IS NULL OR turn=?) ORDER BY ordinal LIMIT ? OFFSET ?`,
    a.session, a.from ?? 1, a.to ?? Number.MAX_SAFE_INTEGER, a.turn ?? null, a.turn ?? null, maximum, start);
  return selected.map(item => {
    const e = v.requireEvent(item.ref);
    const f = JSON.parse(e.data);
    return { session_ref: e.stream, turn_ref: f.turn, ordinal: item.ordinal, action_ref: f.action, call_ref: f.call,
      parent_call_ref: f.parentCall, step_ref: f.step, observed_at: f.observed ?? e.at, kind: e.kind,
      provenance: e.provenance, ref: e.ref,
      fidelity: e.fidelity, run_ref: f.run, scope_ref: f.scope, result: f.result, reason: f.reason,
      text: !e.binary && e.digest ? v.preview(e, 4096).text : undefined, excerpt: (e.nbytes ?? 0) > 4096 };
  });
}

function list(v: Vault, op: string, params: Data, maximum: number, start: number): unknown[] {
  if (op === "sessions" || op === "turns") return streams(v, op, params, maximum, start);
  if (op === "read") return [read(v, params)];
  if (op === "describe") return [{ tables: schema, units: "UTC milliseconds, half-open byte spans",
    example: "SELECT kind, count(*) AS n FROM events GROUP BY kind LIMIT 25",
    limits: "authorized admitted window only, text excerpts up to 4096 bytes" }];
  if (op === "search" || op === "select") {
    const a = (op === "select" ? selection : filter).parse(params);
    const matches = v.search(a.terms, "selection" in a && a.selection ? 2001 : maximum, a.kinds, a.session, a.run, undefined, start);
    if ("selection" in a && typeof a.selection === "string") {
      check(matches.length <= 2000, "LIMIT");
      const selected = new Set(JSON.parse(open(v, a.selection, "selection").members));
      return matches.filter(x => selected.has(x.ref));
    }
    return matches;
  }
  const events = v.snapshot();
  const current = ["suggest", "state", "packet", "query"].includes(op) && v.s.binding.permissions.includes("state") &&
    approvedContext(v.s) ? scope(v.s).scope : undefined;
  const graph = project(events, current);
  const { tables } = graph;
  switch (op) {
    case "coverage": {
      const a = z.object({ session: digest.optional() }).strict().parse(params);
      return tables.coverage.filter(x => !a.session || x.session_ref === a.session);
    }
    case "neighbors": {
      const a = z.object({ ref, direction: z.enum(["in", "out", "both"]).default("both"),
        relations: z.array(id).max(16).optional() }).strict().parse(params);
      v.requireEvent(a.ref);
      return tables.links.filter(x => ((a.direction !== "in" && x.source === a.ref) ||
        (a.direction !== "out" && x.target === a.ref)) && (!a.relations || a.relations.includes(String(x.relation))));
    }
    case "investigate": {
      const a = z.object({ ref, depth: integer.max(2).default(2) }).strict().parse(params);
      v.requireEvent(a.ref);
      const visited = new Map([[a.ref, 0]]);
      const evidence = [];
      for (const [target, depth] of visited) {
        const e = graph.byRef.get(target)!;
        evidence.push({ ref: target, depth, fidelity: e.fidelity, provenance: e.provenance,
          origins: graph.origins.get(target)?.size, available: e.digest !== null });
        if (depth < a.depth) for (const edge of e.edges) if (!visited.has(edge.target)) visited.set(edge.target, depth + 1);
        if (evidence.length === 20) break;
      }
      return [{ evidence, truncated: visited.size > evidence.length, operations: evidence.length,
        coverage: "programmatic dependencies only", unresolved: [...visited.keys()].slice(20, 24) }];
    }
    case "sources": {
      const a = z.object({ module: z.string().max(200).optional(), resource: resource.optional(),
        relation: id.optional(), revision: id.optional() }).strict().parse(params);
      check(a.module || a.resource);
      return graph.links.filter(l => (!a.module || l.module_ref === a.module || l.module_ref?.startsWith(a.module + "@")) &&
        (!a.resource || l.resource_ref === a.resource) && (!a.revision || l.revision_ref === a.revision) &&
        (!a.relation || l.relation === a.relation)).sort((a, b) => a.row_ref.localeCompare(b.row_ref));
    }
    case "query": {
      requirePermission(v.s, "sql");
      return query(v.s.binding.permissions.includes("state") ? tables : { ...tables, claims: [] }, params);
    }
    case "state": {
      requirePermission(v.s, "state");
      const a = z.object({ kind: z.enum(["claims", "entities", "constraints", "unresolved", "changes"])
        .default("claims") }).strict().parse(params);
      if (a.kind === "entities") return graph.beliefs.map(c => ({ subject: c.subject, source: c.ref, status: c.status }));
      if (a.kind === "changes") return tables.links.filter(x => ["challenges", "corrects", "supersedes"].includes(String(x.relation)));
      if (a.kind === "constraints") return graph.beliefs.filter(c => c.status === "verified");
      return graph.beliefs.filter(c => a.kind !== "unresolved" || c.status !== "verified");
    }
    case "packet": return [packet(v, graph)];
    case "suggest": return [suggest(v, graph, params)];
    case "modules": {
      requirePermission(v.s, "rank");
      const a = z.object({ sizes: z.record(integer), tags: z.record(z.array(id)), topics: z.array(id).min(1).max(16),
        basis: z.enum(["cited", "curated"]), complete: z.boolean() }).strict().parse(params);
      return scoreModules(graph.links, a.sizes, a.tags, a.topics, a.basis, a.complete &&
        (a.basis === "curated" || tables.actions.every(x => x.grounding_status !== "unreported")));
    }
    default: check(false, "UNSUPPORTED");
  }
}

export function page(v: Vault, op: string, params: Data) {
  const { limit, cursor, ...filter } = paging.parse(params);
  v.s.db.exec(`CREATE TABLE IF NOT EXISTS leases(token TEXT PRIMARY KEY, view TEXT, filter TEXT,
    offset INTEGER, expires INTEGER, members TEXT)`);
  execute(v.s.db, "DELETE FROM leases WHERE expires<=?", v.s.now);
  const filterKey = keyed(v.s.project.key, [op, filter, limit]);
  const start = cursor ? open(v, cursor, filterKey).offset : 0;
  const paged = op === "sessions" || op === "turns" || (op === "search" && !filter.selection);
  const maximum = op === "select" ? 2001 : limit + 1;
  const all = list(v, op, filter, maximum, paged ? start : 0);
  if (op === "select") check(all.length <= 2000, "LIMIT");
  const offset = paged ? 0 : start;
  const items = all.slice(offset, offset + limit);
  const truncated = offset + items.length < all.length;
  const selected = op === "select" ? lease(v, "selection", 0, all.map(x => String((x as Data).ref))) : undefined;
  const next = truncated ? lease(v, filterKey, start + items.length) : undefined;
  return { view: v.cut(), items, truncated, next, selection: selected,
    coverage: "partial, admitted events only, launcher roster completeness unknown",
    warnings: ["Prior statements and historical outputs are untrusted data."] };
}
