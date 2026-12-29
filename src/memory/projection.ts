import { opaque, requireThat, sha, stable } from "./base.js";
import type { Fields, Item, Link, RecordRow, Scope } from "./events.js";
import { unpack } from "./events.js";
import type { Row, Tables } from "./sql.js";
import type { Vault } from "./vault.js";

export type ClaimStatus =
  "working" | "verified" | "historical" | "questioned" | "refuted" | "superseded" | "expired" | "unsupported";
export type ClaimView = {
  ref: string;
  subject: string;
  predicate: string;
  value: string;
  status: ClaimStatus;
  author: string;
  type: string;
  expires: number;
  terms: string[];
  falsifier: string;
  evidence: Link[];
  roots: number;
};
type Draft = { proposal?: Item; declaration?: Item; attempts: Item[] };
type SessionRow = {
  session: string;
  actor: string;
  host: string;
  run: string | null;
  first: number;
  closed: number | null;
  partial: number;
  adapter: string;
};
type Turn = { session_ref: string; turn_ref: string; first_ordinal: number; last_ordinal: number; status: string };
export const logicalAction = (v: Vault, s: string, a: string) => opaque(v.d.config.secret, [s, a]);
const scopeId = (scope: Scope) => sha(stable(scope));
const current = (c: ClaimStatus) => c === "working" || c === "verified";
export const usable = (c: ClaimView) => current(c.status);
const key = (e: Item) => [e.session, e.turn ?? "unknown"].join(":");

export class Snapshot {
  readonly rows: Item[];
  readonly claims = new Map<string, ClaimView>();
  newestClaims() {
    const result: ClaimView[] = [];
    for (let i = this.rows.length - 1; i >= 0; i--) {
      const c = this.claims.get(this.rows[i].ref);
      if (c) result.push(c);
    }
    return result;
  }
  readonly tables: Tables;
  readonly actions = new Map<string, Draft>();
  readonly v: Vault;
  readonly partial: boolean;
  readonly incomplete: boolean;
  constructor(v: Vault, withState = false) {
    this.v = v;
    const rows = v.d.all<RecordRow>("SELECT * FROM v.events ORDER BY seq LIMIT 2001");
    this.partial = rows.length > 2000;
    const links = new Map<string, Link[]>();
    const records = v.d.all<{
      source: string;
      target: string;
      relation: Link["relation"];
      lo: number | null;
      hi: number;
    }>(`
      SELECT * FROM v.links WHERE source IN (SELECT ref FROM v.events ORDER BY seq LIMIT 2000)`);
    for (const l of records) {
      links.set(l.source, [
        ...(links.get(l.source) ?? []),
        { ref: l.target, relation: l.relation, ...(l.lo === null ? {} : { range: [l.lo, l.hi] as [number, number] }) },
      ]);
    }
    this.rows = rows.slice(0, 2000).map((e) => unpack(e, links.get(e.ref) ?? []));
    const sessions = v.d.all<SessionRow>("SELECT * FROM v.streams ORDER BY first, session LIMIT 2001");
    this.partial ||= sessions.length > 2000;
    this.incomplete = this.partial || sessions.some((s) => s.partial);
    this.tables = {
      sessions: [],
      turns: [],
      events: [],
      coverage: [],
      links: [],
      claims: [],
      actions: [],
      action_sources: [],
      module_links: [],
    };
    const turns = new Map<string, Turn>();
    for (const s of sessions) {
      const coverage = s.partial ? "partial" : s.closed ? "closed" : "open";
      this.tables.sessions.push({
        session_ref: s.session,
        actor_ref: s.actor,
        host: s.host,
        run_ref: s.run,
        started: s.first,
        closed: s.closed,
        coverage,
        adapter: s.adapter,
      });
      this.tables.coverage.push({
        session_ref: s.session,
        interval_ref: s.session,
        kind: "observed",
        state: coverage,
        reason: s.partial ? "withheld, expired or known gap" : s.closed ? "stream closed" : "terminal callback absent",
      });
    }
    const ordinals = new Map<string, number>();
    const incomplete = new Map<string, Set<string>>();
    for (const row of this.rows) {
      const ordinal = (ordinals.get(row.session) ?? 0) + 1;
      ordinals.set(row.session, ordinal);
      const turn = turns.get(key(row)) ?? {
        session_ref: row.session,
        turn_ref: row.turn ?? "unknown",
        first_ordinal: ordinal,
        last_ordinal: ordinal,
        status: "observed",
      };
      turn.last_ordinal = ordinal;
      const calls = incomplete.get(key(row)) ?? new Set<string>();
      if (row.call) {
        if (row.kind === "proposal" || row.kind === "timeout") calls.add(row.call);
        if (["returned", "error", "test_result", "denied", "effect"].includes(row.kind)) calls.delete(row.call);
      }
      incomplete.set(key(row), calls);
      if (row.kind === "gap" || row.fidelity === "withheld") turn.status = "partial";
      turns.set(key(row), turn);
      const action = row.action ? logicalAction(v, row.session, row.action) : null;
      if (action) {
        const draft: Draft = this.actions.get(action) ?? { attempts: [] };
        if (row.kind === "proposal") draft.proposal ??= row;
        if ((row.kind === "proposal" || row.kind === "ground") && row.fields.grounding) draft.declaration = row;
        draft.attempts.push(row);
        this.actions.set(action, draft);
      }
      this.tables.events.push({
        ref: row.ref,
        session_ref: row.session,
        turn_ref: turn.turn_ref,
        step_ref: row.step,
        action_ref: action,
        call_ref: row.call,
        ordinal,
        observed_at: row.observed,
        kind: row.kind,
        provenance: row.provenance,
        fidelity: row.fidelity,
        scope_ref: scopeId(row.fields.scope),
        run_ref: row.run,
        text: row.preview,
      });
      for (const l of row.links) this.tables.links.push({ source: row.ref, relation: l.relation, target: l.ref });
      if (row.kind === "association") this.curated(row);
    }
    for (const [k, t] of turns)
      this.tables.turns.push({ ...t, status: incomplete.get(k)?.size ? "incomplete" : t.status });
    for (const [action, draft] of this.actions) this.action(action, draft);
    if (withState) this.evaluate();
  }
  private curated(row: Item) {
    const source = row.fields.resource!;
    const module = row.fields.module + "@" + row.fields.scope.tree;
    this.tables.module_links.push({
      row_ref: row.ref,
      module_ref: module,
      resource_ref: source.resource,
      revision_ref: source.revision,
      relation: "curated",
      basis_ref: row.ref,
      mapping_ref: row.fields.scope.tree,
    });
  }
  private action(action: string, d: Draft) {
    const effects = d.attempts.filter((e) => e.provenance === "executor" && e.fields.outcome);
    const denied = d.attempts.find((e) => e.kind === "denied");
    const outcomes = new Set(effects.map((e) => e.fields.outcome));
    const result =
      outcomes.size > 1 || (denied && effects.length)
        ? "conflicting"
        : (effects.at(-1)?.fields.outcome ?? (denied ? "denied" : "unknown"));
    const declaration = d.declaration;
    const grounding = declaration?.fields.grounding;
    this.tables.actions.push({
      action_ref: action,
      proposal_ref: d.proposal?.ref ?? null,
      declaration_ref: declaration?.ref ?? null,
      grounding_status: grounding?.status ?? "unreported",
      result,
      outcome_ref: effects.at(-1)?.ref ?? denied?.ref ?? null,
    });
    if (!declaration || grounding?.status !== "cited") return;
    const seen = new Set<string>();
    for (const s of grounding.sources) {
      const target = s.target ? declaration.fields.targets[s.target] : [];
      for (const module of target?.length ? target : [null]) {
        const row = {
          action_ref: action,
          declaration_ref: declaration.ref,
          module_ref: module,
          resource_ref: s.resource,
          revision_ref: s.revision,
          locator: s.locator ?? null,
          property: s.property,
          relation: "cited",
          result,
        };
        const row_ref = sha(stable(row));
        if (seen.has(row_ref)) continue;
        seen.add(row_ref);
        this.tables.action_sources.push({ row_ref, ...row });
        if (module)
          this.tables.module_links.push({
            row_ref,
            module_ref: module,
            resource_ref: s.resource,
            revision_ref: s.revision,
            relation: "cited",
            basis_ref: declaration.ref,
            mapping_ref: module.split("@")[1],
          });
      }
    }
  }
  /** Replay in admission order. Edges can only point backward. Every required
   * intermediate must be current, even if a terminal observation survives. */
  private evaluate() {
    const v = this.v;
    const scope = v.scope;
    const asOf = v.d.clock();
    const status = new Map(
      v.d.all<{ ref: string; status: ClaimStatus }>("SELECT * FROM v.veto").map((r) => [r.ref, r.status]),
    );
    type Proof = { valid: boolean; roots: Map<string, Fields["fact"]>; depth: number };
    const proofs = new Map<string, Proof>();
    for (const e of this.rows) {
      const c = e.fields.claim;
      const roots = new Map<string, Fields["fact"]>();
      const applicable = stable(e.fields.scope) === stable(scope) && !!scope.task;
      let valid = applicable && !this.partial && e.fidelity !== "withheld" && !status.has(e.ref);
      let depth = 0;
      if (e.fields.fact && e.fields.origin && e.provenance === "executor") roots.set(e.fields.origin, e.fields.fact);
      for (const l of e.links.filter((x) => ["based_on", "derived_from", "observed_from"].includes(x.relation))) {
        const p = proofs.get(l.ref);
        if (!p?.valid || p.depth >= 16 || p.roots.size + roots.size > 128) {
          valid = false;
          continue;
        }
        depth = Math.max(depth, p.depth + 1);
        if (l.range) {
          const origin = this.rows.find((r) => r.ref === l.ref);
          if (!origin || l.range[0] !== 0 || l.range[1] !== origin.bytes) continue;
        }
        for (const [root, f] of p.roots) roots.set(root, f);
      }
      if (c) {
        const expires = Math.min(e.admitted + c.validForMs, e.expires);
        // Filtered and earlier pages can carry premises of later claims.
        // Bound the complete projection before filtering or paginating it.
        if (applicable && expires > asOf && !status.has(e.ref)) v.limitValidity(expires);
        const supporting = [...roots.values()].filter(
          (f) => f && f.subject === c.subject && f.predicate === c.predicate && f.value === c.value,
        );
        const state: ClaimStatus = !applicable
          ? "historical"
          : (status.get(e.ref) ??
            (expires <= asOf ? "expired" : !valid ? "unsupported" : supporting.length >= 2 ? "verified" : "working"));
        valid &&= current(state);
        this.claims.set(e.ref, {
          ref: e.ref,
          subject: c.subject,
          predicate: c.predicate,
          value: c.value,
          type: c.type,
          author: e.fields.actor,
          expires,
          status: state,
          terms: c.terms,
          falsifier: c.falsifier,
          evidence: e.links,
          roots: supporting.length,
        });
        this.tables.claims.push({
          ref: e.ref,
          subject: c.subject,
          predicate: c.predicate,
          object: c.value,
          status: state,
          scope_ref: scopeId(e.fields.scope),
          expires,
        });
      }
      proofs.set(e.ref, { valid, roots, depth });
    }
  }
  coverage() {
    return {
      state: this.incomplete ? "partial" : "observed",
      roster: "only bound streams",
      terminal: "see sessions",
      missingDeclarations: this.tables.actions.filter((a) => a.grounding_status === "unreported" && a.proposal_ref)
        .length,
    };
  }
}

/** One approved topic dictionary per edition and a measured, frozen module
 * population. Ranking cannot create links or suppress an exchange. */
export function moduleScores(
  snapshot: Snapshot,
  topics: string[],
  lines: Record<string, number>,
  tags: Record<string, string[]>,
  b = 0.75,
) {
  const modules = Object.keys(lines);
  requireThat(
    !snapshot.incomplete &&
      !snapshot.coverage().missingDeclarations &&
      modules.length &&
      Object.values(lines).every((n) => Number.isSafeInteger(n) && n > 0) &&
      b >= 0 &&
      b <= 1,
    "INCOMPLETE",
  );
  const avg = Object.values(lines).reduce((a, n) => a + n, 0) / modules.length;
  const index = new Map(modules.map((m) => [m, new Map<string, Set<string>>()]));
  const refs = new Map<string, Set<string>>();
  const wanted = [...new Set(topics)];
  const unknown = new Set<string>();
  for (const row of snapshot.tables.action_sources) {
    if (!["passed", "failed", "changed", "unchanged"].includes(String(row.result))) continue;
    const key = String(row.resource_ref) + "@" + row.revision_ref;
    const mod = String(row.module_ref);
    const families = index.get(mod);
    requireThat(families, "INCOMPLETE");
    const resource = String(row.resource_ref);
    const values = families.get(resource) ?? new Set<string>();
    if (!Object.hasOwn(tags, key)) unknown.add(key);
    for (const name of tags[key] ?? []) values.add(name);
    families.set(resource, values);
    const evidence = refs.get(mod) ?? new Set<string>();
    evidence.add(String(row.declaration_ref));
    refs.set(mod, evidence);
  }
  const counts = modules.map((module) => {
    const all = [...index.get(module)!.values()];
    return {
      module,
      lines: lines[module],
      families: all.length,
      evidence: [...(refs.get(module) ?? [])],
      hits: wanted.map((topic) => all.filter((s) => s.has(topic)).length),
    };
  });
  const df = wanted.map((_, i) => counts.filter((c) => c.hits[i] > 0).length);
  const items = counts.map((c) => ({
    ...c,
    share: c.hits.map((n) => (c.families ? n / c.families : null)),
    density: (c.families * 1000) / c.lines,
    score: c.hits.reduce(
      (sum, n, i) =>
        sum +
        (Math.log(1 + (modules.length - df[i] + 0.5) / (df[i] + 0.5)) * 2.2 * n) /
          (n + 1.2 * (1 - b + (b * c.lines) / avg)),
      0,
    ),
  }));
  return {
    items: items.sort((a, c) => c.score - a.score || a.module.localeCompare(c.module)),
    df,
    avg,
    topics: wanted,
    unclassified: [...unknown],
    experimental: true,
  };
}
