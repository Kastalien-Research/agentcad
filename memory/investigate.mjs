// Local reduction over the same view as an exact read. There are no child
// principals, model destinations or tools. Each branch spends the same budget.
import { performance } from "node:perf_hooks";
import { schema, id, integer, canonical } from "./primitives.mjs";
import { terms } from "./admission.mjs";
import { readSpan } from "./vault.mjs";

export const investigateSchema = schema({
  terms,
  subject: id,
  predicate: id,
  run: id.optional(),
  session: id.optional(),
  branches: integer.positive().max(4).default(4),
  reads: integer.positive().max(20).default(20),
  bytes: integer.positive().max(262144).default(262144),
});

export function investigate(v, p) {
  const deadline = performance.now() + 300;
  const results = [];
  const origins = new Map();
  const visited = new Set();
  const missing = new Set();
  const cost = { branches: 0, reads: 1, bytes: 0, modelCalls: 0 };
  const candidates = v.find(p.terms, p.branches + 1, { session: p.session, run: p.run });
  if (candidates.length > p.branches) missing.add("candidate limit");
  function visit(ref, depth) {
    if (visited.has(ref)) return;
    if (depth > 2) {
      missing.add("depth");
      return;
    }
    if (cost.reads >= p.reads || performance.now() >= deadline) {
      missing.add("read budget");
      return;
    }
    visited.add(ref);
    cost.reads++;
    const row = v.event(ref);
    const fields = JSON.parse(row.fields);
    const provenance = v.rows(
      "SELECT target FROM @.edges WHERE source=? AND relation IN ('derived_from','based_on','observed_from') ORDER BY target",
      ref,
    );
    for (const edge of provenance) visit(edge.target, depth + 1);
    if (
      row.proof !== "executor" ||
      !row.origin ||
      fields.fact?.subject !== p.subject ||
      fields.fact?.predicate !== p.predicate ||
      row.fidelity !== "exact" ||
      (p.session && row.sid !== p.session) ||
      (p.run && fields.run !== p.run)
    )
      return;
    if (
      row.bytes > 65536 ||
      cost.bytes + row.bytes > p.bytes ||
      cost.reads >= p.reads ||
      performance.now() >= deadline
    ) {
      missing.add("exact read budget");
      return;
    }
    cost.reads++;
    cost.bytes += row.bytes;
    const exact = readSpan(v, { ref });
    const group = canonical([row.scope, row.origin, fields.fact]);
    if (origins.has(group)) return;
    origins.set(group, row.ref);
    results.push({
      fact: fields.fact,
      scope: row.scope,
      run: fields.run,
      ref,
      range: exact.range,
      digest: exact.digest,
    });
  }
  for (const candidate of candidates.slice(0, p.branches)) {
    cost.branches++;
    visit(candidate.ref, 0);
  }
  const conflicts = results.filter((a) =>
    results.some((b) => a.scope === b.scope && canonical(a.fact) !== canonical(b.fact)),
  );
  return {
    answer: conflicts.length ? "conflicting observations" : results.length ? "observations only" : "unknown",
    items: results,
    conflicts: conflicts.map((item) => item.ref),
    originRefs: [...origins.values()],
    missing: [...missing],
    truncated: !!missing.size,
    cost,
    warnings: ["Admitted observations alone cannot establish completeness."],
  };
}
