// Pre-implementation review has a dedicated signed record. The public
// request names only a saved pin. The verifier reconstructs the plan from
// its own source and mirror. Neither a caller nor a model supplies a pass.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual as equal } from "node:util";
import { calibratedControls, coverageReview } from "../../plugins/unicomplex-impact/accepted.mjs";
import { verified } from "../../plugins/unicomplex-impact/verifier.mjs";
import { digest, readTree } from "../acceptance/files.mjs";
import { proposal, requestAt, resolveProposal } from "../acceptance/proposals.mjs";
import { livePolicy, settingsId } from "./settings.mjs";
import { approvedInvocation } from "./application.mjs";
import { applicationEnvironment } from "./dependencies.mjs";
import { observationReason } from "./observation-errors.mjs";

const mismatch = () => { throw new Error("Plan, authorization or evidence changed before review."); };
const subjectFor = policy => ({ workspaceId: policy.workspaceId, teamRunId: policy.teamRunId,
  supervisor: policy.supervisor, signerUid: policy.clientUid, verifierUid: policy.verifierUid,
  settingsId: settingsId(policy) });

function authorized(policy, manifest) {
  if (policy.managedSource !== manifest.source || !policy.applications.length) return false;
  if (policy.managedChecks && !equal(policy.managedChecks, manifest.proposal)) return false;
  return manifest.checks.every(c => c.method !== "program" ||
    policy.applications.some(args => approvedInvocation(args, c.argv)));
}

// Bind only derived package facts. Neither the proposal nor the client can
// provide a digest, build command, directory or environment override.
function bindEnvironment(policy, manifest) {
  const environment = applicationEnvironment(policy);
  if (environment) for (const check of manifest.checks) {
    if (check.method === "program") check.environment = environment;
  }
}

export function observationSetup(project, manifest, replay, prepare = false) {
  let deployment;
  try { deployment = replay?.authority ?? livePolicy(project); }
  catch { return { reason: "No valid managed verifier for this request. Check managed setup, enrollment and the private request." }; }
  const { policy, pub } = deployment;
  const applications = policy.applications;
  if (!applications.length) return { reason: "No approved application for this project. Configure applications in the private verifier policy." };
  if (manifest.proposal && !authorized(policy, manifest)) {
    return { applications, reason: "Use an approved entry point followed by bounded arguments. Preserve operator-pinned commands and checks." };
  }
  if (prepare) {
    try { bindEnvironment(policy, manifest); }
    catch (error) { return { applications, reason: observationReason(error) ?? "Could not prepare the approved application." }; }
  }
  return { policy, pub, applications, settings: settingsId(policy) };
}

function openPlans(authority, readOnly) {
  return new DatabaseSync(join(authority.workerState(), "acceptance.sqlite"), { readOnly });
}

// A verifier replay has its own pin and fresh controls. Verify the plan
// judgment against the originating pin without copying a single trial.
export function planJudgment(db, pin, manifest, setup, replay) {
  const subject = subjectFor(setup.policy);
  if (replay) {
    db = openPlans(replay.authority, true);
    pin = replay.pin;
    if (replay.prior) subject.settingsId = replay.prior.settingsId;
  }
  try {
    const saved = db.prepare("SELECT * FROM plans WHERE pin=?").get(pin);
    if (!saved || saved.manifest !== JSON.stringify(manifest)) mismatch();
    const record = coverageReview(db, setup.pub, saved, subject);
    if (replay && !record?.approved) mismatch();
    return record;
  } finally { if (replay) db.close(); }
}

function inputs(db, policy, pin) {
  const plan = db.prepare("SELECT * FROM plans ORDER BY rowid DESC LIMIT 1").get();
  if (!plan?.inventory || plan.pin !== pin || plan.source !== digest(policy.managedSource) ||
      db.prepare("SELECT 1 FROM attempts WHERE pin=?").get(pin)) mismatch();
  const saved = JSON.parse(plan.manifest);
  const checks = proposal.shape.checks.parse(saved.proposal);
  const original = requestAt(policy.repository, policy.managedSource, saved.base);
  const manifest = resolveProposal(policy.repository, original, checks);
  if (!manifest.checks.some(c => c.method === "program") || !authorized(policy, manifest)) mismatch();
  bindEnvironment(policy, manifest);
  if (JSON.stringify(manifest) !== plan.manifest) mismatch();
  const provenance = JSON.parse(db.prepare("SELECT provenance FROM generations WHERE pin=?").get(pin).provenance);
  const controls = db.prepare("SELECT evidence FROM trials WHERE pin=? AND attempt IS NULL ORDER BY rowid")
    .all(pin).map(r => JSON.parse(r.evidence));
  if (provenance.workspace !== policy.workspaceId || provenance.team !== policy.teamRunId ||
      provenance.settings !== settingsId(policy) || plan.controls !== digest(controls) ||
      !calibratedControls(manifest.checks, controls, manifest.base) ||
      controls.some(row => row.observation.seq >= provenance.cut)) mismatch();
  const subject = { ...subjectFor(policy), pin, controlsId: plan.controls, base: manifest.base,
    sourceId: plan.source, manifestId: digest(manifest) };
  return { plan, manifest, controls, subject };
}

// No selection, worker answer or candidate is included. The reviewer can
// veto a plan for missing coverage, but cannot establish the measured facts.
export async function reviewPlan(authority, pin, checkBase) {
  const { policy, pub } = authority;
  const db = openPlans(authority, false);
  try {
    const row = db.prepare("SELECT pin,manifest FROM plans ORDER BY rowid DESC LIMIT 1").get();
    if (row?.pin !== pin || !policy.managedSource) mismatch();
    const { base } = JSON.parse(row.manifest);
    await checkBase(base);
    const { plan, manifest, controls, subject } = inputs(db, policy, pin);
    if (coverageReview(db, pub, plan, subjectFor(policy))) {
      return JSON.parse(db.prepare("SELECT envelope FROM plan_reviews WHERE pin=?").get(pin).envelope);
    }
    const entries = [...new Set(manifest.checks.filter(c => c.method === "program").map(c => c.path))];
    const artifact = JSON.stringify({ scope: manifest.scope, checks: manifest.checks });
    const evidence = { base, controls, originalPrograms: entries.map(path =>
      ({ path, text: readTree(policy.repository, base, path) })) };
    const packet = { revision: subject.manifestId, task: policy.managedSource, artifact, evidence };
    const envelope = await authority.request({ method: "coverage", subject, packet });
    authority.check();
    await checkBase(base);
    const record = verified(pub, envelope);
    if (record.version !== "uc.coverage/1" || !Object.keys(subject).every(k => record[k] === subject[k])) mismatch();
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!equal(inputs(db, policy, pin).subject, subject)) mismatch();
      db.prepare("INSERT INTO plan_reviews VALUES(?,?)").run(pin, JSON.stringify(envelope));
      if (!equal(coverageReview(db, pub, plan, subjectFor(policy)), record)) mismatch();
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    if (!equal(coverageReview(db, pub, plan, subjectFor(policy)), record)) mismatch();
    return envelope;
  } finally { db.close(); }
}
