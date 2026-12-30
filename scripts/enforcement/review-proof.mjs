// An old review can authenticate a retained revision. It cannot supply
// a measurement, a nomination or permission to write the new acceptance.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual as equal } from "node:util";
import { acceptanceFor } from "../../plugins/unicomplex-impact/accepted.mjs";
import { verified, verifiedRenewal } from "../../plugins/unicomplex-impact/verifier.mjs";
import { digest, original } from "../acceptance/files.mjs";
import { managedEvaluator } from "../acceptance/runner.mjs";
import { managedPolicy } from "./authority.mjs";
import { authority } from "./key.mjs";
import { retainedRevision } from "./snapshot.mjs";

const sources = ["../acceptance/runner.mjs", "../acceptance/policy.mjs", "../acceptance/files.mjs",
  "../acceptance/proposals.mjs", "../acceptance/workload.mjs", "../acceptance/observe-workload.mjs",
  "./observer.mjs", "./snapshot.mjs", "./reviewer.mjs", "./decide.mjs", "./seals.mjs", "./review-proof.mjs",
  "../../plugins/unicomplex-impact/verifier.mjs"];
const evaluator = digest([process.version, process.platform, process.arch,
  ...sources.map(file => readFileSync(new URL(file, import.meta.url), "utf8"))]);

export function settingsId(policy) {
  return digest([evaluator, policy.applications, policy.managedChecks, policy.families, policy.clientUid,
    policy.guestUid, policy.repository, policy.base]);
}

export function checkSettings(policy, inspection) {
  if (inspection.sourceId !== digest(policy.managedSource)) throw new Error("Original request changed.");
  if (inspection.settingsId !== settingsId(policy)) throw new Error("Verifier settings or evaluator changed. " +
    "Use review_worker with the finished worker ID for a fresh opposite-family review of the retained commit.");
}

export function livePolicy(project) {
  const pin = authority(project.cwd);
  if (!pin.managed || !project.managed || !project.authorize()) throw new Error("Managed authorization required.");
  const policy = managedPolicy(dirname(pin.socket), project);
  if (policy.clientUid !== pin.clientUid || policy.guestUid !== pin.guestUid) throw new Error("Deployment accounts changed.");
  policy.verifierUid = pin.verifierUid;
  if (policy.managedRequest) policy.managedSource = original(policy.managedRequest, project.cwd);
  if (!project.sourceArgs || digest(original(project.sourceArgs[1], project.cwd)) !== project.sourceArgs[2] ||
      project.sourceArgs[2] !== digest(policy.managedSource)) throw new Error("Original request changed.");
  return { policy, pub: pin.pub };
}

// Check both signed envelopes against the Hub and the verifier's own journal.
// The worker JSON and supervisor's copy of a report carry no authority.
export function reviewedResult(project, problem) {
  const { policy, pub } = livePolicy(project);
  return currentReview(retainedProof(policy, pub, problem));
}

export function currentReview(proof) {
  checkSettings(proof.policy, proof.review);
  const active = managedEvaluator();
  if (proof.renewal && (proof.review.evaluator !== active.evaluator || proof.review.collector !== active.collector)) {
    throw new Error("Use review_worker to review with the current evaluator and collector.");
  }
  if (!proof.review.report.approved) throw new Error("The fresh review refused this revision. Repair in a new assignment.");
  return proof;
}

// The supervisor and verifier both authenticate the archived job. A
// prior inspection authenticates only the immutable inputs to a renewal.
// currentReview is required for acceptance and publication.
export function retainedProof(policy, pub, problem) {
  const claim = verified(pub, problem.completion);
  if (claim.version !== "uc.review/2" || !claim.reviewId) {
    throw new Error("A current signed Hub completion and its inspection are required.");
  }
  const out = problem.output;
  const db = new DatabaseSync(join(policy.state, "reviews.sqlite"), { readOnly: true });
  try {
    const row = db.prepare("SELECT i.body, i.seal, i.packet, c.envelope FROM inspections i " +
      "JOIN completions c ON c.id=i.id WHERE i.id=?").get(claim.reviewId);
    if (!row || !equal(JSON.parse(row.envelope), problem.completion)) throw new Error("Missing retained approval.");
    const envelope = { signed: row.body, signature: row.seal };
    const r = verified(pub, envelope);
    const { packet, reports } = JSON.parse(row.packet);
    if (r.version !== "uc.inspection/2" || r.kind !== "managed" ||
        !claim.approved || !claim.directUse || !r.report.approved || r.report.provider === r.host ||
        r.report.provider !== claim.reviewer || r.host !== claim.implementer ||
        claim.workspaceId !== policy.workspaceId || claim.teamRunId !== policy.teamRunId ||
        r.workspaceId !== policy.workspaceId || r.teamRunId !== policy.teamRunId ||
        r.supervisor !== policy.supervisor || claim.supervisor !== policy.supervisor ||
        claim.signerUid !== policy.clientUid || claim.verifierUid !== policy.verifierUid ||
        r.agentId !== problem.assignedTo || claim.agentId !== problem.assignedTo ||
        claim.update.problemId !== problem.id || r.problemId !== problem.id ||
        claim.update.intentGeneration !== r.generation || problem.status !== "resolved" ||
        claim.update.status !== "resolved" || !equal(claim.update.output, out) ||
        claim.reviewId !== r.id || out.reviewId !== r.id || out.attempt !== r.attempt ||
        out.worker !== r.worker || out.pin !== r.pin || out.tree !== r.tree ||
        out.revision !== r.report.revision || out.answer !== r.answer ||
        digest(reports) !== r.reviewDigest || r.reviewDigest !== claim.reviewDigest ||
        digest(packet.evidence) !== claim.evidenceDigest || packet.evidence.manifestId !== r.manifestId ||
        packet.evidence.tree !== out.tree || packet.evidence.base !== r.base ||
        packet.evidence.revision !== out.revision || !retainedRevision(policy, r, out.revision)) {
      throw new Error("Signed result differs from the retained Git revision or Hub assignment.");
    }
    if (r.sourceId !== digest(policy.managedSource)) throw new Error("Original request changed.");
    const proof = { inspection: r, envelope, policy, pub, claim, review: r,
      observations: packet.evidence.observations, approvals: new Map() };
    const sessions = new Set([r.report.session]);
    const rows = db.prepare("SELECT id,body,seal,packet FROM inspections " +
      "WHERE json_extract(body,'$.prior')=? ORDER BY rowid").iterate(r.id);
    for (const latest of rows) {
      const renewal = { signed: latest.body, signature: latest.seal };
      const fresh = verifiedRenewal(pub, renewal);
      const result = JSON.parse(latest.packet);
      const same = ["workspaceId", "teamRunId", "agentId", "problemId", "generation", "session", "host",
        "tree", "base", "assignment", "worker", "answer", "attempt", "pin", "supervisor", "manifestId", "scopeId", "sourceId"];
      if (fresh.kind !== "renewal" || fresh.version !== "uc.inspection/2" || fresh.prior !== r.id ||
          fresh.id === r.id || fresh.id !== fresh.report.runId || sessions.has(fresh.report.session) ||
          fresh.report.provider === r.host || fresh.report.revision !== out.revision ||
          same.some(k => fresh[k] !== r[k]) || fresh.reviewDigest !== digest(result.reports) ||
          fresh.report.evidenceSha256 !== digest(result.packet.evidence) ||
          result.packet.evidence.tree !== r.tree || result.packet.evidence.base !== r.base ||
          result.packet.evidence.revision !== out.revision || result.packet.evidence.manifestId !== r.manifestId) {
        throw new Error("Retained review differs from the original assignment.");
      }
      if (fresh.id !== latest.id) throw new Error("Changed review identity.");
      sessions.add(fresh.report.session);
      if (fresh.report.approved) proof.approvals.set(fresh.id, renewal.signature);
      Object.assign(proof, { review: fresh, renewal, observations: result.packet.evidence.observations });
    }
    return proof;
  } finally { db.close(); }
}

// A renewal after acceptance must not erase the inspection used at the
// write. Check that receipt as well as the most recent review.
export function acceptedResult(state, problem, proof) {
  const { claim, inspection, approvals } = currentReview(proof);
  const receipt = acceptanceFor(state, claim, problem.completion.signature, inspection,
    { pub: proof.pub, renewal: proof.renewal });
  const { renewalId, renewalSignature } = receipt.approval;
  if ((renewalId !== undefined || renewalSignature !== undefined) &&
      (!renewalId || !renewalSignature || approvals.get(renewalId) !== renewalSignature)) {
    throw new Error("The fresh inspection recorded at acceptance is missing or changed.");
  }
  return receipt;
}
