// Host-only settings shared by the independent verifier and supervisor.
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { digest, original } from "../acceptance/files.mjs";
import { managedPolicy } from "./authority.mjs";
import { authority } from "./key.mjs";

const sources = ["../acceptance/runner.mjs", "../acceptance/policy.mjs", "../acceptance/files.mjs",
  "../acceptance/proposals.mjs", "../acceptance/workload.mjs", "../acceptance/observe-workload.mjs",
  "../acceptance/program.mjs", "../acceptance/history.mjs", "./application.mjs", "./settings.mjs", "./coverage.mjs",
  "./dependencies.mjs", "./install.mjs", "./observation-errors.mjs", "./authority.mjs", "../workers/package-link.mjs",
  "../../plugins/unicomplex-impact/accepted.mjs", "./observer.mjs", "./snapshot.mjs", "./reviewer.mjs", "./decide.mjs", "./seals.mjs", "./review-proof.mjs",
  "../../plugins/unicomplex-impact/verifier.mjs"];
const evaluator = digest([process.version, process.platform, process.arch,
  ...sources.map(file => readFileSync(new URL(file, import.meta.url), "utf8"))]);

export function settingsId(policy) {
  return digest([evaluator, policy.applications, policy.build, policy.managedChecks, policy.families, policy.clientUid,
    policy.guestUid, policy.verifierUid, policy.repository, policy.base]);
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
