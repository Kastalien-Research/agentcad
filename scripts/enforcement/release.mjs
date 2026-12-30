// Host hook, independent of the candidate and ranker. As in the project
// memory registry's verifyOutput/commitAcceptance protocol, authority is
// scoped to the exact run, output and current assignment. Only the verifier
// holds the receipt. Reloading a worker JSON file cannot confer authority.
import { execFileSync } from "node:child_process";
import { sign } from "node:crypto";
import { dirname } from "node:path";
import { readFileSync } from "node:fs";
import { digest } from "../acceptance/files.mjs";
import { adversarialReview } from "./reviewer.mjs";
import { authority } from "./key.mjs";

const unverified = () => { throw new Error("UNVERIFIED. Re-run the live assignment and obtain independent review for this exact output."); };

export function releaseHook(project, gate, journal) {
  const verified = new Map();
  journal.exec("CREATE TABLE IF NOT EXISTS output_reviews(id TEXT PRIMARY KEY, record TEXT NOT NULL)");
  const binding = w => [w.id, w.problemId, w.agentId, w.generation, w.client, w.session,
    w.pin, w.attempt, w.reviewed, w.answer, w.hookTrace, gate.evidence(w)];
  async function inspect(w, bundle) {
    verified.delete(w.id);
    const observations = gate.evidence(w);
    const seen = w.hookTrace;
    if (!observations || !w.guest?.sandboxed || !seen?.["session-start"] || !seen.stop ||
        !seen["pre-tool-use"] || !seen[w.client === "codex" ? "pre-model-request" : "post-tool-batch"] ||
        !w.session || !w.activity.completedRuns || !w.attempt || !project.sourceArgs || !project.authorize?.()) {
      return { approved: false, findings: ["Missing current direct-use evidence or native hook coverage."] };
    }
    const tree = execFileSync("git", ["--no-replace-objects", "rev-parse", "--verify", w.reviewed + "^{tree}"],
      { cwd: bundle.bundle ? dirname(bundle.bundle) : project.cwd, encoding: "utf8" }).trim();
    const evidence = { session: w.session, client: w.client, guest: w.guest, hooks: seen, observations, tree };
    const exact = digest(binding(w));
    const artifact = ["Revision " + w.reviewed, "Files " + JSON.stringify(bundle.files),
      "Changes", bundle.patch ? readFileSync(bundle.patch, "utf8") : "", "Answer", w.answer ?? ""].join("\n");
    const report = await adversarialReview({ implementer: w.client, revision: w.reviewed,
      task: observations[0].source, artifact, evidence });
    const record = { report, evidence, binding: exact, worker: w.id };
    journal.prepare("INSERT INTO output_reviews VALUES (?,?)").run(report.runId, JSON.stringify(record));
    if (report.approved && exact === digest(binding(w))) {
      verified.set(w.id, { report, tree, binding: exact, digest: digest(record) });
    }
    return { approved: report.approved, reviewer: report.provider, runId: report.runId,
      model: report.model, findings: report.findings };
  }
  function requireCurrent(w) {
    const r = verified.get(w.id);
    if (!r || r.binding !== digest(binding(w)) || !gate.evidence(w) || !project.authorize?.() ||
        r.report.provider === w.client || !r.report.approved || r.report.revision !== w.reviewed) unverified();
    const saved = journal.prepare("SELECT record FROM output_reviews WHERE id=?").get(r.report.runId);
    if (!saved || digest(JSON.parse(saved.record)) !== r.digest) unverified();
    return r;
  }
  function seal(w) {
    const { report, tree, digest: reviewDigest } = requireCurrent(w);
    const update = { problemId: w.problemId, status: "resolved", intentGeneration: w.generation,
      resolution: "Independently verified revision " + w.reviewed,
      output: { revision: w.reviewed, tree, pin: w.pin, worker: w.id, attempt: w.attempt, answer: w.answer ?? "", reviewId: report.runId } };
    const reviewedAt = Date.now();
    const signed = JSON.stringify({ version: "uc.review/1", workspaceId: w.workspaceId,
      agentId: w.agentId, supervisor: project.agentId, teamRunId: w.teamRunId, implementer: w.client, reviewer: report.provider,
      evidenceDigest: report.evidenceSha256, reviewDigest, directUse: true, approved: true,
      reviewedAt, expires: reviewedAt + 60_000, update });
    const signature = sign(null, Buffer.from(signed), authority(project.cwd).key).toString("hex");
    return { ...update, completion: { signed, signature } };
  }
  return { inspect, seal, requireCurrent, invalidate: id => verified.delete(id) };
}
