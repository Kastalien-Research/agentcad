// Signing is confined to the trusted host. A durable identity is allowed
// only for a managed deployment. Guest code never opens this module.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, webcrypto } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { adversarialReview, reviewCoverage } from "./reviewer.mjs";

const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function requireMatch(condition) {
  if (!condition) throw new Error("Review session binding mismatch.");
}

// Like the PR #50 Hub token, this file is private to the host user. Any
// process with the user's full privileges belongs to the trusted boundary.
// Never import a caller key, a previous host.pem or a file from a guest.
async function signingIdentity(state) {
  if (!state) return webcrypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  const parent = lstatSync(state);
  requireMatch(parent.isDirectory() && realpathSync(state) === state && parent.uid === process.getuid() &&
    !(parent.mode & 0o077) && !state.startsWith("/Users/Shared/"));
  const name = join(state, "managed-signing.pk8");
  const existing = lstatSync(name, { throwIfNoEntry: false });
  if (!existing) {
    requireMatch(!lstatSync(join(state, "managed-public"), { throwIfNoEntry: false }));
    const fd = openSync(name, "wx", 0o600);
    try {
      const raw = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "der" });
      try { writeFileSync(fd, raw); fsyncSync(fd); }
      finally { raw.fill(0); }
    } finally { closeSync(fd); }
  } else requireMatch(existing.isFile());
  const fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const file = fstatSync(fd);
    requireMatch(file.isFile() && file.uid === process.getuid() && file.nlink === 1 &&
      (file.mode & 0o777) === 0o600 && file.size > 0 && file.size < 4096);
    const raw = readFileSync(fd);
    try {
      const spki = createPublicKey(createPrivateKey({ key: raw, type: "pkcs8", format: "der" }))
        .export({ type: "spki", format: "der" });
      const pin = join(state, "managed-public");
      if (!lstatSync(pin, { throwIfNoEntry: false })) writeFileSync(pin, spki, { flag: "wx", mode: 0o600 });
      const stat = lstatSync(pin);
      requireMatch(stat.isFile() && stat.uid === process.getuid() && stat.nlink === 1 &&
        stat.size === spki.length && readFileSync(pin).equals(spki));
      return { publicKey: await webcrypto.subtle.importKey("spki", spki, "Ed25519", true, ["verify"]),
        privateKey: await webcrypto.subtle.importKey("pkcs8", raw, "Ed25519", false, ["sign"]) };
    } finally { raw.fill(0); }
  } finally { closeSync(fd); }
}

// Exercise the actual host identity before advertising it. This check
// accepts no packet or caller nonce and returns only the public key.
export async function managedIdentity(state) {
  requireMatch(!!state && process.getuid() > 0 && !process.env.SV_PROFILE &&
    !process.env.NODE_OPTIONS && process.execArgv.length === 1 && process.execArgv[0] === "--disable-sigusr1");
  const pair = await signingIdentity(state);
  const challenge = randomBytes(32);
  const signature = await webcrypto.subtle.sign("Ed25519", pair.privateKey, challenge);
  requireMatch(!pair.privateKey.extractable && await webcrypto.subtle.verify("Ed25519", pair.publicKey, signature, challenge));
  return Buffer.from(await webcrypto.subtle.exportKey("spki", pair.publicKey)).toString("hex");
}

export async function hostSigner({ clientUid, guestUid, verifierUid, families, managedState }, review) {
  requireMatch(process.getuid() === clientUid && clientUid > 0 && !process.env.SV_PROFILE &&
    !process.env.NODE_OPTIONS && process.execArgv.length === 1 && process.execArgv[0] === "--disable-sigusr1" &&
    new Set([clientUid, guestUid, verifierUid]).size === 3);
  const expected = managedState && await managedIdentity(managedState);
  const { publicKey: pub, privateKey } = await signingIdentity(managedState);
  requireMatch(!privateKey.extractable);
  const publicKey = Buffer.from(await webcrypto.subtle.exportKey("spki", pub)).toString("hex");
  if (managedState) requireMatch(publicKey === expected);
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
      const report = await adversarialReview({ ...packet, implementer }, review);
      requireMatch(report.provider !== implementer && !!report.session && report.session !== subject.session);
      reports.push(report);
      if (!report.approved) break;
    }
    const accepted = reports.every(r => r.approved) && reports.length === (named ? 1 : 2);
    const report = { ...reports[0], approved: accepted, findings: reports.flatMap(r => r.findings) };
    const r = { ...subject, version: "uc.inspection/2", id: report.runId, report,
      familyPinned: !!named, reviewDigest: hash(reports), providers: reports.map(r => r.provider), at: Date.now() };
    if (accepted && r.kind !== "renewal") approved.set(r.id, { r });
    return { receipt: await seal(r), reports };
  }

  async function respond(q) {
    if (q.method === "inspect") return inspect(q);
    if (q.method === "coverage") {
      const { subject, packet } = q;
      requireMatch(managedState && subject.supervisor && subject.signerUid === clientUid &&
        subject.verifierUid === verifierUid && subject.pin && packet.revision === subject.manifestId &&
        hash(packet.task) === subject.sourceId && packet.evidence.base === subject.base &&
        hash(packet.evidence.controls) === subject.controlsId);
      const named = Object.hasOwn(families, subject.supervisor) ? families[subject.supervisor] : null;
      const reviews = [];
      for (const implementer of named ? [named] : ["codex", "claude"]) {
        const report = await reviewCoverage({ ...packet, implementer }, review);
        requireMatch(report.provider !== implementer && report.session &&
          !reviews.some(r => r.session === report.session));
        reviews.push(report);
        if (!report.approved) break;
      }
      // Deliberately absent from approved. This result has no path to a
      // completion or a Git permit, even for a unanimously supported plan.
      return seal({ ...subject, version: "uc.coverage/1", at: Date.now(), familyPinned: !!named, reviews,
        approved: reviews.length === (named ? 1 : 2) && reviews.every(r => r.approved) });
    }
    if (q.method === "publication") {
      requireMatch(managedState && q.workspaceId && q.teamRunId && q.supervisor && q.observedAt &&
        /^[0-9a-f]{40}$/.test(q.tip) && Array.isArray(q.revisions) && q.revisions.length <= 2048 &&
        q.revisions.every(id => /^[0-9a-f]{40}$/.test(id)));
      const { workspaceId, teamRunId, supervisor, tip, revisions, observedAt } = q;
      return seal({ version: "uc.main-history/1", workspaceId, teamRunId, supervisor, tip, revisions, observedAt });
    }
    if (q.method === "binding") return seal({ version: "uc.binding/2", challenge: q.challenge,
      workspaceId: q.workspaceId, teamRunId: q.teamRunId, hub: q.hub, base: q.base,
      ...(managedState && { supervisor: q.supervisor, sourceId: q.sourceId }) });
    if (q.method === "owner") {
      const update = q.update;
      requireMatch(update?.impactId && typeof update.note === "string" && update.note.trim());
      if (update.disposition === "withdrawn") {
        requireMatch(update.detectedAt && update.respondedAt === undefined);
        return seal({ ...q, version: "uc.operator-withdrawal/1" });
      }
      requireMatch(update.disposition === "cleared" && update.respondedAt);
      return seal({ ...q, version: "uc.operator-clearance/2" });
    }
    // A fresh supervisor can publish a previously accepted revision only
    // after the host verifies the signed inspection and actual Hub result.
    const review = approved.get(q.reviewId) ?? (q.method === "permit" && q.action === "push" && q.accepted);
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
        ...(r.kind === "managed" && { targetId: q.targetId, ...(q.renewal && { renewal: q.renewal }) }),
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
      teamRunId: r.teamRunId, ...(managed && { supervisor: r.supervisor }), verifierUid, signerUid: clientUid,
      implementer: r.host, reviewer: r.report.provider, providers: r.providers, familyPinned: r.familyPinned,
      reviewId: r.id, reviewDigest: r.reviewDigest, evidenceDigest: r.report.evidenceSha256,
      directUse: true, approved: true, reviewedAt: now, expires: now + 60000, update });
    review.revision = q.revision;
    return receipt;
  }
  return { publicKey, respond };
}
