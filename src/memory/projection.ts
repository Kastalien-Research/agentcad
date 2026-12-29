import { z } from "zod";
import { type Fact, type Fields, type Meta, factId, linksFor, scope } from "./events.js";
import { type Vault } from "./vault.js";
import { canonical, check, key, sha } from "./trust.js";
import { excerpt } from "./text.js";

export const schema = {
  sessions: "session_ref actor_ref host version run_ref task_ref started closed coverage",
  turns: "session_ref turn_ref first_ordinal last_ordinal status",
  events:
    "ref session_ref turn_ref step_ref action_ref call_ref parent_call_ref ordinal observed_at kind provenance fidelity scope_ref run_ref text",
  links: "source relation target",
  claims: "ref subject predicate object status scope_ref expires",
  coverage: "session_ref kind interval_ref state reason",
  actions: "action_ref proposal_ref declaration_ref grounding_status result outcome_ref",
  action_sources:
    "row_ref action_ref declaration_ref module_ref resource_ref revision_ref locator property relation result",
  module_links: "row_ref module_ref resource_ref revision_ref relation basis_ref mapping_ref",
};
export type Item = Record<string, string | number | null>;
export type Tables = Record<keyof typeof schema, Item[]>;
export type RecordAtCut = Meta & { f: Fields; excerpt: string | null; viewOrdinal: number };
export function records(v: Vault, cut: number, visible: Set<string> | null = null) {
  // Only the producer can reconcile private receipt positions, including gaps.
  // Other views number the authorized stream at the cut, before filtering. This
  // keeps selection stable without disclosing private or withdrawn rows.
  const { grant, policy } = v.ctx;
  const producer =
    v.audience === "private" &&
    grant.destination !== "model" &&
    grant.roles.includes("capture") &&
    policy.features.includes("capture")
      ? v.sid
      : null;
  const source = v.name + ".events";
  const rows = v.ctx.db.all<Omit<RecordAtCut, "f">>(
    "SELECT e.*,e.seq AS rowid,substr(s.body,1,257) AS excerpt, " +
      "CASE WHEN e.sid=? THEN e.ordinal ELSE p.n END AS viewOrdinal " +
      "FROM (SELECT seq,row_number() OVER (PARTITION BY sid ORDER BY ordinal) AS n FROM " +
      source +
      " WHERE seq<=?) p JOIN " +
      source +
      " e ON e.seq=p.seq " +
      "LEFT JOIN " +
      v.name +
      ".search s ON s.rowid=e.seq " +
      (visible ? "WHERE e.ref IN (SELECT value FROM json_each(?)) " : "") +
      "ORDER BY e.seq LIMIT 2001",
    producer,
    cut,
    ...(visible ? [JSON.stringify([...visible])] : [])
  );
  check(rows.length <= 2000, "LIMIT");
  return rows.map((r) => ({ ...r, excerpt: excerpt(r.excerpt), f: JSON.parse(r.fields) as Fields }));
}
const activeKinds = new Set(["proposal", "dispatch", "timeout"]);
const finalKinds = new Set(["failure", "result", "denial"]);
function resultOf(events: RecordAtCut[]) {
  const observed = events.filter((e) => finalKinds.has(e.kind));
  const classes = new Set(observed.map((e) => e.kind));
  const result = classes.size > 1 ? "conflicting" : (observed.at(-1)?.kind ?? "unknown");
  return { result, outcome_ref: observed.at(-1)?.ref ?? null };
}
function statusOf(events: RecordAtCut[]) {
  return events.some(
    (e) =>
      e.kind === "gap" ||
      (activeKinds.has(e.kind) &&
        !events.some((other) => finalKinds.has(other.kind) && other.call !== null && other.call === e.call))
  );
}
function actionRows(t: Tables, events: RecordAtCut[], action: string) {
  const proposal = events.find((e) => e.kind === "proposal");
  const declaration = events.filter((e) => e.f.grounding).at(-1);
  const g = declaration?.f.grounding;
  const { result, outcome_ref } = resultOf(events);
  t.actions.push({
    action_ref: action,
    proposal_ref: proposal?.ref ?? null,
    declaration_ref: declaration?.ref ?? null,
    grounding_status: g?.status ?? "unreported",
    result,
    outcome_ref,
  });
  const mapping = proposal?.f.mapping;
  const seen = new Set<string>();
  function add(source: NonNullable<Fields["reading"]>, relation: string, basis: string) {
    const modules = new Set<string>();
    if (mapping && (source.target || mapping.matches.length === 1)) {
      for (const match of mapping.matches)
        if (!source.target || source.target === match.target) {
          for (const mod of match.modules) modules.add(mod + "@" + mapping.revision);
        }
    }
    for (const module_ref of modules.size ? modules : [null]) {
      const row = {
        action_ref: action,
        declaration_ref: basis,
        module_ref,
        resource_ref: source.resource,
        revision_ref: source.revision ?? null,
        locator: source.locator ?? null,
        property: source.property,
        relation,
        result,
      };
      const row_ref = sha(canonical(row));
      if (seen.has(row_ref)) continue;
      seen.add(row_ref);
      t.action_sources.push({ row_ref, ...row });
      t.module_links.push({
        row_ref,
        module_ref,
        resource_ref: source.resource,
        revision_ref: source.revision ?? null,
        relation,
        basis_ref: basis,
        mapping_ref: mapping?.revision ?? null,
      });
    }
  }
  if (declaration && g?.status === "cited") for (const source of g.sources) add(source, "cited", declaration.ref);
  for (const event of events) if (event.f.reading) add(event.f.reading, "opened", event.ref);
}

export type ClaimStatus =
  | "working"
  | "verified"
  | "refuted"
  | "questioned"
  | "superseded"
  | "stale"
  | "expired"
  | "conflict";
export type ClaimView = {
  ref: string;
  scope: string;
  subject: string;
  predicate: string;
  value: string;
  terms: string[];
  status: ClaimStatus;
  check: string;
  origins: string[];
  cites: string[];
  basis: string | null;
  expires: number;
};
const support = (fields: Fields) =>
  linksFor(fields).filter((edge) => edge.relation !== "supersedes" && edge.relation !== "challenges");

export function graph(v: Vault, rows: RecordAtCut[]) {
  type Path = { valid: boolean; facts: Map<string, Fact> };
  const now = v.ctx.now();
  const applicableScope = scope(v.ctx);
  const g = v.ctx.grant;
  const eligible = Boolean(g.task && g.environment && g.tools && v.current);
  const vetoes = new Map(
    v.ctx.db
      .all<{
        ref: string;
        reason: ClaimStatus;
        basis: string | null;
      }>("SELECT ref,reason,basis FROM " + v.name + ".veto")
      .map((x) => [x.ref, x])
  );
  const paths = new Map<string, Path>();
  const claims = new Map<string, ClaimView>();
  const disagreements = new Map<string, Set<string>>();
  const blocked = new Set<string>();
  // Links can only point backward. First check scope and gather independent roots.
  for (const row of rows) {
    const { f } = row;
    const veto = vetoes.get(row.ref);
    if (veto?.reason === "conflict") blocked.add(row.ref);
    const path: Path = {
      valid: eligible && row.scope === applicableScope && !veto && row.expires > now && row.kind !== "gap",
      facts: new Map(),
    };
    for (const edge of support(f)) {
      const parent = paths.get(edge.ref);
      if (blocked.has(edge.ref)) blocked.add(row.ref);
      if (!parent?.valid) path.valid = false;
      if (parent) for (const [root, measurement] of parent.facts) path.facts.set(root, measurement);
    }
    if (f.measure && f.root && row.role === "executor") path.facts.set(f.root, f.measure);
    paths.set(row.ref, path);
    if (!f.claim) continue;
    const c = f.claim;
    const origins = [...path.facts]
      .filter(([, a]) => factId(a) === factId(c) && a.value === c.value)
      .map(([root]) => root);
    const expires = Math.min(row.expires, f.evidenceExpires ?? 0);
    let status: ClaimStatus;
    if (veto) status = veto.reason;
    else if (expires <= now) status = "expired";
    else if (blocked.has(row.ref)) status = "conflict";
    else if (!path.valid) status = "stale";
    else status = origins.length >= 2 ? "verified" : "working";
    if (status !== "verified" && status !== "working") path.valid = false;
    if (path.valid) {
      if (!disagreements.has(factId(c))) disagreements.set(factId(c), new Set());
      disagreements.get(factId(c))!.add(c.value);
      v.earliest = Math.min(v.earliest, expires);
    }
    claims.set(row.ref, {
      ref: row.ref,
      scope: row.scope,
      subject: c.subject,
      predicate: c.predicate,
      value: c.value,
      status,
      terms: c.terms,
      check: c.falsifier,
      origins,
      cites: c.evidence.map((x) => x.ref),
      basis: veto?.basis ?? null,
      expires,
    });
  }
  // Older vaults may predate stored conflict vetoes. A later disagreement also
  // invalidates earlier paths, including intermediate reports and observations.
  if (![...disagreements.values()].some((values) => values.size > 1)) return [...claims.values()];
  for (const row of rows) {
    const claim = claims.get(row.ref);
    if (claim && claim.status !== "working" && claim.status !== "verified") continue;
    const disputed = row.f.claim && (disagreements.get(factId(row.f.claim))?.size ?? 0) > 1;
    if (!disputed && !support(row.f).some((edge) => blocked.has(edge.ref))) continue;
    blocked.add(row.ref);
    if (claim) claim.status = "conflict";
  }
  return [...claims.values()];
}

export function projection(v: Vault, rows: RecordAtCut[], claims: ClaimView[]): Tables {
  const t: Tables = {
    sessions: [],
    turns: [],
    events: [],
    links: [],
    claims: [],
    coverage: [],
    actions: [],
    action_sources: [],
    module_links: [],
  };
  const sessions = new Map<string, RecordAtCut[]>();
  for (const row of rows) {
    if (!sessions.has(row.sid)) sessions.set(row.sid, []);
    sessions.get(row.sid)!.push(row);
    for (const link of linksFor(row.f))
      t.links.push({ source: row.ref, relation: link.relation, target: link.ref });
    if (row.f.association) {
      const { module, pointer } = row.f.association;
      t.module_links.push({
        row_ref: row.ref,
        module_ref: module,
        resource_ref: pointer.resource,
        revision_ref: pointer.revision ?? null,
        relation: "curated",
        basis_ref: row.ref,
        mapping_ref: module.split("@")[1] ?? null,
      });
    }
  }
  for (const [sid, events] of sessions) {
    const first = events[0];
    const last = events.at(-1)!;
    const turns = new Map<string, RecordAtCut[]>();
    const actions = new Map<string, RecordAtCut[]>();
    const { version } = v.ctx.db.one<{ version: string }>(
      "SELECT version FROM " + v.name + ".streams WHERE sid=?",
      sid
    )!;
    const closed = ["closed", "aborted"].includes(last.kind) ? last.at : null;
    const partial =
      statusOf(events) ||
      first.kind !== "opened" ||
      last.kind === "aborted" ||
      events.some((e, i) => e.ordinal !== i + 1);
    const coverage = partial ? "partial" : closed ? "closed" : "open";
    t.sessions.push({
      session_ref: sid,
      actor_ref: first.actor,
      host: first.host,
      version,
      run_ref: first.run,
      task_ref: first.task,
      started: first.at,
      closed,
      coverage,
    });
    t.coverage.push({
      session_ref: sid,
      kind: "stream",
      interval_ref: sid,
      state: coverage,
      reason: partial ? "missing boundary, receipt or interval" : null,
    });
    for (const row of events) {
      if (row.turn) {
        if (!turns.has(row.turn)) turns.set(row.turn, []);
        turns.get(row.turn)!.push(row);
      }
      if (row.action) {
        if (!actions.has(row.action)) actions.set(row.action, []);
        actions.get(row.action)!.push(row);
      }
      t.events.push({
        ref: row.ref,
        session_ref: sid,
        turn_ref: row.turn,
        step_ref: row.step,
        action_ref: row.action,
        call_ref: row.call,
        parent_call_ref: row.f.parentCall ?? null,
        ordinal: row.viewOrdinal,
        observed_at: row.f.observedAt ?? row.at,
        kind: row.kind,
        provenance: row.role,
        fidelity: row.fidelity,
        scope_ref: row.scope,
        run_ref: row.run,
        text: row.excerpt,
      });
    }
    for (const [turn, members] of turns)
      t.turns.push({
        session_ref: sid,
        turn_ref: turn,
        first_ordinal: members[0].viewOrdinal,
        last_ordinal: members.at(-1)!.viewOrdinal,
        status: statusOf(members) ? "incomplete" : "observed",
      });
    for (const [action, members] of actions) actionRows(t, members, action);
  }
  for (const c of claims)
    t.claims.push({
      ref: c.ref,
      subject: c.subject,
      predicate: c.predicate,
      object: c.value,
      status: c.status,
      scope_ref: c.scope,
      expires: c.expires,
    });
  return t;
}

const rankInput = z
  .object({
    topics: key.array().min(1).max(8),
    sizes: z.record(z.number().int().positive().safe()),
    dictionary: z.record(key.array().max(24)),
    basis: z.enum(["cited", "curated"]).default("cited"),
  })
  .strict();
/** Authorized frozen census only. Supply verified line counts and edition tags from the evaluator. */
export function rankModules(t: Tables, input: unknown) {
  const { topics, sizes, dictionary, basis } = rankInput.parse(input);
  const modules = Object.keys(sizes);
  const N = modules.length;
  const missing = t.actions.filter((x) => x.grounding_status === "unreported").length;
  check(N && (basis === "curated" || (!missing && !t.coverage.some((x) => x.state !== "closed"))), "INCOMPLETE");
  const avgL = Object.values(sizes).reduce((x, y) => x + y, 0) / N;
  const rows = t.module_links.filter(
    (r) =>
      r.relation === basis &&
      (basis === "curated" ||
        t.action_sources.some((a) => a.row_ref === r.row_ref && ["failure", "result"].includes(String(a.result))))
  );
  check(
    rows.every((r) => r.module_ref && Object.hasOwn(sizes, r.module_ref)),
    "INCOMPLETE"
  );
  return modules
    .map((module) => {
      const citations = rows.filter((r) => r.module_ref === module);
      const D = new Set(citations.map((c) => c.resource_ref)).size;
      const L = sizes[module];
      const scores = [...new Set(topics)].map((topic) => {
        const relevant = rows.filter((r) => dictionary[r.resource_ref + "@" + r.revision_ref]?.includes(topic));
        const f = new Set(relevant.filter((r) => r.module_ref === module).map((r) => r.resource_ref)).size;
        const df = new Set(relevant.map((r) => r.module_ref)).size;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        return {
          topic,
          f,
          df,
          idf,
          share: D ? f / D : null,
          score: (idf * 2.2 * f) / (f + 1.2 * (0.25 + (0.75 * L) / avgL)),
        };
      });
      return {
        module,
        L,
        D,
        N,
        avgL,
        scores,
        citations,
        unclassified: citations.filter((r) => !dictionary[r.resource_ref + "@" + r.revision_ref]).length,
        score: scores.reduce((sum, s) => sum + s.score, 0),
      };
    })
    .sort((a, b) => b.score - a.score || a.module.localeCompare(b.module));
}
