// Private, inherited pipe to the measuring host. No listener, client RPC or
// private-key file in this profile. Restarting creates a different public key.
// A second 'sv shell' cannot request a signature from this instance.
import { createHash, webcrypto } from "node:crypto";
import { chmodSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { adversarialReview } from "./reviewer.mjs";

const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function requireMatch(condition) {
  if (!condition) throw new Error("Review session binding mismatch.");
}

export async function reviewGuest({ host, clientUid, guestUid, socket, families }) {
  const { uid: verifierUid, username } = userInfo();
  const root = "/Users/Shared/sv-" + host + "-review";
  const ids = [clientUid, guestUid, verifierUid];
  requireMatch(username === "sandvault-" + host + "-review" &&
    ids.every(n => Number.isSafeInteger(n) && n > 0) && new Set(ids).size === 3 &&
    !process.env.SV_NO_SANDBOX && process.env.SV_HOST_USER === host &&
    process.env.SV_PROFILE === "review" && process.env.SV_WORKSPACE === root &&
    realpathSync(process.cwd()) === root && process.execArgv.includes("--disable-sigusr1"));
  const { publicKey: pub, privateKey } = await webcrypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  requireMatch(!privateKey.extractable);
  const publicKey = Buffer.from(await webcrypto.subtle.exportKey("spki", pub)).toString("hex");
  const dir = mkdtempSync(join(root, "verifier-"));
  const publication = join(dir, "review-key.json");
  const descriptor = { version: "uc.verifier/2", profile: "review", verifierUid, clientUid, guestUid, publicKey, socket };
  writeFileSync(publication, JSON.stringify(descriptor), { flag: "wx", mode: 0o644 });
  chmodSync(publication, 0o644);
  chmodSync(dir, 0o755);
  const approved = new Map();
  async function seal(value) {
    const signed = JSON.stringify(value);
    const signature = Buffer.from(await webcrypto.subtle.sign("Ed25519", privateKey, Buffer.from(signed))).toString("hex");
    return { signed, signature };
  }

  async function inspect({ subject, packet }) {
    for (const [id, value] of approved) {
      if (!value.revision && value.r.at + 900000 < Date.now()) approved.delete(id);
    }
    const named = Object.hasOwn(families, subject.agentId) ? families[subject.agentId] : null;
    const host = subject.host;
    requireMatch(["claude", "codex"].includes(host) && (!named || named === host));
    requireMatch(subject.tree === packet.evidence.tree && subject.base === packet.evidence.base &&
      packet.revision === packet.evidence.revision && packet.evidence.observations.length > 0);
    const reports = [];
    for (const implementer of named ? [named] : [host, host === "codex" ? "claude" : "codex"]) {
      const report = await adversarialReview({ ...packet, implementer });
      requireMatch(report.provider !== implementer && !!report.session && report.session !== subject.session);
      reports.push(report);
      if (!report.approved) break;
    }
    const accepted = reports.every(r => r.approved) && reports.length === (named ? 1 : 2);
    const report = { ...reports[0], approved: accepted, findings: reports.flatMap(r => r.findings) };
    const r = { ...subject, version: "uc.inspection/2", id: report.runId, report,
      familyPinned: !!named, reviewDigest: hash(reports), providers: reports.map(r => r.provider), at: Date.now() };
    if (accepted) approved.set(r.id, { r });
    return { receipt: await seal(r), reports };
  }

  async function respond(q) {
    if (q.method === "inspect") return inspect(q);
    if (q.method === "binding") return seal({ version: "uc.binding/2", challenge: q.challenge,
      workspaceId: q.workspaceId, teamRunId: q.teamRunId, hub: q.hub, base: q.base });
    if (q.method === "owner") {
      requireMatch(q.update?.disposition === "cleared" && q.update.respondedAt && q.update.note);
      return seal({ ...q, version: "uc.operator-clearance/2" });
    }
    const review = approved.get(q.reviewId);
    requireMatch(review);
    const { r } = review;
    const now = Date.now();
    if (q.method === "permit") {
      requireMatch(q.tree === r.tree && r.kind !== "report" &&
        (q.action === "commit" ? !review.revision && r.kind === "commit" && q.head === r.base && now < r.at + 900000 :
          q.action === "push" && review.revision === q.head));
      requireMatch(r.kind === "managed" ? r.supervisor === q.agentId :
        q.agentId === r.agentId && q.session === r.session && q.host === r.host);
      return seal({ version: "uc.permit/2", id: q.id, action: q.action, session: q.session, host: q.host,
        agent: q.agentId, tree: r.tree, head: q.head, worktree: q.worktree, reviewId: r.id,
        workspace: r.workspaceId, team: r.teamRunId, expires: now + 5000 });
    }
    requireMatch(q.method === "finish" && now < r.at + 900000 && !review.revision &&
      (r.kind === "commit" ? r.report.revision === r.tree : r.report.revision === q.revision));
    const managed = r.kind === "managed";
    const output = { tree: r.tree, revision: q.revision, reviewId: r.id, attempt: r.attempt ?? r.id,
      ...(managed ? { worker: r.worker, pin: r.pin } : { kind: r.kind }),
      ...(r.answer !== undefined && { answer: r.answer }) };
    const update = { problemId: r.problemId, status: "resolved", intentGeneration: r.generation,
      resolution: "Independently verified " + r.kind + " " + q.revision, output };
    const receipt = await seal({ version: "uc.review/2", workspaceId: r.workspaceId, agentId: r.agentId,
      teamRunId: r.teamRunId, ...(managed && { supervisor: r.supervisor }), verifierUid,
      implementer: r.host, reviewer: r.report.provider, providers: r.providers, familyPinned: r.familyPinned,
      reviewId: r.id, reviewDigest: r.reviewDigest, evidenceDigest: r.report.evidenceSha256,
      directUse: true, approved: true, reviewedAt: now, expires: now + 60000, update });
    review.revision = q.revision;
    return receipt;
  }
  return { descriptor, publication, respond };
}
