// An exact file is measured here. Ordinary work additionally requires a
// policy-approved application run by the verifier on its own reconstruction.
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { digest, fileRequest, original, readTree, revision } from "../acceptance/files.mjs";
import { applicationBinding } from "./authority.mjs";
import { applicationEnvironment } from "./dependencies.mjs";
import { observationReason } from "./observation-errors.mjs";
import { authority } from "./key.mjs";

export function directFiles(project) {
  const pin = randomUUID();
  const recorded = new Map();
  const [, file, sourceId] = project.sourceArgs ?? [];
  const noVerifier = "No managed verifier available for this project. Check managed setup and the verifier pin.";
  const noRequest = "Missing or changed private request. Restart with the original --request file.";
  let pinned;
  function current() {
    let source;
    try { if (file) source = original(file, project.cwd); } catch { return { reason: noRequest }; }
    if (!source?.trim() || digest(source) !== sourceId) return { reason: noRequest };
    const request = fileRequest(source);
    if (request.checks.every(c => c.expected)) return { request };
    let deployment;
    try {
      if (project.managed && project.authorize?.()) deployment = authority(project.cwd);
    } catch { return { reason: noVerifier }; }
    if (!deployment?.managed) return { reason: noVerifier };
    try {
      const policy = applicationBinding(dirname(deployment.socket), project, source);
      request.applications = policy.applications;
      request.configuration = digest(policy);
      if (!pinned) pinned = { configuration: request.configuration, environment: applicationEnvironment(policy) };
      if (request.configuration !== pinned.configuration) return { reason: "Verifier configuration changed. Restart the supervisor." };
      request.environment = pinned.environment;
      return { request };
    } catch (error) {
      return { reason: error.code === "NO_APPROVED_APPLICATION" ? error.message : observationReason(error) ??
        "Managed verifier policy unavailable or mismatched. Check enrollment and the original request." };
    }
  }
  // Missing setup may hold implementation, but must leave read-only work
  // available. A change in authority requires a new supervisor generation.
  const initial = current().request;
  function refusal(w) {
    const { request, reason } = current();
    if (reason) return reason;
    if (!equal(initial, request)) return "Verifier configuration changed. Restart the supervisor.";
    if (w.pin !== pin || w.sourceId !== sourceId || w.base !== revision(project.cwd)) return "Assignment or base changed.";
    if (!w.writeScopes.length || (!request.applications && !w.writeScopes.every(s => request.scope.includes(s)))) {
      return "Write scope does not match the original request.";
    }
  }
  const ready = w => !refusal(w);
  function measure(w, review) {
    recorded.delete(w.id);
    if (!ready(w)) return;
    const dir = review.bundle ? dirname(review.bundle) : project.cwd;
    const { source, checks, applications } = initial;
    const observed = checks.filter(c => c.expected).map(({ path, expected }) => ({
      source, revision: review.head, destination: path, expected: expected.slice(1).join(""),
      actual: readTree(dir, review.head, path),
    }));
    if (!observed.every(row => equal(row.actual, row.expected))) return;
    if (applications) observed.push({ revision: review.head, source, requiresIndependentRun: applications,
      ...(initial.environment && { environment: initial.environment }) });
    w.attempt = randomUUID();
    recorded.set(w.id, { attempt: w.attempt, observed });
  }
  function evidence(w) {
    const entry = recorded.get(w.id);
    return entry && ready(w) && entry.attempt === w.attempt && entry.observed.every(r => r.revision === w.reviewed)
      ? structuredClone(entry.observed) : null;
  }
  return { pin, sourceId, ready, refusal, measure, evidence };
}
