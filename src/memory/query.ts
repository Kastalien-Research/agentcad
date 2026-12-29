import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Vault } from "./vault.js";
import type { Session } from "./authority.js";
import { type Data, list, object, requireThat, text } from "./kernel.js";
import { inventory, coverage, turns, redeem } from "./history.js";
import { actionTables } from "./links.js";

const columns = {
  sessions: "session_ref actor_ref host run_ref started closed coverage",
  turns: "session_ref turn_ref first_ordinal last_ordinal status",
  events: "ref session_ref turn_ref step_ref action_ref call_ref ordinal observed_at kind provenance fidelity scope_ref run_ref text",
  links: "source relation target",
  claims: "ref subject predicate object status scope_ref expires",
  coverage: "session_ref kind interval_ref state reason",
  actions: "action_ref proposal_ref declaration_ref grounding_status result outcome_ref",
  action_sources: "row_ref action_ref declaration_ref module_ref resource_ref revision_ref locator property relation result",
  module_links: "row_ref module_ref resource_ref revision_ref relation basis_ref mapping_ref",
};
export const schema = Object.fromEntries(Object.entries(columns).map(([k, v]) => [k, v.split(" ")]));

const excerptUnits = 512;
const segmenter = new Intl.Segmenter("und", { granularity: "grapheme" });

// Keep SQL excerpts as exact prefixes. Splitting a surrogate produces a
// string SQLite cannot ingest, even for a query that never selects text.
function preview(v: Vault, event: Data) {
  const data = event.media === "text/plain" ? v.readBody(event).toString("utf8") : null;
  if (data === null || data.length <= excerptUnits) return { text: data, fidelity: event.fidelity };
  const end = segmenter.segment(data).containing(excerptUnits)!.index;
  return { text: data.slice(0, end), fidelity: "excerpt" };
}

export function snapshot(s: Session, v: Vault, p: Data, claims: Data[]) {
  object(p, "sql bindings sid selection");
  const sql = text(p.sql, 4096);
  const bindings = list(p.bindings ?? [], val => {
    requireThat(val === null || typeof val === "string" || Number.isSafeInteger(val), "QUERY_REJECTED");
    return val;
  }, 32);
  const allow = p.selection ? new Set(redeem(s, v, "selection", p.selection).ids) : null;
  const events = inventory(v, p.sid).filter(row => !allow || allow.has(row.eid));
  requireThat(events.reduce((sum, e) => sum + (e.bytes ?? 0), 0) <= 64 * 1024 * 1024, "LIMIT");
  const refs = new Set(events.map(e => v.ref(e.eid)));
  const sids = new Set(events.map(e => e.sid));
  const sessions = coverage(v).items.filter(s => sids.has(s.session_ref));
  const edges = v.db.all("SELECT * FROM v.edges LIMIT 4097");
  requireThat(edges.length <= 4096 && sids.size === sessions.length, "LIMIT");
  const items = turns(v, events);
  const ord = new Map(items.flatMap(t => t.events.map((e: Data) => [e.ref, e.ordinal])));
  const rows: Record<string,Data[]> = {
    sessions,
    turns: items,
    events: events.map(e => ({
      ref: v.ref(e.eid), session_ref: e.sid, turn_ref: e.turn ?? "unassigned_" + e.eid, step_ref: e.step,
      action_ref: e.action, call_ref: e.call, ordinal: ord.get(v.ref(e.eid)), observed_at: e.observed ?? e.admitted,
      kind: e.kind, provenance: e.provenance, scope_ref: e.scope, run_ref: e.run, ...preview(v, e),
    })),
    links: edges
      .map(r => ({ source: v.ref(r.source), relation: r.relation, target: v.ref(r.target) }))
      .filter(r => refs.has(r.source) && refs.has(r.target)),
    coverage: sessions.map(s => ({ session_ref: s.session_ref, kind: "observed", interval_ref: s.session_ref,
      state: s.coverage, reason: s.capabilities })),
    claims: claims.filter(c => refs.has(c.ref)).map(c => ({ ...c, object: c.value, scope_ref: c.scope })),
    ...actionTables(v, events),
  };
  requireThat(rows.links.length <= 4096 && sessions.length <= 2000, "LIMIT");
  // Never ship unrequested columns, raw events, opaque cuts or solver state.
  const projected = Object.fromEntries(Object.entries(rows).map(([table, data]) =>
    [table, data.map(r => Object.fromEntries(schema[table].map(col => [col, r[col]])))]));
  const request = JSON.stringify({ schema, rows: projected, sql, bindings });
  requireThat(Buffer.byteLength(request) <= 4194304, "LIMIT");
  return request;
}

export function queryWorker(request: string) {
  const result = spawnSync("python3", ["-ISB", fileURLToPath(new URL("../../scripts/memory-query.py", import.meta.url))],
    { cwd: "/", input: request, env: { PATH: process.env.PATH }, encoding: "utf8",
      maxBuffer: 17000, timeout: 500, killSignal: "SIGKILL", stdio: ["pipe", "pipe", "ignore"] });
  // Discard stdout on every abnormal exit, even if it looks like valid JSON.
  // The worker reserves 64 for a rejected statement and 75 for exhaustion.
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  requireThat(code !== "ETIMEDOUT" && result.signal !== "SIGPROF" && result.signal !== "SIGXCPU"
    && result.status !== 75, "BUSY");
  requireThat(!result.error && !result.signal, "UNAVAILABLE");
  requireThat(result.status !== 64, "QUERY_REJECTED");
  requireThat(result.status === 0, "UNAVAILABLE");
  try {
    const rows = JSON.parse(result.stdout);
    requireThat(Array.isArray(rows), "UNAVAILABLE");
    return rows;
  } catch { requireThat(false, "UNAVAILABLE"); }
}
