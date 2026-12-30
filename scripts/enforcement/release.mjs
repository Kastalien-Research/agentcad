// Host hook, independent of the candidate and ranker. As in the project
// memory registry's verifyOutput/commitAcceptance protocol, authority is
// scoped to the exact run, output and current assignment. Only the verifier
// holds the receipt. Reloading a worker JSON file cannot confer authority.
import { execFileSync } from "node:child_process";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { digest } from "../acceptance/files.mjs";
import { ask, candidate, commitBytes } from "../../plugins/unicomplex-impact/verifier.mjs";
import { managedService } from "./service.mjs";
import { managedPolicy } from "./authority.mjs";
import { authority } from "./key.mjs";
import { withWorkerPackages } from "./dependencies.mjs";
import { checkSettings, livePolicy, retainedProof, reviewedResult, settingsId } from "./review-proof.mjs";
import { compareApplications, exercise } from "./observer.mjs";
import { destination } from "../../plugins/unicomplex-impact/accepted.mjs";
import { checkOutgoing, outgoing } from "../../plugins/unicomplex-impact/outgoing.mjs";
import { ownerBase } from "./snapshot.mjs";
import { applyAccepted, bindAccepted, deliveryTarget, publishAccepted } from "./publication.mjs";

const unverified = () => { throw new Error("UNVERIFIED. Re-run the live assignment and obtain independent review for this exact output."); };

export function releaseHook(project, gate, journal) {
  const service = managedService(project);
  function withPackages(w, run) {
    if (!w.writeScopes.length || !project.managed || !project.sourceArgs || !project.authorize?.()) return run();
    const policy = managedPolicy(dirname(authority(project.cwd).socket), project);
    if (!policy.applications.length && !policy.build) return run();
    return withWorkerPackages(policy, project.cwd, w.base, run);
  }
  async function reviewPlan(pin) {
    await project.verify();
    const { record } = await ask(await service.ready(), { method: "coverage", pin });
    if (record.pin !== pin || record.workspaceId !== project.workspaceId || record.teamRunId !== project.teamRunId ||
        record.supervisor !== project.agentId || record.sourceId !== gate.sourceId) unverified();
    // The runner reads the signed judgment back from its own journal.
    // The transport response cannot release implementation.
  }
  const verified = new Map();
  journal.exec("CREATE TABLE IF NOT EXISTS output_reviews(id TEXT PRIMARY KEY, record TEXT NOT NULL)");
  journal.exec("CREATE TABLE IF NOT EXISTS report_history(id TEXT PRIMARY KEY, observation TEXT NOT NULL)");
  async function readHistory() {
    if (!project.managed || !project.authorize?.()) return;
    const pin = authority(project.cwd);
    if (!managedPolicy(dirname(pin.socket), project).trustedMain) return;
    const { record, envelope } = await ask(await service.ready(), { method: "publication" });
    if (record.workspaceId === project.workspaceId && record.teamRunId === project.teamRunId &&
        record.supervisor === project.agentId && record.revisions.length) return envelope;
  }
  async function publication(id) {
    // Preserve the exact command payload for a retry across restarts.
    // Missing evidence costs a warning, never a suppressed objection.
    const lookup = journal.prepare("SELECT observation FROM report_history WHERE id=?");
    const saved = lookup.get(id);
    if (saved) return JSON.parse(saved.observation);
    const timeout = new AbortController();
    let result;
    try {
      result = await Promise.race([readHistory(), delay(12000, null, { signal: timeout.signal })]);
    } catch { /* Keep every finished overlap visible. */ }
    finally { timeout.abort(); }
    journal.prepare("INSERT OR IGNORE INTO report_history VALUES (?,?)").run(id, JSON.stringify(result ?? null));
    return JSON.parse(lookup.get(id).observation);
  }
  async function prepareDestination(w) {
    if (!project.managed || !project.sourceArgs || !w.writeScopes.length) return;
    const { policy, pub } = livePolicy(project);
    const target = deliveryTarget(project.cwd, policy.delivery);
    if ((target && w.base !== target.head) ||
        (w.destinationId !== undefined && w.destinationId !== (target?.targetId ?? null))) {
      throw new Error("The checkout, feature branch or origin changed since dispatch.");
    }
    // Owner admission is permission to work on that exact local base.
    // It never exempts a commit from the apply, push or Git hook checks.
    delete w.localBaseNotice;
    if (target && ownerBase(policy, w.base)) {
      if (outgoing(project.cwd, target).length) {
        w.localBaseNotice = "Local work permitted on the owner-approved base " + w.base +
          ". Applying or pushing requires the unpublished parent to be accepted or already on origin.";
      }
    } else if (target) await checkOutgoing(project, target, pub);
    w.destinationId = target?.targetId ?? null;
  }
  const binding = w => [w.id, w.problemId, w.agentId, w.generation, w.client, w.session, w.destinationId,
    w.pin, w.attempt, w.reviewed, w.answer, w.hookTrace, gate.evidence(w)];
  async function inspect(w, bundle) {
    verified.delete(w.id);
    const observations = gate.evidence(w);
    const seen = w.hookTrace;
    if (!observations || !w.guest?.sandboxed || !seen?.["session-start"] || !seen.stop ||
        !seen["pre-tool-use"] || !seen[w.client === "codex" ? "pre-model-request" : "post-tool-batch"] ||
        !w.session || !w.activity.completedRuns || !w.attempt || !project.sourceArgs || !project.authorize?.()) {
      return { approved: false, findings: bundle.qualification?.diagnostics?.map(d => d.reason) ??
        ["Missing current direct-use evidence or native hook coverage."] };
    }
    const tree = execFileSync("git", ["--no-replace-objects", "rev-parse", "--verify", w.reviewed + "^{tree}"],
      { cwd: bundle.bundle ? dirname(bundle.bundle) : project.cwd, encoding: "utf8" }).trim();
    const plan = gate.measurementPlan();
    const evidence = { session: w.session, client: w.client, guest: w.guest, hooks: seen, observations, tree,
      manifestId: plan.manifestId };
    const exact = digest(binding(w));
    const cwd = bundle.bundle ? dirname(bundle.bundle) : project.cwd;
    const { record: receipt, envelope } = await ask(await service.ready(), {
      method: "inspect", workspaceId: w.workspaceId, teamRunId: w.teamRunId, agentId: w.agentId,
      generation: w.generation, problemId: w.problemId, host: w.client, session: w.session, base: w.base, tree,
      files: candidate(cwd, w.base, tree),
      candidate: { kind: "managed", worker: w.id, attempt: w.attempt, supervisor: project.agentId,
        pin: w.pin, answer: w.answer ?? "", sourceId: w.sourceId, plan,
        revision: w.reviewed, commit: commitBytes(cwd, w.reviewed) },
    });
    const { report } = receipt;
    if (receipt.manifestId !== plan.manifestId || receipt.sourceId !== w.sourceId ||
        receipt.scopeId !== digest([w.readScopes, w.writeScopes, w.contractRefs]) ||
        receipt.host !== w.client || receipt.agentId !== w.agentId || receipt.tree !== tree ||
        receipt.session !== w.session || receipt.worker !== w.id || receipt.attempt !== w.attempt ||
        receipt.problemId !== w.problemId || receipt.generation !== w.generation || receipt.pin !== w.pin ||
        receipt.supervisor !== project.agentId || receipt.answer !== (w.answer ?? "") ||
        receipt.workspaceId !== w.workspaceId || receipt.teamRunId !== w.teamRunId ||
        receipt.kind !== "managed" || receipt.id !== report.runId || report.revision !== w.reviewed) unverified();
    const record = { report, evidence, binding: exact, worker: w.id, envelope };
    journal.prepare("INSERT INTO output_reviews VALUES (?,?)").run(report.runId, JSON.stringify(record));
    if (report.approved && exact === digest(binding(w))) {
      verified.set(w.id, { report, tree, binding: exact, digest: digest(record), inspection: receipt });
    }
    return { approved: report.approved, reviewer: report.provider, runId: report.runId,
      model: report.model, findings: report.findings };
  }
  function requireCurrent(w) {
    const r = verified.get(w.id);
    if (!r || r.binding !== digest(binding(w)) || !gate.evidence(w) || !project.authorize?.() ||
        r.report.provider === w.client || !r.report.approved || r.report.revision !== w.reviewed) unverified();
    const saved = journal.prepare("SELECT record FROM output_reviews WHERE id=?").get(r.inspection.id);
    if (!saved || digest(JSON.parse(saved.record)) !== r.digest) unverified();
    checkSettings(livePolicy(project).policy, r.review ?? r.inspection);
    return r;
  }
  function validateOriginal(w, original, problem, { inspection: r, envelope }) {
    if (r.pin !== original.pin || r.attempt !== original.attempt || r.worker !== w.id ||
        r.agentId !== w.agentId || r.generation !== w.generation || r.host !== w.client ||
        r.problemId !== w.problemId || r.session !== w.session || r.report.revision !== w.reviewed ||
        r.answer !== (w.answer ?? "") || r.sourceId !== w.sourceId ||
        (original.completionSignature && original.completionSignature !== problem.completion.signature)) unverified();
    if (r.scopeId !== digest([w.readScopes, w.writeScopes, w.contractRefs])) throw new Error("Different assignment scope.");
    if (r.base !== w.base) throw new Error("Different reviewed base.");
    const row = journal.prepare("SELECT record FROM output_reviews WHERE id=?").get(r.id);
    const record = row && JSON.parse(row.record);
    if (!record || record.worker !== w.id || record.envelope.signed !== envelope.signed ||
        record.envelope.signature !== envelope.signature || digest(record.report) !== digest(r.report)) unverified();
    return record;
  }
  async function renew(w, problem) {
    const { policy, pub } = livePolicy(project);
    const proof = retainedProof(policy, pub, problem);
    validateOriginal(w, w, problem, proof);
    if (proof.review.settingsId === settingsId(policy)) {
      throw new Error(proof.review.report.approved ? "The signed review is already current." :
        "The latest review refused this revision. Repair in a new assignment.");
    }
    if (!gate.accepted(w.attempt) && proof.inspection.manifestId !== gate.measurementPlan().manifestId) {
      throw new Error("Different checks or base.");
    }
    const { record, envelope } = await ask(await service.ready(), { method: "renew", reviewId: proof.inspection.id });
    const current = livePolicy(project);
    const saved = retainedProof(current.policy, current.pub, problem);
    if (saved.renewal?.signature !== envelope.signature || saved.renewal.signed !== envelope.signed ||
        saved.review.id !== record.id || record.prior !== proof.inspection.id ||
        record.report.revision !== w.reviewed || record.report.provider === w.client) unverified();
    checkSettings(current.policy, record);
    const { approved, provider, runId, model, findings } = record.report;
    return { head: w.reviewed, files: w.reviewedFiles, renewed: record.prior,
      verification: { approved, reviewer: provider, runId, model, findings } };
  }
  async function recover(w, original, problem) {
    const proof = reviewedResult(project, problem);
    const { policy, inspection: r, observations, review, renewal } = proof;
    const record = validateOriginal(w, original, problem, proof);
    const plan = gate.measurementPlan();
    if (r.manifestId !== plan.manifestId) throw new Error("Different checks or base.");
    // A prior application run is evidence of the review only. Execute the
    // operator's current program on the immutable retained tree as well.
    await prepareDestination(w);
    const runs = exercise(policy, { dir: policy.repository, tree: r.tree }, plan);
    const readback = compareApplications(observations.filter(o => o.entry), runs);
    if (!gate.ready(w)) throw new Error("Current preflight refused this assignment.");
    gate.measure(w, { head: w.reviewed, repository: policy.repository });
    if (!gate.evidence(w) || !w.attempt || w.attempt === original.attempt) unverified();
    verified.set(w.id, { report: review.report, tree: r.tree, binding: digest(binding(w)), digest: digest(record),
      inspection: r, review });
    requireCurrent(w);
    return { attempt: w.attempt, ...readback, ...(renewal && { renewal }) };
  }
  function approval(w, problem) {
    const { inspection: r, review } = requireCurrent(w);
    const proof = reviewedResult(project, problem);
    const { inspection, claim } = proof;
    if (digest(inspection) !== digest(r) || digest(proof.review) !== digest(review ?? r) ||
        r.manifestId !== gate.measurementPlan().manifestId ||
        r.worker !== w.id || r.problemId !== w.problemId || r.report.revision !== w.reviewed) unverified();
    const targetId = w.destinationId;
    if (targetId === undefined || (targetId && destination(project.cwd).targetId !== targetId)) {
      throw new Error("Destination changed before acceptance.");
    }
    return { worker: w.id, revision: w.reviewed, pin: r.pin, attempt: r.attempt, reviewId: r.id,
      ...(targetId && { targetId }),
      ...(proof.renewal && { renewalId: proof.review.id, renewalSignature: proof.renewal.signature }),
      sourceId: r.sourceId, manifestId: r.manifestId, tree: r.tree, base: r.base,
      signature: problem.completion.signature, evidenceDigest: claim.evidenceDigest };
  }
  async function seal(w) {
    const { report, tree } = requireCurrent(w);
    const { record, envelope } = await ask(await service.ready(),
      { method: "finish", reviewId: report.runId, revision: w.reviewed });
    requireCurrent(w);
    const { update } = record;
    const out = update.output;
    if (record.workspaceId !== w.workspaceId || record.teamRunId !== w.teamRunId ||
        record.agentId !== w.agentId || record.supervisor !== project.agentId ||
        update.problemId !== w.problemId || update.intentGeneration !== w.generation ||
        out.reviewId !== report.runId || out.revision !== w.reviewed || out.tree !== tree ||
        out.worker !== w.id || out.attempt !== w.attempt || out.pin !== w.pin ||
        out.answer !== (w.answer ?? "")) unverified();
    return { ...update, completion: envelope };
  }
  return { inspect, seal, publication, withPackages, requireCurrent, renew, recover, approval, reviewPlan, close: service.close,
    prepareDestination, bind: () => bindAccepted(project),
    apply: () => applyAccepted(project), publish: args => publishAccepted(project, service, args),
    invalidate: id => verified.delete(id) };
}
