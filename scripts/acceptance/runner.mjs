// Host only. The trusted integration owns source resolution, population and
// destination access. Neither the worker nor the ranker has a receipt API.
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual as equal } from "node:util";
import { inScope, path } from "../workers/protocol.mjs";
import { collectDeletion, collectFile, digest, fileRequest, original, readTree, revision } from "./files.mjs";
import { collectStatus, proposal, resolveProposal } from "./proposals.mjs";
import { bindWorkload, collectWorkload } from "./workload.mjs";
import { decide, selection } from "./policy.mjs";
import { availableDestination } from "../../plugins/unicomplex-impact/accepted.mjs";

const json = JSON.stringify;
const unknown = { value: "UNKNOWN", reason: null };
const stale = reason => { throw new Error("Missing or stale managed evidence, nomination or authority." +
  (reason ? " " + reason : "")); };

function compare({ expected, actual }) {
  if (!Array.isArray(actual)) return unknown;
  if (equal(expected, actual)) return { value: "PASS", reason: null };
  return { value: "FAIL", reason: equal(actual, expected.slice(0, actual.length)) ? "missing" : "mismatch" };
}

const managedAdapters = Object.freeze({
  collect(check, context) {
    switch (check.method) {
      case "http-status": return collectStatus(check, context);
      case "archive": case "trace": return collectWorkload(check, context);
      case "git-utf8": return collectFile(check, context);
      case "git-delete": return collectDeletion(check, context);
      default: return null;
    }
  },
  evaluate: compare,
});

const fingerprints = (evaluate, collect) =>
  ({ evaluator: digest(String(evaluate)), collector: digest(String(collect)) });
export const managedEvaluator = () => fingerprints(managedAdapters.evaluate, managedAdapters.collect);

function valid({ source, checks, scope }) {
  if (!source?.trim() || !checks.length || !scope.length || !scope.every(s => path.safeParse(s).success)) return false;
  const covered = Array.from({ length: source.length }, () => false);
  for (const c of checks) {
    const [start, end] = c.span;
    if (![start, end, c.omit].every(Number.isSafeInteger) || start < 0 || end > source.length || end <= start ||
        !Array.isArray(c.expected) || c.omit < 1 || c.omit >= c.expected.length ||
        ![c.population, c.weak, c.destination, c.window, c.path].every(v => typeof v === "string" && v.trim())) return false;
    covered.fill(true, start, end);
  }
  return covered.every((yes, i) => yes || !source[i].trim());
}

function wrongValue(value) {
  if (typeof value === "string" && value.length) {
    const chars = [...value];
    const ch = chars.pop();
    const options = ["", "xy", "äü", "水雪", "🌐🌏"][Buffer.byteLength(ch)];
    return chars.join("") + [...options].find(c => c !== ch);
  }
  if (typeof value === "boolean") return !value;
  if (typeof value === "number") return value === 0 ? 1 : 0;
  if (value && typeof value === "object" && Object.keys(value).length) {
    const key = Object.keys(value).at(-1);
    value[key] = wrongValue(value[key]);
    return value;
  }
  throw new Error("A same-size negative control is required.");
}

function substitute(check) {
  if (check.substitution) return check.substitution;
  const copy = structuredClone(check.expected);
  copy[copy.length - 1] = wrongValue(copy.at(-1));
  return copy;
}

// Both controls must actually satisfy the tempting weaker criterion. The
// extra substitution catches an evaluator checking only result cardinality.
function weak(check, actual, wire) {
  if (!Array.isArray(actual)) return false;
  if (check.method === "http-status") return actual[0] === check.destination && !!wire?.httpVersion &&
    Number.isSafeInteger(wire.status) && wire.method + " " + wire.path === check.destination;
  return equal(actual.slice(0, check.omit), check.expected.slice(0, check.omit));
}

// The evaluator sees only the independent facts and destination readback.
// A wrong control, even one getting the intended verdict, is unsupported.
function trial(collect, evaluate, check, context, seq, role) {
  const { expected, id } = check;
  let actual = null, result = unknown, supported = false, wire;
  try {
    const stimulus = role === "bad" ? expected.slice(0, check.omit) :
      role === "substitution" ? substitute(check) : role === "good" ? expected : undefined;
    const readback = collect(structuredClone(check), { ...context, stimulus: structuredClone(stimulus) });
    if (["http-status", "archive", "trace"].includes(check.method)) ({ actual, wire } = readback);
    else actual = readback ?? null;
    supported = Array.isArray(actual) && (!role || (equal(actual, stimulus) && weak(check, actual, wire)));
    if (supported) result = evaluate(structuredClone({ expected, actual }));
  } catch (error) {
    result = { value: error.code === "ETIMEDOUT" ? "TIMEOUT" : "ERROR", reason: null };
    supported = false;
  }
  return { check: id, role, expected, actual, ...(wire && { wire }), weakPassed: weak(check, actual, wire), observation: {
    by: "runner", basis: supported ? "external" : "incomplete", trial: randomUUID(), seq,
    value: result?.value, reason: result?.reason,
  } };
}

function transaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

export function runner(project, workers) {
  const db = new DatabaseSync(join(project.state, "acceptance.sqlite"));
  db.exec(`
    CREATE TABLE IF NOT EXISTS plans(pin TEXT PRIMARY KEY, manifest TEXT, source TEXT, inventory TEXT, controls TEXT);
    CREATE TABLE IF NOT EXISTS trials(pin TEXT, attempt TEXT, evidence TEXT);
    CREATE INDEX IF NOT EXISTS lookup ON trials(pin, attempt);
    CREATE TABLE IF NOT EXISTS attempts(pin TEXT, worker TEXT, binding TEXT, seal TEXT);
    CREATE TABLE IF NOT EXISTS acceptances(attempt TEXT PRIMARY KEY, receipt TEXT);
    CREATE TABLE IF NOT EXISTS publication_bindings(attempt TEXT PRIMARY KEY, review TEXT NOT NULL,
      signature TEXT NOT NULL, previous TEXT, target TEXT NOT NULL);
  `);
  // The managed launcher supplies a private immutable source, never a
  // user-selectable evaluator. Non-CLI embedded runners own their adapters.
  const args = project.sourceArgs?.slice();
  const configured = () => {
    if (!args) return structuredClone(project.request?.() ?? null);
    const source = original(args[1], project.cwd);
    if (digest(source) !== args[2]) return null;
    const base = revision(project.cwd);
    const request = fileRequest(source);
    const absent = request.checks.filter(c => c.method === "git-delete" &&
      readTree(project.cwd, base, c.path) === null).map(c => c.path);
    if (absent.length) request.absentDeletes = absent;
    return bindWorkload(project.cwd, { ...request, base });
  };
  const resolve = () => {
    try { return configured(); } catch { return null; }
  };
  const initial = resolve();
  const adapters = args ? managedAdapters : project;
  let current;
  try {
    // Restore proposed inputs only. Resolve the original facts again and
    // recalibrate every check. A saved observation cannot admit any work.
    let manifest = initial;
    if (initial && args) {
      const last = db.prepare("SELECT manifest FROM plans WHERE source=? ORDER BY rowid DESC LIMIT 1")
        .get(digest(initial.source));
      const prior = last && JSON.parse(last.manifest);
      if (prior?.proposal) {
        try {
          const checks = proposal.shape.checks.parse(prior.proposal);
          manifest = resolveProposal(project.cwd, initial, checks);
        } catch { /* An unsupported proposal must be repaired before use. */ }
      }
    }
    current = generation(project, workers, db, manifest, adapters, () => equal(resolve(), initial));
  }
  catch (error) { db.close(); throw error; }
  function propose(raw) {
    const { pin, checks } = proposal.parse(raw);
    if (!args || !initial || pin !== current.pin || current.locked() || !equal(resolve(), initial)) stale();
    const updated = resolveProposal(project.cwd, initial, checks);
    if (updated.base !== initial.base) stale();
    current = generation(project, workers, db, updated, adapters, () => equal(resolve(), initial));
    return current.outcome();
  }
  return {
    get pin() { return current.pin; }, get sourceId() { return current.sourceId; },
    measurementPlan: () => current.measurementPlan(),
    propose, outcome: () => current.outcome(), ready: w => current.ready(w),
    admitted: w => current.admitted(w),
    measure: (w, review) => current.measure(w, review), evidence: w => current.evidence(w),
    rank: () => current.rank(), nominate: raw => current.nominate(raw),
    accepted: attempt => !!db.prepare("SELECT 1 FROM acceptances WHERE attempt=?").get(attempt),
    accept: (raw, guard) => current.accept(raw, guard), close: () => db.close(),
  };
}

function generation(project, workers, db, manifest, adapters, unchanged) {
  const pin = randomUUID();
  const { source, checks = [], scope } = manifest ?? {};
  const { collect, evaluate = compare } = adapters;
  let dispatched = false;
  // The database retains the measurements. This private index is the set
  // of trials this process actually ran. A copied row and a recomputed
  // digest in SQLite cannot mint a runner observation.
  const issued = new Map();
  // A saved worker row is not evidence of admission under this plan.
  // Bind the exact assignment which passed preflight in this generation.
  const admitted = new WeakMap();
  const assignment = w => json([w.id, w.pin, w.sourceId, w.base, w.readScopes, w.writeScopes, w.contractRefs]);
  const identity = digest(source ?? null);
  function mismatch(w, requireAdmission = true) {
    if (!w || workers.get(w.id) !== w) return "Unknown assignment.";
    if (!manifest || w.pin !== pin) return "Different plan.";
    if (w.sourceId !== identity) return "Different source.";
    if (manifest.base && w.base !== manifest.base) return "Different base.";
    if (!Array.isArray(scope) || !Array.isArray(w.writeScopes) ||
        !w.writeScopes.every(s => inScope(s, scope))) return "Different scope.";
    if (requireAdmission && admitted.get(w) !== assignment(w)) return "No current admission for this assignment.";
  }
  const bound = w => !mismatch(w);
  const inventory = json(checks.map(c => [c.id, c.span, c.path, c.destination, c.window, c.population, c.expected]));
  const previous = db.prepare("SELECT inventory FROM plans WHERE source=? AND inventory IS NOT NULL LIMIT 1").get(identity);
  // After a deletion reaches HEAD, repeat the known plan's controls for
  // publication. An absent target can never admit another implementation.
  const absent = !!manifest?.absentDeletes?.length;
  const calibrate = !!manifest && valid(manifest) && (previous ? previous.inventory === inventory : !absent);
  const complete = calibrate && !absent;
  const provenance = json({ workspace: project.workspaceId, team: project.teamRunId, checkout: project.cwd,
    ...fingerprints(evaluate, collect),
    cut: calibrate ? 3 * checks.length + 1 : 1 });
  db.exec("CREATE TABLE IF NOT EXISTS generations(pin TEXT PRIMARY KEY, provenance TEXT)");
  const insert = db.prepare("INSERT INTO trials VALUES (?,?,?)");
  const rows = attempt => db.prepare("SELECT evidence FROM trials WHERE pin=? AND attempt IS ? ORDER BY rowid")
    .all(pin, attempt).map(r => JSON.parse(r.evidence));
  let seq = 0;
  // The one-owner supervisor lock makes an in-memory counter sufficient
  // within a pin. Restart always seals a fresh generation.
  const seal = transaction(db, () => {
    db.prepare("INSERT INTO generations VALUES (?,?)").run(pin, provenance);
    const controls = [];
    if (calibrate) for (const check of checks) {
      for (const role of adapters.reverse ? ["bad", "good", "substitution"] : ["good", "bad", "substitution"]) {
        const evidence = trial(collect, evaluate, check, {}, ++seq, role);
        insert.run(pin, null, json(evidence));
        controls.push(evidence);
      }
    }
    const seal = digest(controls);
    db.prepare("INSERT INTO plans VALUES (?,?,?,?,?)").run(pin, json(manifest), identity, calibrate ? inventory : null, seal);
    return seal;
  });
  const plan = { pin, cut: ++seq, requirements: checks.map(c => ({
    id: c.id, sourceRef: digest([identity, c.span]), checks: [{ id: c.id, negativeCode: c.negativeCode ?? "missing" }],
  })) };
  function current() {
    const saved = db.prepare("SELECT * FROM plans ORDER BY rowid DESC LIMIT 1").get();
    return complete && saved?.pin === pin && saved.source === identity && saved.inventory === inventory &&
      db.prepare("SELECT provenance FROM generations WHERE pin=?").get(pin)?.provenance === provenance &&
      saved.manifest === json(manifest) && saved.controls === seal &&
      adapters.collect === collect && (adapters.evaluate ?? compare) === evaluate && unchanged();
  }

  function snapshot(packet) {
    const candidates = [], controls = [], results = [];
    const evidence = rows(null);
    if (packet) packet.controls = evidence;
    if (current() && digest(evidence) === seal) {
      for (const { id } of checks) {
        const pair = evidence.filter(r => r.check === id);
        const sameSize = pair.find(r => r.role === "substitution");
        if (!sameSize?.weakPassed || sameSize.actual.length !== sameSize.expected.length ||
            sameSize.observation.basis !== "external" || sameSize.observation.value !== "FAIL" ||
            sameSize.observation.reason !== "mismatch") continue;
        controls.push({ pin, check: id, good: pair.find(r => r.role === "good").observation,
          bad: pair.find(r => r.role === "bad").observation });
      }
    }
    for (const [id, { candidate, proofs }] of issued) {
      candidates.push(candidate);
      const w = workers.get(id);
      if (!bound(w) || w.reviewed !== candidate.revision || w.attempt !== candidate.attempt) continue;
      const row = db.prepare("SELECT binding,seal FROM attempts WHERE pin=? AND worker=? ORDER BY rowid DESC LIMIT 1").get(pin, id);
      if (row?.binding !== json(candidate) || row.seal !== digest(proofs)) continue;
      const records = rows(candidate.attempt);
      if (packet?.id === id) packet.records = records;
      for (const r of records) {
        const observation = proofs.includes(digest(r)) ? r.observation :
          { ...unknown, basis: "incomplete", by: "runner", trial: "unverified", seq: candidate.start + 1 };
        results.push({ pin, candidate, check: r.check, observation });
      }
    }
    return { plan, controls, candidates, results, advice: {}, nomination: null, grant: null };
  }

  function outcome() {
    const result = decide(snapshot());
    const gaps = checks.filter(c => !c.expected).map(c => ({ id: c.id, span: c.span }));
    const ready = result.preflight === "READY";
    return { pin, ...result, gaps,
      writeScopes: ready ? [...scope] : [],
      targets: ready ? checks.map(({ id, path, destination }) => ({ id, path, destination })) : [] };
  }
  function ready(w) {
    const allowed = !mismatch(w, false) && outcome().preflight === "READY";
    if (allowed) {
      dispatched = true;
      admitted.set(w, assignment(w));
    } else admitted.delete(w);
    return allowed;
  }
  function measure(w, review) {
    if (!bound(w) || !w.writeScopes.length || w.reviewed !== review.head || outcome().preflight !== "READY") return;
    const candidate = { id: w.id, revision: review.head, attempt: randomUUID(), start: ++seq };
    const read = file => readTree(review.repository ?? (review.bundle ? dirname(review.bundle) : project.cwd), review.head, file);
    const proofs = transaction(db, () => {
      const records = [];
      for (const check of checks) {
        const evidence = trial(collect, evaluate, check, { revision: review.head, read }, ++seq, null);
        insert.run(pin, candidate.attempt, json(evidence));
        records.push(evidence);
      }
      const proofs = records.map(digest);
      db.prepare("INSERT INTO attempts VALUES (?,?,?,?)").run(pin, w.id, json(candidate), digest(proofs));
      return proofs;
    });
    issued.set(w.id, { candidate, proofs });
    w.attempt = candidate.attempt;
  }

  function evidence(w) {
    const packet = { id: w?.id };
    if (!w?.attempt || !decide(snapshot(packet)).eligible.some(c => c.id === w.id && c.attempt === w.attempt &&
        c.revision === w.reviewed)) return null;
    return structuredClone(checks.map(c => {
      const { actual, observation, wire } = packet.records.find(r => r.check === c.id);
      return { pin, attempt: w.attempt, revision: w.reviewed, check: c.id, source, span: c.span,
        destination: c.destination, window: c.window, population: c.population, weak: c.weak,
        expected: c.expected, actual, ...(wire && { wire }), observation,
        controls: packet.controls.filter(row => row.check === c.id).map(({ role, actual, wire, weakPassed, observation }) =>
          ({ role, actual, ...(wire && { wire }), weakPassed, observation })) };
    }));
  }

  let ballot, offer;
  async function rank() {
    offer = ballot = undefined;
    const input = snapshot();
    const result = decide(input);
    if (!result.eligible.length) return { ...result, pin, message: "No candidate has established the requested outcome." };
    const choices = result.eligible.map(candidate => ({ pin, candidate }));
    // The ordinary stdio orchestrator ranks over two tool calls. An
    // embedded host can instead call a dedicated model with this same list.
    ballot = digest(input);
    if (!project.rank) return { choices };
    return nominate(await project.rank(structuredClone(choices)));
  }
  function nominate(raw) {
    const input = snapshot();
    if (!ballot || ballot !== digest(input)) stale();
    ballot = undefined;
    const reply = selection.safeParse(raw);
    const nomination = reply.success ? reply.data : null;
    const ranked = decide({ ...input, nomination });
    if (ranked.selected) offer = { fingerprint: digest(input), selected: structuredClone(ranked.selected) };
    return { ...ranked, pin };
  }

  // Grant lives for this invocation only. Re-read every evidence binding
  // under the write lock, consume the attempt and read the saved bytes back.
  function accept(raw, guard) {
    const selected = selection.parse(raw);
    const { attempt } = selected.candidate;
    const receipt = transaction(db, () => {
      const reason = mismatch(workers.get(selected.candidate.id));
      if (reason) stale(reason);
      const input = snapshot();
      if (!offer || !equal(selected, offer.selected) || digest(input) !== offer.fingerprint) stale();
      const approval = guard();
      if (!approval || project.authorize?.(structuredClone(selected)) !== true) stale();
      const result = decide({ ...input, nomination: selected, grant: selected });
      if (!result.mayRecordAcceptance) stale();
      const evidence = input.results.filter(r => r.candidate.attempt === attempt)
        .map(r => ({ check: r.check, trial: r.observation.trial }));
      const saved = { selected, evidence, actor: project.agentId, at: Date.now() };
      if (project.managed) {
        if (!approval.attempt || !approval.pin || !approval.reviewId ||
            approval.manifestId !== digest(manifest) || approval.worker !== selected.candidate.id ||
            approval.revision !== selected.candidate.revision) stale();
        availableDestination(db, approval);
        saved.approval = approval;
      }
      // A restart can create many new measurements for a single signed
      // assignment. Consume its original attempt at most once.
      db.prepare("INSERT INTO acceptances VALUES (?,?)").run(saved.approval?.attempt ?? attempt, json(saved));
      return saved;
    });
    offer = undefined;
    const stored = JSON.parse(db.prepare("SELECT receipt FROM acceptances WHERE attempt=?")
      .get(receipt.approval?.attempt ?? attempt).receipt);
    if (!equal(stored, receipt)) stale();
    return stored;
  }
  // This identifies inputs only. The second runner must rebuild the
  // manifest from the source and base, then run the controls and candidate.
  function measurementPlan() {
    if (!current() || outcome().preflight !== "READY") stale();
    return { manifestId: digest(manifest), ...(manifest.proposal && { checks: structuredClone(manifest.proposal) }) };
  }
  return { pin, sourceId: manifest ? identity : null, ready, admitted: bound, outcome, measure, evidence, measurementPlan,
    locked: () => dispatched || issued.size > 0, rank, nominate, accept };
}
