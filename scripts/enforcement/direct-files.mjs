// An exact file is measured here. Ordinary work additionally requires a
// policy-approved application run by the verifier on its own reconstruction.
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { digest, fileRequest, original, readTree, revision } from "../acceptance/files.mjs";
import { applicationPolicy } from "./authority.mjs";
import { authority } from "./key.mjs";

export function directFiles(project) {
  const pin = randomUUID();
  const recorded = new Map();
  const [, file, sourceId] = project.sourceArgs ?? [];
  const current = () => {
    if (!file) return;
    const source = original(file, project.cwd);
    if (digest(source) !== sourceId) return;
    const request = fileRequest(source);
    if (!request.checks.length) return;
    if (request.checks.every(c => c.expected)) return request;
    if (!project.managed || !project.authorize?.()) return;
    const pin = authority(project.cwd);
    if (!pin.managed) return;
    const applications = applicationPolicy(dirname(pin.socket), project, source);
    if (applications.length) return { ...request, applications };
  };
  const initial = current();
  const ready = w => {
    const request = current();
    return !!request && equal(initial, request) && w.pin === pin && w.sourceId === sourceId &&
      w.base === revision(project.cwd) && w.writeScopes.length > 0 &&
      (!!request.applications || w.writeScopes.every(s => request.scope.includes(s)));
  };
  function measure(w, review) {
    recorded.delete(w.id);
    if (!ready(w)) return;
    const dir = review.bundle ? dirname(review.bundle) : project.cwd;
    const { source, checks, applications } = current();
    const observed = checks.filter(c => c.expected).map(({ path, expected }) => ({
      source, revision: review.head, destination: path, expected: expected.slice(1).join(""),
      actual: readTree(dir, review.head, path),
    }));
    if (!observed.every(row => equal(row.actual, row.expected))) return;
    if (applications) observed.push({ revision: review.head, source, requiresIndependentRun: applications });
    w.attempt = randomUUID();
    recorded.set(w.id, { attempt: w.attempt, observed });
  }
  function evidence(w) {
    const entry = recorded.get(w.id);
    return entry && ready(w) && entry.attempt === w.attempt && entry.observed.every(r => r.revision === w.reviewed)
      ? structuredClone(entry.observed) : null;
  }
  return { pin, sourceId, ready, measure, evidence };
}
