// An old review can authenticate a retained revision. It cannot supply
// a measurement, a nomination or permission to write the new acceptance.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual as equal } from "node:util";
import { verified } from "../../plugins/unicomplex-impact/verifier.mjs";
import { digest, original } from "../acceptance/files.mjs";
import { managedPolicy } from "./authority.mjs";
import { authority } from "./key.mjs";
import { retainedRevision } from "./snapshot.mjs";

const sources = ["../acceptance/runner.mjs", "../acceptance/policy.mjs", "../acceptance/files.mjs",
  "../acceptance/proposals.mjs", "../acceptance/workload.mjs", "../acceptance/observe-workload.mjs",
  "./observer.mjs", "./snapshot.mjs"];
const evaluator = digest([process.version, process.platform, process.arch,
  ...sources.map(file => readFileSync(new URL(file, import.meta.url), "utf8"))]);

export function settingsId(policy) {
  return digest([evaluator, policy.applications, policy.managedChecks, policy.families, policy.clientUid,
    policy.guestUid, policy.repository, policy.base]);
}

export function checkSettings(policy, inspection) {
  if (inspection.sourceId !== digest(policy.managedSource)) throw new Error("Original request changed.");
  if (inspection.settingsId !== settingsId(policy)) throw new Error("Verifier settings or evaluator changed.");
}

export function livePolicy(project) {
  const pin = authority(project.cwd);
  if (!pin.managed || !project.managed || !project.authorize()) throw new Error("Managed authorization required.");
  const policy = managedPolicy(dirname(pin.socket), project);
  if (policy.managedRequest) policy.managedSource = original(policy.managedRequest, project.cwd);
  if (!project.sourceArgs || digest(original(project.sourceArgs[1], project.cwd)) !== project.sourceArgs[2] ||
      project.sourceArgs[2] !== digest(policy.managedSource)) throw new Error("Original request changed.");
  return { policy, pub: pin.pub };
}

// Check both signed envelopes against the Hub and the verifier's own journal.
// The worker JSON and supervisor's copy of a report carry no authority.
export function reviewedResult(project, problem) {
  const { policy, pub } = livePolicy(project);
  const claim = verified(pub, problem.completion);
  const out = problem.output;
  const db = new DatabaseSync(join(policy.state, "reviews.sqlite"), { readOnly: true });
  try {
    const row = db.prepare("SELECT i.body, i.seal, i.packet, c.envelope FROM inspections i " +
      "JOIN completions c ON c.id=i.id WHERE i.id=?").get(claim.reviewId);
    if (!row || !equal(JSON.parse(row.envelope), problem.completion)) throw new Error("Missing retained approval.");
    const envelope = { signed: row.body, signature: row.seal };
    const r = verified(pub, envelope);
    const { packet, reports } = JSON.parse(row.packet);
    if (r.version !== "uc.inspection/2" || r.kind !== "managed" || claim.version !== "uc.review/2" ||
        !claim.approved || !claim.directUse || !r.report.approved || r.report.provider === r.host ||
        r.report.provider !== claim.reviewer || r.host !== claim.implementer ||
        claim.workspaceId !== project.workspaceId || claim.teamRunId !== project.teamRunId ||
        r.workspaceId !== project.workspaceId || r.teamRunId !== project.teamRunId ||
        r.supervisor !== project.agentId || claim.supervisor !== project.agentId ||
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
    checkSettings(policy, r);
    return { inspection: r, envelope, policy, claim, observations: packet.evidence.observations };
  } finally { db.close(); }
}
