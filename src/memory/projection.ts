import { canonical, check, hash, type Data } from "./core.js";
import type { Claim, Source } from "./event.js";
import type { RecordView } from "./vault.js";

export const schema = {
  sessions: "session_ref actor_ref host run_ref started closed coverage child",
  turns: "session_ref turn_ref first_ordinal last_ordinal status",
  events: "ref session_ref turn_ref step_ref action_ref call_ref parent_call_ref ordinal observed_at kind provenance fidelity scope_ref run_ref text excerpt",
  links: "source relation target",
  claims: "ref subject predicate object units status scope_ref expires",
  coverage: "session_ref kind interval_ref state reason",
  actions: "action_ref proposal_ref declaration_ref grounding_status result outcome_ref",
  action_sources: "row_ref action_ref declaration_ref module_ref resource_ref revision_ref locator property relation result",
  module_links: "row_ref module_ref resource_ref revision_ref relation basis_ref mapping_ref",
} as const;
export type Tables = { [Name in keyof typeof schema]: Data[] };

export interface Belief extends Claim {
  ref: string; scope?: string; roots: number; status: string; reason?: string; counter: string[];
}
export interface Link {
  row_ref: string; action_ref: string | null; declaration_ref: string; module_ref: string | null;
  resource_ref: string; revision_ref: string | null; locator: string | null; property: string;
  relation: string; result: string; mapping_ref?: string; influenced: boolean;
}
function effective(events: RecordView[], e: RecordView) {
  return e.veto !== "superseded" && !events.some(x => x.fields.supersedes === e.ref);
}

export function project(events: RecordView[], currentScope?: string) {
  const tables: Tables = { sessions: [], turns: [], events: [], links: [], claims: [],
    coverage: [], actions: [], action_sources: [], module_links: [] };
  const streams = new Map<string, RecordView[]>();
  const links = new Map<string, Link>();
  const beliefs: Belief[] = [];
  const byRef = new Map(events.map(e => [e.ref, e]));
  const origins = new Map<string, Set<string>>();
  const active = new Map<string, boolean>();
  const measurements = events.filter(e => e.fields.measurement && e.provenance === "executor");
  const families = new Map<string, string>();
  for (const e of measurements) {
    const m = e.fields.measurement!;
    if (!families.has(m.origin)) families.set(m.origin, m.independentFamily);
  }
  const family = (e: RecordView) => families.get(e.fields.measurement!.origin)!;

  function add(source: Source, module: string | null, revision: string | undefined,
    declaration: string, action: string | null, result: string, relation: string) {
    const moduleRef = module ? module + "@" + revision : null;
    const key = hash(canonical([action, declaration, moduleRef, source.resource, source.revision,
      source.locator, source.property, relation]));
    const entry = { row_ref: key, action_ref: action, declaration_ref: declaration,
      module_ref: moduleRef, resource_ref: source.resource, revision_ref: source.revision ?? null,
      locator: source.locator ?? null, property: source.property, relation, result, mapping_ref: revision,
      influenced: source.followedSuggestion };
    links.set(key, entry);
  }

  for (const e of events) {
    const f = e.fields;
    if (!streams.has(e.stream)) streams.set(e.stream, []);
    const stream = streams.get(e.stream)!;
    stream.push(e);
    tables.events.push({
      ref: e.ref, session_ref: e.stream, turn_ref: f.turn, step_ref: f.step, action_ref: f.action,
      call_ref: f.call, parent_call_ref: f.parentCall, ordinal: stream.length, observed_at: f.observed ?? e.at, kind: e.kind,
      provenance: e.provenance, fidelity: e.fidelity, scope_ref: f.scope, run_ref: f.run, text: e.text,
      excerpt: (e.nbytes ?? 0) > 4096,
    });
    for (const edge of e.edges) tables.links.push({ source: e.ref, ...edge });
    const valid = !e.veto && e.edges.filter(x => x.relation === "based_on" || x.relation === "derived_from")
      .every(x => active.get(x.target) === true);
    active.set(e.ref, valid);
    const roots = new Set<string>();
    if (f.measurement && e.provenance === "executor") roots.add(family(e));
    for (const link of e.edges.filter(x => x.relation === "based_on" || x.relation === "derived_from")) {
      for (const root of origins.get(link.target) ?? []) roots.add(root);
    }
    origins.set(e.ref, roots);
    if (f.claim) {
      const c = f.claim;
      const same = measurements.filter(m => m.fields.scope === f.scope && m.fields.measurement!.subject === c.subject &&
        m.fields.measurement!.predicate === c.predicate);
      const contra = same.filter(m => m.fields.measurement!.value !== c.value || m.fields.measurement!.units !== c.units);
      const counter = [...contra, ...events.filter(m => m.fields.review === e.ref)].map(m => m.ref);
      const disproof = new Set(contra.map(family));
      const supporting = same.filter(m => !counter.includes(m.ref) && !m.veto && active.get(m.ref) !== false);
      const witnesses = new Set(supporting.map(family));
      let status = e.veto ?? "working";
      if (f.scope !== currentScope || !currentScope ||
        c.evidence.some(x => byRef.get(x.ref)?.fields.scope !== currentScope)) status = "historical";
      else if (disproof.size >= 2 && witnesses.size < 2) status = "refuted";
      else if (disproof.size && witnesses.size >= 2) status = "conflict";
      else if (counter.length || !valid) status = e.veto ?? "questioned";
      else if (witnesses.size >= 2) status = "verified";
      if (!["working", "verified"].includes(status)) active.set(e.ref, false);
      const belief = { ...c, ref: e.ref, scope: f.scope, roots: witnesses.size,
        status, reason: e.veto ?? (valid ? undefined : "unsupported premise"), counter };
      beliefs.push(belief);
      tables.claims.push({ ref: e.ref, subject: c.subject, predicate: c.predicate, object: c.value,
        units: c.units, status, scope_ref: f.scope, expires: e.expires });
    }

    if (f.curated && effective(events, e)) {
      add(f.curated.source, f.curated.module, f.curated.revision, e.ref, null, "unobserved", "curated");
    }
    if (e.kind !== "proposal") continue;
    const action = f.action!;
    const related = events.filter(x => x.stream === e.stream && x.fields.action === action);
    const results = related.filter(x => x.fields.result && x.fields.result !== "unknown");
    const result = new Set(results.map(x => x.fields.result)).size > 1 ? "conflicting" :
      (results.at(-1)?.fields.result ?? "unknown");
    const declaration = related.filter(x => x.fields.grounding && effective(events, x)).at(-1);
    const g = declaration?.fields.grounding;
    tables.actions.push({ action_ref: action, proposal_ref: e.ref,
      declaration_ref: declaration?.ref, grounding_status: g?.status ?? "unreported",
      result, outcome_ref: results.at(-1)?.ref });
    if (!declaration || g?.status !== "cited") continue;
    for (const source of g.sources) {
      const targets = f.mappings ?? [];
      const selected = source.target ? targets.filter(t => t.target === source.target) :
        (targets.length === 1 ? targets : []);
      if (!selected.length || selected.every(t => !t.modules.length)) add(source, null, undefined, declaration.ref, action, result, "cited");
      for (const t of selected) {
        for (const m of t.modules) add(source, m, t.revision, declaration.ref, action, result, "cited");
      }
    }
  }
  for (const l of links.values()) {
    if (l.action_ref) tables.action_sources.push({ ...l });
    tables.module_links.push({ ...l, basis_ref: l.declaration_ref });
  }

  for (const [session, items] of streams) {
    const first = items[0];
    const last = items.at(-1)!;
    const turns = new Map<string, number[]>();
    const incomplete = new Set<string>();
    for (const [index, e] of items.entries()) {
      const turn = e.fields.turn;
      if (turn) {
        if (!turns.has(turn)) turns.set(turn, []);
        turns.get(turn)!.push(index + 1);
      }
      const reasons = [];
      if (e.fields.reason) reasons.push(e.fields.reason);
      if (e.kind === "gap") reasons.push("observed gap");
      if (e.kind === "proposal" || e.kind === "dispatch") {
        const replies = items.filter(x => x.fields.action === e.fields.action && x.fields.call === e.fields.call &&
          Boolean(x.fields.call || x.fields.action) && ["return", "error", "denied", "result", "test_result",
            "timeout", "cancellation"].includes(x.kind));
        if (!replies.length) reasons.push("missing outcome");
        else if (!replies.some(x => x.fields.result && x.fields.result !== "unknown")) reasons.push("outcome unknown");
      }
      if (e.kind === "proposal" && !e.fields.grounding) reasons.push("missing grounding");
      for (const reason of reasons) {
        incomplete.add(turn ?? e.ref);
        tables.coverage.push({ session_ref: session, kind: e.kind, interval_ref: e.ref, state: "partial", reason });
      }
    }
    const coverage = incomplete.size ? "partial" : (last.kind !== "close" ? "open" :
      first.kind === "open" ? "observed boundaries" : "unknown start");
    tables.sessions.push({ session_ref: session, actor_ref: first.actor, host: first.fields.host,
      run_ref: first.fields.run, child: first.fields.child, started: first.kind === "open" ? first.at : null,
      closed: last.kind === "close" ? last.at : null, coverage });
    tables.coverage.push({ session_ref: session, kind: "stream", interval_ref: session, state: coverage,
      reason: "admitted events only" });
    for (const [turn, positions] of turns) tables.turns.push({ session_ref: session, turn_ref: turn,
      first_ordinal: positions[0], last_ordinal: positions.at(-1), status: incomplete.has(turn) ? "partial" : "observed" });
  }
  return { tables, links: [...links.values()], beliefs, origins, byRef };
}
export type Projection = ReturnType<typeof project>;

// Offline experiment. Sizes and tag inventory must come from an explicitly
// frozen population, including zero-citation modules, never from a search hit.
export function scoreModules(links: Link[], sizes: Record<string, number>,
  tags: Record<string, string[]>, topics: string[], basis: "cited" | "curated", complete: boolean) {
  const modules = Object.keys(sizes).sort();
  check(complete && modules.length && Object.values(sizes).every(n => Number.isSafeInteger(n) && n > 0), "INCOMPLETE");
  const useful = links.filter(l => !l.influenced && l.relation === basis &&
    (basis === "curated" || ["success", "failure"].includes(l.result)));
  check(useful.every(l => l.module_ref && Object.hasOwn(sizes, l.module_ref) && l.revision_ref), "INCOMPLETE");
  const avg = Object.values(sizes).reduce((n, x) => n + x, 0) / modules.length;
  const records = modules.map(module => {
    const citations = useful.filter(l => l.module_ref === module);
    const D = new Set(citations.map(l => l.resource_ref)).size;
    const unclassified = new Set(citations.filter(l => !Object.hasOwn(tags, l.resource_ref + "@" + l.revision_ref))
      .map(l => l.resource_ref)).size;
    const counts = [...new Set(topics)].map(topic => {
      const matching = citations.filter(l => tags[l.resource_ref + "@" + l.revision_ref]?.includes(topic));
      return { topic, f: new Set(matching.map(l => l.resource_ref)).size, citations: matching.map(l => l.row_ref) };
    });
    return { module, D, unclassified, L: sizes[module], counts };
  });
  return records.map(r => {
    let score = 0;
    const counts = r.counts.map((t, i) => {
      const df = records.filter(other => other.counts[i].f > 0).length;
      const idf = Math.log(1 + (records.length - df + 0.5) / (df + 0.5));
      score += idf * 2.2 * t.f / (t.f + 1.2 * (0.25 + 0.75 * r.L / avg));
      return { ...t, df, idf, share: r.D ? t.f / r.D : null };
    });
    return { ...r, counts, avgL: avg, score };
  }).sort((a, b) => b.score - a.score || a.module.localeCompare(b.module));
}
