import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { canonical, check, hash, id, integer, schema, z } from "./primitives.mjs";
import { card, keyed, readSpan } from "./vault.mjs";
import { terms, refType, scope } from "./admission.mjs";
import { currentAttempt } from "./registry.mjs";

const choices = z.enum(["raw", "full", "one", "corroborated"]);
export const graphSchemas = {
  state: schema({
    view: z.enum(["claims", "entities", "constraints", "unresolved", "changes"]).default("claims"),
  }),
  suggest: schema({
    terms: terms.optional(),
    strength: choices.default("raw"),
    belief: refType.optional(),
    ref: refType.optional(),
    key: id.optional(),
    tool: id.optional(),
    catalogVersion: id.optional(),
    limit: integer.positive().max(8).default(8),
  }).refine((p) => !!p.terms || !!p.ref || !!p.key),
  checkPacket: schema({ packet: z.string().length(64) }),
  recordExposure: schema({
    packet: z.string().length(64),
    placement: id,
    stage: z.enum(["offered", "included", "submitted", "unknown"]),
    context: id,
  }),
};

function current(v, home) {
  const c = v.ctx;
  if (!c.task || !c.tree || !c.environment || !c.toolVersion) return false;
  if (c.noPins) return true;
  if (!c.run || !c.activeGeneration || !c.policy.features.includes("coordination")) return false;
  const file = join(home, "registry-" + hash(c.group) + ".sqlite");
  if (!existsSync(file) || !c.registry) return false;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM incarnation WHERE id=? AND stamp=?").get(c.registry.id, c.registry.stamp))
      return false;
    currentAttempt(db, c, { runId: c.run, generation: c.activeGeneration });
    return true;
  } catch {
    return false;
  } finally {
    db.close();
  }
}

// Edges point strictly backwards. Replaying in admission order validates every
// intermediate without recursion. No inferred merge is required for exact read.
export function graph(v, home) {
  const valid = current(v, home);
  const claims = [];
  const sources = new Map();
  const rows = v.rows("SELECT * FROM @.events ORDER BY seq LIMIT 2001");
  check(rows.length <= 2000, "LIMIT");
  const applicable = scope(v.ctx);
  for (const row of rows) {
    const fields = JSON.parse(row.fields);
    const relations = v.rows(
      "SELECT relation,target FROM @.edges WHERE source=? ORDER BY relation,target",
      row.ref,
    );
    const required = relations.filter((edge) => edge.relation === "based_on" || edge.relation === "derived_from");
    const prior = required.map((edge) => sources.get(edge.target));
    const inherited = prior.every((node) => node?.eligible);
    const roots = new Map();
    for (const item of prior) {
      if (!item?.eligible) continue;
      for (const [origin, journal] of item.roots) roots.set(origin, journal);
    }
    const fence = v.get("SELECT status FROM @.fences WHERE ref=?", row.ref)?.status;
    const eligible =
      valid &&
      applicable === row.scope &&
      !fence &&
      inherited &&
      !["quota", "withheld", "oversize"].includes(row.fidelity) &&
      row.kind !== "gap";
    if (row.proof === "executor" && row.origin && fields.fact && eligible && row.fidelity === "exact") {
      // A structured fact is supplied by an independently delegated witness.
      // Repeating the same witness or quoting it cannot add a family.
      roots.set(row.origin, { value: fields.fact, ref: row.ref });
    }
    sources.set(row.ref, { eligible, roots });
    if (row.kind !== "report") continue;
    const activeRoots = [...roots.values()].filter((root) => canonical(root.value) === canonical(fields.claim));
    const status = fence ?? (!eligible ? "stale" : activeRoots.length >= 2 ? "verified" : "working");
    const counter = v.rows("SELECT source FROM @.edges WHERE target=? AND relation='contradicts'", row.ref);
    claims.push({
      ref: row.ref,
      claim: fields.claim,
      status,
      scope: row.scope,
      expires: row.expires,
      text: v.payload(row).toString(),
      author: fields.actor,
      falsifier: fields.falsifier,
      terms: fields.terms,
      evidence: required.map((e) => e.target),
      confirmations: activeRoots.length,
      counter: counter.map((e) => e.source),
    });
  }
  const facts = rows
    .filter((row) => row.scope === applicable && row.proof === "executor")
    .flatMap((row) => {
      const fact = JSON.parse(row.fields).fact;
      return fact && sources.get(row.ref)?.eligible ? [{ ref: row.ref, fact }] : [];
    });
  return { valid, claims, facts };
}

function packet(v, ctx, state) {
  // An upper bound of one token per byte fits the byte-fallback budget
  // without relying on one vendor's tokenizer. Never split a claim.
  const claims = [];
  const limit = 512;
  const id = keyed(
    ctx,
    "packet/1",
    ctx.actor,
    ctx.host,
    ctx.session,
    ctx.child ?? null,
    ctx.destination,
    ctx.context,
    scope(ctx),
    v.meta.stamp,
    ctx.generation,
    state.valid,
  );
  const view = { schema: "uc.state/1", task: ctx.task, context: ctx.context, packet: id, claims, omitted: false };
  if (!ctx.policy.features.includes("packets") || !state.valid) return;
  if (Buffer.byteLength(JSON.stringify(view)) > limit) return;
  for (const claim of state.claims.toReversed()) {
    if (!["working", "verified"].includes(claim.status)) continue;
    const next = { ref: claim.ref, statement: claim.text, status: claim.status, check: claim.falsifier };
    const candidate = JSON.stringify({ ...view, claims: [...claims, next] });
    if (claims.length >= 4 || Buffer.byteLength(candidate) > limit) {
      view.omitted = true;
      continue;
    }
    claims.push(next);
  }
  return view;
}

function toolRank(ctx, terms, version) {
  const catalog = ctx.policy.catalog.filter((tool) => ctx.tools.includes(tool.name) && tool.version === version);
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE tools USING fts5(name,description,tags)");
    for (const tool of catalog)
      db.prepare("INSERT INTO tools VALUES(?,?,?)").run(tool.name, tool.description, tool.tags.join(" "));
    const query = terms.map((t) => '"' + t.replaceAll('"', '""') + '"').join(" OR ");
    return db
      .prepare("SELECT name,bm25(tools,4,1,2) score FROM tools WHERE tools MATCH ? ORDER BY score,name LIMIT 64")
      .all(query);
  } finally {
    db.close();
  }
}

export function ordered(raw, hints, limit, strength, required = []) {
  const key = (row) => row.ref ?? row.name;
  const selected = new Map();
  function fill(items) {
    for (const item of items) {
      if (selected.size === limit) break;
      if (!selected.has(key(item))) selected.set(key(item), item);
    }
  }
  fill(required);
  if (strength === "one") {
    fill(raw.slice(0, Math.min(6, limit - 1)));
    const scores = hints
      .map((item, index) => {
        const rank = raw.findIndex((row) => key(row) === key(item));
        return {
          item,
          score: (rank >= 0 ? 1 / (5 + rank) : 0) + 0.25 / (5 + index),
          rank: rank < 0 ? Infinity : rank,
        };
      })
      .filter((r) => !raw.slice(0, limit).some((item) => key(item) === key(r.item)));
    scores.sort((a, b) => b.score - a.score || a.rank - b.rank || key(a.item).localeCompare(key(b.item)));
    if (scores[0]) fill([scores[0].item]);
  } else if (strength !== "raw") fill(hints);
  fill(raw);
  return [...selected.values()];
}

export function feedback(v, ctx, op, p, { home, requestId }) {
  if (op === "suggest" && p.ref) return { path: "explicit_ref", items: [readSpan(v, { ref: p.ref })] };
  if (op === "suggest" && p.key) {
    const matches = ctx.bindings.filter((binding) => binding.key === p.key);
    if (!current(v, home) || matches.length !== 1) return { path: "unresolved", items: [] };
    const row = v.event(matches[0].ref);
    if (
      row.scope !== scope(ctx) ||
      row.proof !== "executor" ||
      row.fidelity !== "exact" ||
      v.get("SELECT 1 FROM @.fences WHERE ref=?", row.ref)
    )
      return { path: "unresolved", items: [] };
    return { path: "binding_lookup", items: [readSpan(v, { ref: row.ref })] };
  }
  const state = graph(v, home);
  const active = packet(v, ctx, state);
  if (op === "state") {
    const subset =
      p.view === "constraints"
        ? state.facts
        : p.view === "entities"
          ? [...new Set(state.claims.map((item) => item.claim.subject))].map((subject) => ({
              subject,
              sources: state.claims.filter((item) => item.claim.subject === subject).map((item) => item.ref),
            }))
          : p.view === "unresolved"
            ? state.claims.filter((item) => !["verified", "refuted"].includes(item.status))
            : p.view === "changes"
              ? state.claims.filter((item) => ["questioned", "superseded", "refuted"].includes(item.status))
              : state.claims;
    return {
      items: subset.slice(-8),
      truncated: subset.length > 8,
      resource: active,
      current: state.valid,
      selection: "on demand",
      warnings: [],
    };
  }
  if (op === "checkPacket" || op === "recordExposure") {
    check(active && active.packet === p.packet, "STALE_VIEW");
    if (op === "recordExposure") {
      check(p.context === ctx.context, "FENCED");
      const receipt = keyed(ctx, ctx.lease, requestId);
      const fingerprint = keyed(ctx, p.packet, p.placement);
      const prior = v.get("SELECT stage,packet FROM @.exposure WHERE id=?", receipt);
      if (prior) check(prior.stage === p.stage && prior.packet === fingerprint, "KEY_REUSED");
      v.run(
        "INSERT INTO @.exposure VALUES(?,?,?,?) ON CONFLICT DO NOTHING",
        receipt,
        p.stage,
        fingerprint,
        ctx.time,
      );
    }
    return { current: true, packet: active.packet };
  }
  const scopeRef = scope(ctx);
  const raw = v.find(p.terms, 64, { scope: scopeRef }).map((row) => card(v, row, p.terms));
  const rawTools = p.tool
    ? ctx.policy.catalog
        .filter(
          (tool) => tool.name === p.tool && tool.version === p.catalogVersion && ctx.tools.includes(tool.name),
        )
        .map((tool) => ({ name: tool.name }))
    : toolRank(ctx, p.terms, p.catalogVersion);
  if (p.tool) check(rawTools.length, "UNAVAILABLE");
  const suitable = state.claims.filter(
    (item) => ["working", "verified"].includes(item.status) && item.scope === scopeRef && item.terms?.length,
  );
  let belief = p.belief
    ? suitable.find((item) => item.ref === p.belief)
    : suitable.length === 1
      ? suitable[0]
      : null;
  if (!state.valid || p.strength === "raw" || (p.strength === "corroborated" && belief?.confirmations < 2))
    belief = null;
  const evidenceEnabled = !!belief && ctx.policy.features.includes("rankEvidence");
  const toolsEnabled = !!belief && !p.tool && ctx.policy.features.includes("rankTools");
  const hint = evidenceEnabled
    ? v.find(belief.terms, 64, { scope: scopeRef, excludeReports: true }).map((row) => card(v, row, belief.terms))
    : [];
  const hintTools = toolsEnabled ? toolRank(ctx, belief.terms, p.catalogVersion) : [];
  const disputed = state.claims.filter(
    (item) => item.scope === scopeRef && ["questioned", "refuted"].includes(item.status),
  );
  const counters = disputed
    .flatMap((item) => item.counter)
    .concat(
      state.facts
        .filter((entry) =>
          disputed.some(
            (item) => entry.fact.subject === item.claim.subject && entry.fact.predicate === item.claim.predicate,
          ),
        )
        .map((entry) => entry.ref),
    );
  const required = counters.slice(-1).map((ref) => card(v, v.event(ref)));
  const baseline = ordered(raw, [], p.limit, "raw", required);
  const evidence = ordered(raw, hint, p.limit, p.strength, required);
  const tools = ordered(rawTools, hintTools, p.limit, p.strength);
  const displaced = {
    evidence: baseline.filter((a) => !evidence.some((b) => b.ref === a.ref)).map((a) => a.ref),
    tools: rawTools
      .slice(0, p.limit)
      .filter((a) => !tools.some((b) => b.name === a.name))
      .map((a) => a.name),
  };
  return {
    path: evidenceEnabled || toolsEnabled ? "conditioned_search" : "raw_search",
    evidence,
    tools,
    raw: raw.slice(0, p.limit),
    rawTools: rawTools.slice(0, p.limit),
    required,
    guidedBy: evidenceEnabled || toolsEnabled ? belief.ref : undefined,
    conflicts:
      !p.belief && suitable.length > 1
        ? suitable.map((c) => ({ ref: c.ref, check: c.falsifier })).slice(0, 4)
        : [],
    resource: active,
    displaced,
  };
}
