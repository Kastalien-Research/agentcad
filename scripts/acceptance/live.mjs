// Real stdio supervisor, disposable celld Hub, SandVault and native clients.
// Never inherit a project location, a Compose project or any Hub credentials.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { setup } from "../workers/host.mjs";

const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-acceptance-")));
const cwd = join(root, "caption");
const name = "uc-accept-" + randomUUID().slice(0, 10);
const server = createServer();
server.listen(0, "127.0.0.1");
await once(server, "listening");
Object.assign(process.env, {
  COMPOSE_PROJECT_NAME: name, UNICOMPLEX_HUB_IMAGE: name + ":trial",
  UNICOMPLEX_HUB_PORT: String(server.address().port), UNICOMPLEX_HUB_TOKEN_FILE: join(root, "key"),
  UNICOMPLEX_STATE_DIR: join(root, "state"),
});
server.close();
await once(server, "close");

const file = "exhibits/q7z-13.caption";
const text = "Crème brûlée — lot Δ9\n";
const source = "Write " + file + " exactly " + JSON.stringify(text);
const request = join(root, "original");
const spec = { client: "codex", title: "Museum caption", task: source,
  readScopes: ["exhibits"], writeScopes: [file], contractRefs: [] };
const supervisor = join(import.meta.dirname, "../supervisor.mjs");
const client = new Client({ name: "independent-reader", version: "1" });
async function call(name, args = {}, error = false) {
  const reply = await client.callTool({ name, arguments: args }, undefined, { timeout: 300000 });
  assert.equal(!!reply.isError, error, name + " " + reply.content[0].text);
  return error ? null : JSON.parse(reply.content[0].text);
}
let db;
try {
  mkdirSync(join(cwd, "exhibits"), { recursive: true });
  writeFileSync(join(cwd, file), "Placeholder\n");
  writeFileSync(request, source, { mode: 0o600 });
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=trial@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd });
  git("init", "-q", "-b", "fixture");
  git("add", file);
  git("commit", "-qm", "Initial");
  const project = await setup(cwd);
  const direct = spawnSync(process.execPath, [supervisor, "run", cwd], { input: JSON.stringify(spec), encoding: "utf8" });
  assert.equal(direct.status, 1, direct.stderr);
  const held = JSON.parse(direct.stdout);
  assert.equal(held.status, "held");
  assert.equal(held.checkout, undefined);
  assert.equal(held.activity.completedRuns, 0);
  console.log("I05 one-shot held before checkout", held.id);
  const missing = join(root, "unmeasurable");
  writeFileSync(missing, source + "\nConfirm every visitor understood the caption.", { mode: 0o600 });
  const extra = spawnSync(process.execPath, [supervisor, "run", cwd, "--request", missing],
    { input: JSON.stringify(spec), encoding: "utf8" });
  const gap = JSON.parse(extra.stdout);
  assert.equal(gap.status, "held");
  assert.deepEqual(gap.blocked, ["line-2"]);
  console.log("I12 unverified clause", gap.blocked);

  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: [supervisor, "serve", cwd, "--request", request], env: process.env }));
  const { pin, preflight } = await call("managed_outcome");
  assert.equal(preflight, "READY");
  db = new DatabaseSync(join(project.state, "acceptance.sqlite"));
  const manifest = db.prepare("SELECT manifest FROM plans WHERE pin=?").get(pin);
  assert.equal(JSON.parse(manifest.manifest).source, source);
  const controls = db.prepare("SELECT evidence FROM trials WHERE pin=? AND attempt IS NULL ORDER BY rowid")
    .all(pin).map(r => JSON.parse(r.evidence));
  assert.deepEqual(controls.slice(0, 2).map(c => c.actual.slice(1).join("")), [text, text.trimEnd()]);
  assert.deepEqual(controls.map(c => c.observation.value), ["PASS", "FAIL", "FAIL"]);
  assert.ok(controls.every(c => c.weakPassed));
  assert.equal(controls[2].actual.length, controls[0].actual.length);
  console.log("I12 before launch", pin, controls.map(c => c.observation));
  await call("launch_worker", { ...spec, controls, by: "runner" }, true);
  const { id: investigation } = await call("launch_worker", { ...spec, writeScopes: [],
    task: "Read " + file + " via read_source. Return the exact text. Do not change anything." });
  let reader;
  do { reader = await call("worker_status", { id: investigation }); } while (["starting", "running"].includes(reader.status));
  assert.equal(reader.status, "idle", reader.error);
  assert.match(reader.answer, /Placeholder/);
  assert.equal(readFileSync(join(reader.checkout, file), "utf8"), "Placeholder\n");
  assert.deepEqual((await call("review_worker", { id: investigation })).files, []);
  console.log("I05 read-only guest", investigation, reader.activity);
  const { id } = await call("launch_worker", spec);
  let worker;
  do { worker = await call("worker_status", { id }); } while (["starting", "running"].includes(worker.status));
  assert.equal(worker.status, "idle", worker.error);
  assert.equal(worker.guest.sandboxed, true);
  assert.equal(readFileSync(join(worker.checkout, file), "utf8"), text);
  assert.equal(readFileSync(join(cwd, file), "utf8"), "Placeholder\n");
  const attemptClose = (actor, extra = {}) => project.hub("updateProblem", {
    workspaceId: project.workspaceId, agentId: actor, problemId: worker.problemId,
    status: "resolved", intentGeneration: worker.generation, resolution: "unreviewed",
    command: { id: randomUUID(), teamRunId: project.teamRunId }, ...extra,
  });
  for (const status of ["resolved", "closed"]) {
    await assert.rejects(attemptClose(worker.agentId, { status }), /verification hook|completion held/i);
    await assert.rejects(attemptClose(project.agentId, { status }), /assigned owner/i);
    await assert.rejects(attemptClose(worker.agentId, { status, output: { reviewed: true },
      completion: { signed: "{}", signature: "0".repeat(128) } }), /invalid signature/i);
  }
  console.log("Live Hub refused unsigned, foreign and fabricated results.");
  const review = await call("review_worker", { id });
  console.log("Live independent review", review.verification, worker.hookTrace);
  assert.equal(review.verification.approved, true);
  assert.equal(review.qualification.state, "ELIGIBLE");
  const { choices } = await call("rank_outcome");
  assert.equal(choices.length, 1);
  const choice = choices[0];
  assert.equal(choice.candidate.revision, review.head);
  assert.equal(choice.candidate.id, id);
  const { selected } = await call("nominate_outcome", choice);
  assert.deepEqual(selected, choice);
  await call("accept_outcome", choice, true);
  assert.equal(db.prepare("SELECT count(*) AS n FROM acceptances").get().n, 0);
  console.log("I10 nomination without verified Hub assignment refused.");
  // Withhold an actual measurement, not a simulated failed answer.
  assert.equal(db.prepare("DELETE FROM trials WHERE attempt=?").run(choice.candidate.attempt).changes, 1);
  await call("accept_outcome", choice, true);
  const none = await call("rank_outcome");
  assert.deepEqual(none.eligible, []);
  assert.deepEqual(none.outcomes[0].unknown, ["line-1"]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM acceptances").get().n, 0);
  console.log("I07/I09 withdrawn", none);

  await call("review_worker", { id });
  const next = (await call("rank_outcome")).choices[0];
  assert.notEqual(next.candidate.attempt, choice.candidate.attempt);
  assert.equal(next.candidate.revision, review.head);
  await call("nominate_outcome", next);
  await call("finish_worker", { id, head: review.head, resolution: "Reviewed synthetic caption" });
  const { problems } = await project.hub("listProblems", { agentId: project.agentId, workspaceId: project.workspaceId });
  const completed = problems.find(p => p.id === worker.problemId);
  assert.equal(completed.status, "resolved");
  assert.equal(completed.output.attempt, next.candidate.attempt);
  const signed = JSON.parse(completed.completion.signed);
  assert.equal(signed.reviewer, "claude");
  assert.equal(signed.implementer, "codex");
  console.log("Verified reviewed assignment", completed.id, signed.reviewDigest, signed.evidenceDigest);
  await assert.rejects(attemptClose(worker.agentId, { status: "open" }), /immutable/i);
  assert.equal(db.prepare("SELECT count(*) AS n FROM acceptances").get().n, 0);
  const race = await Promise.all([0, 1].map(() =>
    client.callTool({ name: "accept_outcome", arguments: next }, undefined, { timeout: 300000 })));
  assert.equal(race.filter(result => !result.isError).length, 1);
  const receipt = JSON.parse(race.find(result => !result.isError).content[0].text);
  await call("accept_outcome", next, true);
  const saved = db.prepare("SELECT receipt FROM acceptances").all();
  assert.deepEqual(saved.map(r => JSON.parse(r.receipt)), [receipt]);
  assert.deepEqual(receipt.selected, next);
  assert.equal(receipt.actor, project.agentId);
  const proof = JSON.parse(db.prepare("SELECT evidence FROM trials WHERE attempt=?").get(next.candidate.attempt).evidence);
  assert.equal(proof.observation.trial, receipt.evidence[0].trial);
  assert.equal(proof.actual.slice(1).join(""), text);
  console.log("I10/I12 accepted once", JSON.stringify(receipt), worker.guest, worker.activity);
} finally {
  db?.close();
  await client.close();
  execFileSync("docker", ["compose", "-p", name, "-f", "docker-compose.yml", "-f", "docker-compose.sandvault.yml",
    "down", "--volumes", "--rmi", "local"], { stdio: "inherit" });
  rmSync(root, { recursive: true, force: true });
}
