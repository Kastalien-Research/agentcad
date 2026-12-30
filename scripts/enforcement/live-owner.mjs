// Run from an operator's terminal. The device-owner dialog is real.
// Use only the throwaway project created below, never an existing impact.
import { prepareManagedTrial, requireManagedTrial } from "./managed-trial.mjs";
import { verified } from "../../plugins/unicomplex-impact/verifier.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setup } from "../workers/host.mjs";

const repo = realpathSync(join(import.meta.dirname, "../.."));
requireManagedTrial();
const evidence = realpathSync(process.argv[2]);
const negative = process.argv[3] === "--negative-only";
if (!negative) assert.ok(process.stdin.isTTY && process.stdout.isTTY, "Use the operator's own terminal");
const name = "uc-owner-" + randomUUID().slice(0, 10);
const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-operator-")));
const cwd = join(root, "test");
const port = createServer().listen(0, "127.0.0.1");
await once(port, "listening");
Object.assign(process.env, {
  COMPOSE_PROJECT_NAME: name, UNICOMPLEX_HUB_IMAGE: name + ":trial",
  UNICOMPLEX_HUB_PORT: String(port.address().port), UNICOMPLEX_HUB_TOKEN_FILE: join(root, "key"),
  UNICOMPLEX_STATE_DIR: join(root, "state"),
});
port.close();
await once(port, "close");
let deployed = false;
try {
  mkdirSync(cwd);
  execFileSync("git", ["init", "-q", "-b", "trial"], { cwd });
  execFileSync("git", ["-c", "user.name=Trial", "-c", "user.email=trial@example.invalid",
    "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-qm", "Fixture"], { cwd });
  const request = join(root, "original");
  writeFileSync(request, 'Write label.txt exactly "sample"', { mode: 0o600, flag: "wx" });
  const trial = prepareManagedTrial(root, cwd, request);
  deployed = true;
  const { hub, workspaceId, agentId: operator, teamRunId } = await setup(cwd);
  const act = (agentId, method, body = {}) => hub(method, {
    workspaceId, agentId, command: { id: randomUUID(), teamRunId }, ...body,
  });
  const actor = async name => {
    const { agentId } = await hub("register", { name, clientInfo: "owner-trial" });
    await act(agentId, "joinWorkspace");
    return agentId;
  };
  const recipient = await actor("Trial recipient");
  const sender = await actor("Trial sender");
  const { problem } = await act(recipient, "createProblem", {
    title: "Trial hold", description: "Verify absence of a sender does not release an objection.",
  });
  const problemId = problem.id;
  await act(recipient, "claimProblem", { problemId });
  await act(recipient, "declareWorkIntent", { problemId, writeScopes: ["label.txt"],
    leaseUntil: new Date(Date.now() + 900000).toISOString() });
  const { impactIds } = await act(sender, "recordWorkChange", {
    kind: "routing", summary: "Test request to change the trial label.", severity: "blocking", scopes: ["label.txt"],
  });
  assert.equal(impactIds.length, 1);
  const [impactId] = impactIds;
  const { impactIds: unanswered } = await act(sender, "recordWorkChange", {
    kind: "routing", summary: "An unanswered objection for recovery.", severity: "blocking", scopes: ["label.txt"],
  });
  assert.equal(unanswered.length, 1);
  const [withdrawId] = unanswered;
  await act(recipient, "postMessage", { problemId, content: "No real label or user file is involved. Trial response only." });
  await act(recipient, "acknowledgeImpact", { impactId, disposition: "accepted" });
  const read = async (id = impactId) => (await hub("listImpacts", { workspaceId, agentId: operator }))
    .impacts.find(i => i.impactId === id);
  const before = await read();
  const openReport = await read(withdrawId);
  assert.ok(!openReport.respondedAt && openReport.status === "pending");
  assert.ok(before.respondedAt && before.status === "pending");
  for (const who of [recipient, operator]) {
    await assert.rejects(act(who, "acknowledgeImpact", { impactId, disposition: "cleared", note: "No proof" }),
      /originating sender/);
    await assert.rejects(act(who, "acknowledgeImpact", { impactId: withdrawId, disposition: "withdrawn",
      detectedAt: openReport.detectedAt, note: "No proof" }), /originating sender/);
  }
  const args = [join(import.meta.dirname, "clear-abandoned.mjs"), cwd, impactId];
  const declined = spawnSync(process.execPath, args, { cwd, encoding: "utf8", stdio: "pipe" });
  assert.ok(declined.status && declined.stderr.includes("verifier operator"));
  assert.deepEqual(await read(), before);
  assert.deepEqual(await read(withdrawId), openReport);
  if (!negative) {
    console.log("Use the verifier's terminal for these two disposable impacts. Inspect and authenticate each action.");
    console.log("clear", impactId);
    console.log("withdraw", withdrawId);
    console.log("Enter exit after both readbacks.");
    execFileSync(process.execPath, ["--disable-sigusr1", join(import.meta.dirname, "verifier.mjs"), "serve", trial.state],
      { cwd: repo, stdio: "inherit" });
  }
  const after = await read();
  const withdrawn = await read(withdrawId);
  const { events } = await hub("readWorkspaceEvents", { agentId: operator, workspaceId, after: 0, limit: 100 });
  const acknowledgments = events.filter(e => e.type === "impact_acknowledged" && e.data.impactId === impactId);
  const withdrawals = events.filter(e => e.type === "impact_withdrawn" && e.data.impactId === withdrawId);
  assert.equal(acknowledgments.length, negative ? 0 : 1);
  assert.equal(withdrawals.length, negative ? 0 : 1);
  if (!negative) {
    assert.equal(after.clearedBy, operator);
    const approval = verified(trial.pin.pub, acknowledgments[0].data.operatorClearance);
    assert.equal(approval.version, "uc.operator-clearance/2");
    assert.equal(approval.update.impactId, impactId);
    assert.equal(after.status, "acknowledged");
    const withdrawal = verified(trial.pin.pub, withdrawals[0].data.operatorWithdrawal);
    assert.equal(withdrawal.version, "uc.operator-withdrawal/1");
    assert.equal(withdrawal.update.impactId, withdrawId);
    assert.equal(withdrawal.update.detectedAt, openReport.detectedAt);
    assert.equal(withdrawn.withdrawnBy, operator);
    assert.equal(withdrawn.status, "withdrawn");
    assert.ok(!withdrawn.clearedBy && !withdrawn.respondedAt && !withdrawn.acknowledgedAt);
    const { messages } = await hub("readChannel", { agentId: operator, workspaceId, problemId });
    assert.ok(messages.some(m => m.recipientAgentId === recipient && m.content.includes(withdrawId)));
  }
  const { problems } = await hub("listProblems", { workspaceId, agentId: operator });
  const unchanged = problems.find(p => p.id === problemId);
  assert.equal(unchanged.status, "in-progress");
  assert.ok(!unchanged.output && !unchanged.completion);
  writeFileSync(join(evidence, name + ".json"), JSON.stringify({ negative, workspaceId, operator, sender, recipient,
    impactId, before: before.status, respondedAt: before.respondedAt, after: after.status, clearedBy: after.clearedBy,
    withdrawId, withdrawn: withdrawn.status, withdrawnBy: withdrawn.withdrawnBy,
    events: events.map(e => [e.type, e.sequence]) }), { mode: 0o600, flag: "wx" });
  console.log(name, "Verified", before.status, "to", after.status, "with assignment still open.");
} finally {
  if (deployed) execFileSync("docker", ["compose", "-p", name, "-f", "docker-compose.yml", "-f", "docker-compose.sandvault.yml",
    "down", "--volumes", "--rmi", "local"], { cwd: repo, stdio: "inherit" });
  rmSync(root, { recursive: true, force: true });
}
