// Run from an operator's terminal. The device-owner dialog is real.
// Use only the throwaway project created below, never an existing impact.
import { trialPin } from "./trial-pin.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setup } from "../workers/host.mjs";

const repo = realpathSync(join(import.meta.dirname, "../.."));
const { bavail, bsize } = statfsSync(tmpdir());
assert.ok(bavail * bsize > 8 * 1024 ** 3, "Insufficient space for a disposable Hub");
const evidence = realpathSync(process.argv[2]);
const negative = process.argv[3] === "--negative-only";
if (!negative) assert.ok(process.stdin.isTTY && process.stdout.isTTY, "Use the operator's own terminal");
const name = "uc-owner-" + randomUUID().slice(0, 10);
for (const key of Object.keys(process.env)) if (/^(?:UNICOMPLEX_|AGENTCAD_)/.test(key)) delete process.env[key];
const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-operator-")));
const cwd = join(root, "test");
const port = createServer().listen(0, "127.0.0.1");
await once(port, "listening");
Object.assign(process.env, {
  COMPOSE_PROJECT_NAME: name, UNICOMPLEX_HUB_IMAGE: name + ":trial",
  UNICOMPLEX_HUB_PORT: String(port.address().port), UNICOMPLEX_HUB_TOKEN_FILE: join(root, "key"),
  UNICOMPLEX_STATE_DIR: join(root, "state"), UNICOMPLEX_REVIEW_KEY_FILE: trialPin,
});
port.close();
await once(port, "close");
try {
  mkdirSync(cwd);
  execFileSync("git", ["init", "-q", "-b", "trial"], { cwd });
  execFileSync("git", ["-c", "user.name=Trial", "-c", "user.email=trial@example.invalid",
    "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-qm", "Fixture"], { cwd });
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
  await act(recipient, "postMessage", { problemId, content: "No real label or user file is involved. Trial response only." });
  await act(recipient, "acknowledgeImpact", { impactId, disposition: "accepted" });
  const read = async () => (await hub("listImpacts", { workspaceId, agentId: operator }))
    .impacts.find(i => i.impactId === impactId);
  const before = await read();
  assert.ok(before.respondedAt && before.status === "pending");
  for (const who of [recipient, operator]) {
    await assert.rejects(act(who, "acknowledgeImpact", { impactId, disposition: "cleared", note: "No proof" }),
      /originating sender/);
  }
  const args = [join(import.meta.dirname, "clear-abandoned.mjs"), cwd, impactId];
  const declined = spawnSync(process.execPath, args, { cwd, encoding: "utf8", stdio: "pipe" });
  assert.ok(declined.status && declined.stderr.includes("verifier operator"));
  assert.deepEqual(await read(), before);
  if (!negative) {
    console.log("Only the verifier operator may clear this disposable response.", { workspaceId, operator, teamRunId, impactId });
    const { createInterface } = await import("node:readline/promises");
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try { await prompt.question("Press Return after independent owner clearance. "); }
    finally { prompt.close(); }
  }
  const after = await read();
  const { events } = await hub("readWorkspaceEvents", { agentId: operator, workspaceId, after: 0, limit: 100 });
  const acknowledgments = events.filter(e => e.type === "impact_acknowledged" && e.data.impactId === impactId);
  assert.equal(acknowledgments.length, negative ? 0 : 1);
  if (!negative) {
    assert.equal(after.clearedBy, operator);
    assert.ok(acknowledgments[0].data.operatorClearance.signature);
    assert.equal(after.status, "acknowledged");
  }
  const { problems } = await hub("listProblems", { workspaceId, agentId: operator });
  assert.equal(problems.find(p => p.id === problemId).status, "in-progress");
  writeFileSync(join(evidence, name + ".json"), JSON.stringify({ negative, workspaceId, operator, sender, recipient,
    impactId, before: before.status, respondedAt: before.respondedAt, after: after.status, clearedBy: after.clearedBy,
    events: events.map(e => [e.type, e.sequence]) }), { mode: 0o600, flag: "wx" });
  console.log(name, "Verified", before.status, "to", after.status, "with assignment still open.");
} finally {
  execFileSync("docker", ["compose", "-p", name, "-f", "docker-compose.yml", "-f", "docker-compose.sandvault.yml",
    "down", "--volumes", "--rmi", "local"], { cwd: repo, stdio: "inherit" });
  rmSync(root, { recursive: true, force: true });
}
