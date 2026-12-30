// Host-only evidence for exact file assignments. No worker tool accepts
// observations. The same request and Git reader underpin managed ranking.
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { digest, fileRequest, original, readTree, revision } from "../acceptance/files.mjs";

export function directFiles(project) {
  const pin = randomUUID();
  const recorded = new Map();
  const [, file, sourceId] = project.sourceArgs ?? [];
  const current = () => {
    if (!file) return;
    const source = original(file, project.cwd);
    if (digest(source) !== sourceId) return;
    const request = fileRequest(source);
    if (request.checks.length && request.checks.every(c => c.expected)) return request;
  };
  const ready = w => {
    const request = current();
    return !!request && w.pin === pin && w.sourceId === sourceId && w.base === revision(project.cwd) &&
      w.writeScopes.length > 0 && w.writeScopes.every(s => request.scope.includes(s));
  };
  function measure(w, review) {
    recorded.delete(w.id);
    if (!ready(w)) return;
    const dir = review.bundle ? dirname(review.bundle) : project.cwd;
    const { source, checks } = current();
    const observed = checks.map(({ path, expected }) => ({
      source, revision: review.head, destination: path, expected: expected.slice(1).join(""),
      actual: readTree(dir, review.head, path),
    }));
    if (!observed.every(row => equal(row.actual, row.expected))) return;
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
