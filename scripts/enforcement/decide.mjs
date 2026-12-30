// Only the verifier imports this module. The API has no sign(data), receipt
// upload or caller-selected observer. Every approval starts with fresh reads.
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { z } from "zod/v4";
import { connectHub } from "../../plugins/unicomplex-impact/hub.mjs";
import { digest } from "../acceptance/files.mjs";
import { proposal } from "../acceptance/proposals.mjs";
import { managedEvaluator } from "../acceptance/runner.mjs";
import { candidate, commitBytes, verified } from "../../plugins/unicomplex-impact/verifier.mjs";
import { commitId, currentMain, delta, oid, ownerBase, publishedReviews, retainRevision, retainedRevision, snapshot } from "./snapshot.mjs";
import { exercise, measureManaged } from "./observer.mjs";
import { reviewPlan } from "./coverage.mjs";
import { acceptedResult, settingsId, retainedProof } from "./review-proof.mjs";

const id = z.string().min(1).max(768);
const family = z.enum(["claude", "codex"]);
const scope = { workspaceId: id, agentId: id, teamRunId: id, problemId: id,
  generation: z.number().int().positive(), session: id, host: family };
// The MCP tool uses Zod 3. Do not embed its nodes in the verifier's
// Zod 4 schema, even as optional fields. Parse the same strict input.
const submittedChecks = z.json().transform((raw, ctx) => {
  const parsed = proposal.shape.checks.safeParse(raw);
  if (parsed.success) return parsed.data;
  ctx.addIssue({ code: "custom", message: "Invalid managed observation proposal." });
  return z.NEVER;
});
export const measurementPlan = z.strictObject({
  manifestId: z.string().regex(/^[0-9a-f]{64}$/), checks: submittedChecks.optional(),
});
const inspect = z.strictObject({
  method: z.literal("inspect"), ...scope, tree: oid, base: oid, files: delta,
  candidate: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("commit") }),
    z.strictObject({ kind: z.literal("report") }),
    z.strictObject({ kind: z.literal("managed"), worker: z.string().uuid(), revision: oid,
      plan: measurementPlan,
      commit: z.string().max(90000), attempt: z.string().uuid(), pin: z.string().uuid(),
      answer: z.string().max(12000), supervisor: id, sourceId: z.string().regex(/^[0-9a-f]{64}$/) }),
  ]),
});
const action = z.discriminatedUnion("method", [
  inspect,
  z.strictObject({ method: z.literal("coverage"), pin: z.string().uuid() }),
  z.strictObject({ method: z.literal("renew"), reviewId: z.string().uuid() }),
  z.strictObject({ method: z.literal("publication") }),
  z.strictObject({ method: z.literal("binding"), challenge: z.string().uuid() }),
  z.strictObject({ method: z.literal("finish"), reviewId: z.string().uuid(), revision: oid,
    commit: z.string().max(90000).optional() }),
  z.strictObject({ method: z.literal("permit"), reviewId: z.string().uuid(), action: z.enum(["commit", "push"]),
    head: oid, tree: oid, worktree: z.string().min(1).max(4096), session: id,
    host: z.enum(["claude", "codex", "supervisor"]), agentId: id,
    targetId: z.string().regex(/^[0-9a-f]{64}$/).optional() }),
]);
const hold = () => { throw new Error("Independent verification held the assignment."); };
const identity = r => ({ workspaceId: r.workspaceId, agentId: r.agentId });
const binding = r => Object.fromEntries(Object.keys(scope).map(k => [k, r[k]]));

// Materialize the current assignment from the same celld journal the client
// uses. The signer chooses the endpoint, keys, enrollment and project base.
async function current(hub, r, resolved = false) {
  const who = identity(r);
  const { problems } = await hub.data("listProblems", who);
  const problem = problems.find(p => p.id === r.problemId);
  if (!problem || problem.assignedTo !== r.agentId ||
      problem.status !== (resolved ? "resolved" : "in-progress") || !problem.description?.trim()) hold();
  if ((await hub.attention(who)).some(i => i.severity === "blocking")) hold();
  if (resolved) return problem;
  return assignment(hub, r, problem);
}

async function assignment(hub, r, problem) {
  const who = identity(r);
  let intent, after = 0;
  for (;;) {
    const { events } = await hub.data("readWorkspaceEvents", { ...who, after, limit: 100 });
    if (!Array.isArray(events)) hold();
    if (!events.length) break;
    for (const event of events) {
      if (event.workspaceId !== r.workspaceId || event.sequence !== ++after) hold();
      const value = event.data?.intent;
      if (event.type === "work_intent_declared" && value?.agentId === r.agentId &&
          value.problemId === r.problemId) intent = value;
    }
  }
  if (intent?.generation !== r.generation || intent.teamRunId !== r.teamRunId ||
      (problem.status !== "resolved" && !(Date.parse(intent.leaseUntil) > Date.now()))) hold();
  return { task: problem.description, scopes: intent.writeScopes, lease: intent.leaseUntil,
    scopeId: digest([intent.readScopes, intent.writeScopes, intent.contractRefs]) };
}

export function decisions(authority) {
  const { policy, request } = authority;
  const db = new DatabaseSync(join(policy.state, "reviews.sqlite"));
  db.exec("CREATE TABLE IF NOT EXISTS inspections(id TEXT PRIMARY KEY, body TEXT, seal TEXT, packet TEXT);" +
    "CREATE TABLE IF NOT EXISTS completions(id TEXT PRIMARY KEY, envelope TEXT)");
  const permitted = new Map();
  let publication;
  const save = db.prepare("INSERT INTO inspections VALUES(?,?,?,?)");
  // An arbitrary local HEAD, a pack in the mirror or a signed result that
  // never reached the cell cannot authorize a successor.
  async function trustedBase(hub, q) {
    if (q.base === policy.base || (policy.managedSource && ownerBase(policy, q.base))) return true;
    const { problems } = await hub.data("listProblems", { ...identity(q), status: "resolved" });
    for (const p of problems) {
      if (p.status !== "resolved" || p.output?.revision !== q.base || !p.completion) continue;
      const row = db.prepare("SELECT i.body, i.seal, c.envelope FROM inspections i JOIN completions c ON c.id=i.id WHERE i.id=?")
        .get(p.output.reviewId);
      if (!row) continue;
      const stored = JSON.parse(row.envelope);
      if (p.completion.signature !== stored.signature || p.completion.signed !== stored.signed) continue;
      const claim = verified(authority.pub, stored);
      const r = verified(authority.pub, { signed: row.body, signature: row.seal });
      if (claim.version !== "uc.review/2" || r.version !== "uc.inspection/2" || !r.report.approved ||
          !["managed", "commit"].includes(r.kind) || claim.workspaceId !== policy.workspaceId ||
          claim.teamRunId !== policy.teamRunId || claim.reviewId !== r.id || p.output.reviewId !== r.id ||
          claim.agentId !== p.assignedTo || claim.update.problemId !== p.id || claim.update.status !== "resolved" ||
          claim.update.output.revision !== q.base || claim.update.output.tree !== r.tree || p.output.tree !== r.tree) continue;
      if (retainedRevision(policy, r, q.base)) return true;
    }
    return currentMain(policy, q.base);
  }
  async function renew(hub, r) {
    if (r.kind !== "managed" || !policy.managedSource || r.supervisor !== policy.supervisor) hold();
    const recheck = async () => {
      const problem = await current(hub, r, true);
      const proof = retainedProof(policy, authority.pub, problem);
      if (proof.inspection.id !== r.id || proof.review.settingsId === settingsId(policy) ||
          (await hub.attention({ workspaceId: r.workspaceId, agentId: r.supervisor })).some(i => i.severity === "blocking")) hold();
      const fact = await assignment(hub, r, problem);
      if (digest(fact) !== r.assignment || fact.scopeId !== r.scopeId) hold();
      return fact;
    };
    await recheck();
    // The caller supplies only the id of a signed, resolved assignment.
    // Recover check inputs from the original, authenticated manifest.
    const saved = new DatabaseSync(join(authority.workerState(), "acceptance.sqlite"), { readOnly: true });
    let plan;
    try {
      const row = saved.prepare("SELECT manifest FROM plans WHERE pin=?").get(r.pin);
      const manifest = JSON.parse(row.manifest);
      if (digest(manifest) !== r.manifestId || manifest.base !== r.base || manifest.source !== policy.managedSource) hold();
      plan = { manifestId: r.manifestId, ...(manifest.proposal && { checks: proposal.shape.checks.parse(manifest.proposal) }) };
    } finally { saved.close(); }
    const revision = r.report.revision;
    const query = inspect.parse({ method: "inspect", ...binding(r), base: r.base, tree: r.tree,
      files: candidate(policy.repository, r.base, r.tree), candidate: { kind: "managed", worker: r.worker,
        revision, commit: commitBytes(policy.repository, revision), attempt: r.attempt, pin: r.pin, answer: r.answer,
        supervisor: r.supervisor, sourceId: r.sourceId, plan } });
    return review(hub, query, { original: r, recheck });
  }
  async function review(hub, q, renewal) {
    if (q.workspaceId !== policy.workspaceId || q.teamRunId !== policy.teamRunId) hold();
    const named = Object.hasOwn(policy.families, q.agentId) ? policy.families[q.agentId] : null;
    if (named && named !== q.host) hold();
    const check = renewal?.recheck ?? (() => current(hub, q));
    const fact = await check();
    const c = q.candidate;
    const managed = c.kind === "managed";
    if (policy.managedSource && !managed) hold();
    if (managed && (!policy.managedSource || policy.supervisor !== c.supervisor || c.supervisor === q.agentId ||
        c.sourceId !== digest(policy.managedSource))) hold();
    if (c.kind === "report" ? q.files.length !== 0 : !q.files.length) hold();
    if (!await trustedBase(hub, q)) hold();
    const packet = snapshot({ ...policy, base: q.base }, q, fact.scopes, state => {
      if (managed && commitId(state.dir, c.commit, q.tree, q.base) !== c.revision) hold();
      const observations = managed ? measureManaged(policy, state, c.plan, {
        authority, pin: c.pin, prior: renewal?.original,
      }) : exercise(policy, state);
      if (!observations.length || (c.kind === "report" && observations.length !== 1)) hold();
      const revision = managed ? c.revision : c.kind === "report" ? q.base : q.tree;
      const evidence = { base: q.base, tree: q.tree, revision, observations, ...(managed && { manifestId: c.plan.manifestId }) };
      const artifact = c.kind === "report" ? observations[0].stdout : state.artifact +
        (managed ? "\nWorker answer\n" + c.answer : "");
      const task = managed ? policy.managedSource + "\nAssignment\n" + fact.task : fact.task;
      return { revision, evidence, artifact, task };
    });
    const subject = { ...binding(q), tree: q.tree, base: q.base, kind: c.kind, assignment: digest(fact),
      ...(renewal && { kind: "renewal", prior: renewal.original.id, ...managedEvaluator() }),
      ...(managed && { worker: c.worker, answer: c.answer, attempt: c.attempt, pin: c.pin, supervisor: c.supervisor,
        manifestId: c.plan.manifestId, scopeId: fact.scopeId, sourceId: c.sourceId, settingsId: settingsId(policy) }),
      ...(c.kind === "report" && { answer: packet.artifact }) };
    const { receipt, reports } = await request({ method: "inspect", subject, packet });
    authority.check();
    if (digest(await check()) !== digest(fact)) hold();
    const record = verified(authority.pub, receipt);
    if (record.version !== "uc.inspection/2" || record.reviewDigest !== digest(reports) ||
        record.report.revision !== packet.revision || Object.keys(subject).some(k => record[k] !== subject[k])) hold();
    save.run(record.id, receipt.signed, receipt.signature, JSON.stringify({ packet, reports }));
    const row = db.prepare("SELECT body,seal FROM inspections WHERE id=?").get(record.id);
    if (row?.body !== receipt.signed || row.seal !== receipt.signature) hold();
    for (const [id, prior] of permitted) if (prior.expires <= Date.now()) permitted.delete(id);
    if (!renewal && record.report.approved) permitted.set(record.id,
      { hash: digest(record), files: q.files, commit: c.commit, expires: record.at + 900000 });
    return receipt;
  }

  async function decide(raw) {
    const q = action.parse(raw);
    authority.check();
    if (q.method === "publication") {
      if (!policy.managedSource || !policy.trustedMain || !policy.supervisor) hold();
      if (publication && Date.now() - publication.at < 30000) return publication.envelope;
      const history = publishedReviews(policy);
      authority.check();
      const at = Date.now();
      const envelope = await request({ method: "publication", ...history, observedAt: at,
        supervisor: policy.supervisor, workspaceId: policy.workspaceId, teamRunId: policy.teamRunId });
      publication = { at, envelope };
      return envelope;
    }
    if (q.method === "binding") return request({ method: "binding", challenge: q.challenge,
      workspaceId: policy.workspaceId, teamRunId: policy.teamRunId, hub: policy.hub, base: policy.base,
      ...(policy.managedSource && { supervisor: policy.supervisor, sourceId: digest(policy.managedSource) }) });
    const hub = connectHub(policy.hub, authority.token());
    if (q.method === "coverage") {
      if (!policy.supervisor || !policy.managedSource) hold();
      const who = { agentId: policy.supervisor, workspaceId: policy.workspaceId };
      return reviewPlan(authority, q.pin, async base => {
        if (!oid.safeParse(base).success || !await trustedBase(hub, { ...who, base }) ||
            (await hub.attention(who)).some(i => i.severity === "blocking")) hold();
      });
    }
    if (q.method === "inspect") return review(hub, q);
    const row = db.prepare("SELECT body, seal FROM inspections WHERE id=?").get(q.reviewId);
    if (!row) hold();
    const r = verified(authority.pub, { signed: row.body, signature: row.seal });
    if (r.kind === "renewal" || !r.report.approved || r.id !== q.reviewId || r.workspaceId !== policy.workspaceId ||
        r.teamRunId !== policy.teamRunId || r.kind === "report" && q.method === "permit") hold();
    if (q.method === "renew") return renew(hub, r);
    const prior = db.prepare("SELECT envelope FROM completions WHERE id=?").get(r.id);
    const pushing = q.method === "permit" && q.action === "push";
    // Lost response after sealing. Only replay that same, still-current
    // envelope. Never renew an expired review by retrying the endpoint.
    if (prior && q.method === "finish") {
      const envelope = JSON.parse(prior.envelope);
      const claim = verified(authority.pub, envelope);
      if (claim.version !== "uc.review/2" || claim.reviewId !== r.id ||
          claim.update.output.revision !== q.revision || claim.expires <= Date.now() ||
          r.assignment !== digest(await current(hub, r))) hold();
      return envelope;
    }
    const candidate = permitted.get(r.id);
    if (!pushing && (candidate?.hash !== digest(r) || r.at + 900000 < Date.now() || prior ||
        r.assignment !== digest(await current(hub, r)))) hold();
    if (q.method === "permit") {
      if (q.tree !== r.tree || !q.worktree.startsWith("/")) hold();
      let renewal;
      if (pushing) {
        if (!prior) hold();
        const problem = await current(hub, r, true);
        const stored = JSON.parse(prior.envelope);
        const claim = verified(authority.pub, stored);
        if (problem.output?.reviewId !== r.id || problem.output.revision !== q.head ||
            problem.completion?.signature !== stored.signature || problem.completion?.signed !== stored.signed ||
            claim.reviewId !== r.id || claim.update.output.revision !== q.head || claim.update.output.tree !== r.tree ||
            claim.workspaceId !== policy.workspaceId || claim.teamRunId !== policy.teamRunId) hold();
        if (r.kind === "managed") {
          const proof = retainedProof(policy, authority.pub, problem);
          if (proof.inspection.id !== r.id) hold();
          const receipt = acceptedResult(authority.workerState(), problem, proof);
          renewal = proof.renewal;
          if (q.host !== "supervisor" || q.session !== r.teamRunId || !q.targetId ||
              q.targetId !== receipt.approval.targetId) hold();
          if (q.agentId !== r.supervisor || q.agentId !== policy.supervisor ||
              (await hub.attention(identity({ ...r, agentId: q.agentId }))).some(i => i.severity === "blocking")) hold();
        }
      } else if (r.kind !== "commit" || r.base !== q.head) hold();
      if (r.kind !== "managed" && (q.agentId !== r.agentId || q.host !== r.host || q.session !== r.session)) hold();
      return request({ ...q, id: randomUUID(), ...(pushing && { accepted: { r, revision: q.head }, renewal }) });
    }

    if (r.kind === "commit") {
      if (!q.commit || commitId(policy.repository, q.commit, r.tree, r.base) !== q.revision) hold();
    } else if (q.commit || r.report.revision !== q.revision) hold();
    if (r.kind !== "report") {
      if (!retainRevision(policy, r, candidate.files, candidate.commit ?? q.commit, q.revision)) hold();
      authority.check();
      if (r.assignment !== digest(await current(hub, r))) hold();
    }
    const completion = await request({ method: "finish", reviewId: r.id, revision: q.revision });
    const seal = verified(authority.pub, completion);
    if (seal.version !== "uc.review/2" || seal.reviewId !== r.id || seal.update.output.tree !== r.tree ||
        seal.update.output.revision !== q.revision || seal.agentId !== r.agentId ||
        seal.update.problemId !== r.problemId || seal.update.intentGeneration !== r.generation) hold();
    db.prepare("INSERT INTO completions VALUES(?,?)").run(r.id, JSON.stringify(completion));
    permitted.delete(r.id);
    if (db.prepare("SELECT envelope FROM completions WHERE id=?").get(r.id)?.envelope !== JSON.stringify(completion)) hold();
    return completion;
  }
  return { decide, close: () => db.close() };
}
