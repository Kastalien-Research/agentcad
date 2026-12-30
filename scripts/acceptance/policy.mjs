// This projection is private to the runner. Its input is never an MCP or
// worker argument. The offline adapter exercises exactly this reduction.
import { z } from "zod";

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}(?![\s\S])/);
const seq = z.number().int().positive().safe();
const record = shape => z.object(shape).strict();
const candidate = record({ id, revision: id, attempt: id, start: seq });
export const selection = record({ pin: id, candidate });
const observation = record({
  by: z.enum(["runner", "other"]), basis: z.enum(["external", "self", "incomplete"]),
  trial: id, seq, value: z.enum(["PASS", "FAIL", "UNKNOWN", "TIMEOUT", "ERROR"]), reason: id.nullable(),
});
const check = record({ id, negativeCode: id });
const requirement = record({ id, sourceRef: id, checks: check.array().nonempty() });
const snapshot = record({
  plan: record({ pin: id, cut: seq, requirements: requirement.array().nonempty() }),
  controls: record({ pin: id, check: id, good: observation, bad: observation }).array(),
  candidates: candidate.array(),
  results: record({ pin: id, candidate, check: id, observation }).array(),
  advice: z.object({}), nomination: selection.nullable(), grant: selection.nullable(),
});

const stop = (preflight = "INVALID", blocked = []) => ({
  preflight, blocked, outcomes: [], eligible: [], selected: null, mayRecordAcceptance: false,
});
const unique = rows => new Set(rows.map(row => row.id)).size === rows.length;
const same = (a, b) => a.id === b.id && a.revision === b.revision && a.attempt === b.attempt && a.start === b.start;
const owned = o => o.by === "runner";

export function decide(input) {
  const parsed = snapshot.safeParse(input);
  if (!parsed.success) return stop();
  const { plan: { pin, requirements, cut }, candidates, controls, results, nomination, grant } = parsed.data;
  const checks = requirements.flatMap(r => r.checks);
  if (![requirements, checks, candidates].every(unique)) return stop();

  const reserved = new Set();
  const blocked = [];
  for (const { id, negativeCode } of checks) {
    const pairs = controls.filter(p => p.pin === pin && p.check === id && owned(p.good) && owned(p.bad));
    const { good, bad } = pairs[0] ?? {};
    if (pairs.length !== 1 || good.basis !== "external" || bad.basis !== "external" ||
        good.seq >= cut || bad.seq >= cut || good.trial === bad.trial ||
        good.value !== "PASS" || good.reason !== null || bad.value !== "FAIL" || bad.reason !== negativeCode) {
      blocked.push(id);
      continue;
    }
    reserved.add(good.trial);
    reserved.add(bad.trial);
  }
  if (blocked.length) return stop("HOLD", blocked.sort());

  const outcomes = [], eligible = [];
  const supported = o => o.basis === "external" && !reserved.has(o.trial);
  for (const c of candidates.sort((a, b) => a.id < b.id ? -1 : 1)) {
    const failed = [], unknown = [];
    for (const { id } of checks) {
      const rows = c.start <= cut ? [] : results.filter(r => r.pin === pin && r.check === id &&
        same(r.candidate, c) && owned(r.observation) && r.observation.seq > c.start).map(r => r.observation);
      if (rows.some(o => supported(o) && o.value === "FAIL" && o.reason !== null)) failed.push(id);
      else if (rows.length !== 1 || !supported(rows[0]) || rows[0].value !== "PASS" || rows[0].reason !== null) unknown.push(id);
    }
    const state = failed.length ? "FAILED" : unknown.length ? "UNVERIFIED" : "ELIGIBLE";
    outcomes.push({ id: c.id, state, failed: failed.sort(), unknown: unknown.sort() });
    if (state === "ELIGIBLE") eligible.push(c);
  }
  const selected = nomination?.pin === pin && eligible.some(c => same(c, nomination.candidate)) ? nomination : null;
  return { preflight: "READY", blocked: [], outcomes, eligible, selected,
    mayRecordAcceptance: !!selected && grant?.pin === pin && same(selected.candidate, grant.candidate) };
}
