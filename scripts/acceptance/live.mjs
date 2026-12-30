// Real stdio supervisor, disposable celld Hub, SandVault and native clients.
// Never inherit a project location, a Compose project or any Hub credentials.
import { prepareManagedTrial, requireManagedTrial } from "../enforcement/managed-trial.mjs";
import { inspectReview } from "./inspect-review.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { setup } from "../workers/host.mjs";

const { bavail, bsize } = statfsSync(tmpdir());
assert.ok(bavail * bsize > 8 * 1024 ** 3, "Insufficient space for disposable Hub");
for (const key of Object.keys(process.env)) if (/^(?:UNICOMPLEX_|AGENTCAD_)/.test(key)) delete process.env[key];
requireManagedTrial();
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
const readerClient = () => new Client({ name: "independent-reader", version: "1" });
let client = readerClient();
const connect = () => client.connect(new StdioClientTransport({ command: process.execPath,
  args: [supervisor, "serve", cwd, "--request", request], env: process.env }));
async function call(name, args = {}, error = false) {
  const reply = await client.callTool({ name, arguments: args }, undefined, { timeout: 630000 });
  assert.equal(!!reply.isError, error, name + " " + reply.content[0].text);
  return error ? null : JSON.parse(reply.content[0].text);
}
let db;
try {
  mkdirSync(join(cwd, "exhibits"), { recursive: true });
  writeFileSync(join(cwd, file), "Placeholder\n");
  writeFileSync(request, source, { mode: 0o600 });
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=trial@example.invalid",
    "-c", "commit.gpgSign=false", ...args], { cwd });
  git("init", "--template=", "-q", "-b", "fixture");
  git("add", file);
  git("commit", "-qm", "Initial");
  prepareManagedTrial(root, cwd, request);
  const project = await setup(cwd);
  assert.equal(project.managed, true);
  const direct = spawnSync(process.execPath, [supervisor, "run", cwd], { input: JSON.stringify(spec), encoding: "utf8" });
  assert.equal(direct.status, 1, direct.stderr);
  const oneShot = JSON.parse(direct.stdout);
  assert.equal(oneShot.status, "held");
  assert.equal(oneShot.checkout, undefined);
  assert.equal(oneShot.activity.completedRuns, 0);
  console.log("I05 one-shot held before checkout", oneShot.id);
  const missing = join(root, "unmeasurable");
  writeFileSync(missing, source + "\nConfirm every visitor understood the caption.", { mode: 0o600 });
  const extra = spawnSync(process.execPath, [supervisor, "run", cwd, "--request", missing],
    { input: JSON.stringify(spec), encoding: "utf8" });
  const gap = JSON.parse(extra.stdout);
  assert.equal(gap.status, "held");
  assert.deepEqual(gap.blocked, ["line-2"]);
  console.log("I12 unverified clause", gap.blocked);

  await connect();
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
  await call("stop_worker", { id: investigation });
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
  const denied = async (label, selection = next) => {
    await call("accept_outcome", selection, true);
    assert.equal(db.prepare("SELECT count(*) AS n FROM acceptances").get().n, 0);
    console.log("I09 refused", label);
  };
  await denied("changed pin", { ...next, pin: randomUUID() });
  for (const [field, value] of Object.entries({ id: investigation, attempt: choice.candidate.attempt,
    revision: git("rev-parse", "HEAD").toString().trim(), start: next.candidate.start + 1 })) {
    await denied("changed " + field, { ...next, candidate: { ...next.candidate, [field]: value } });
  }
  // Revoke only the disposable supervisor's credential. Restore the same
  // file for the positive case, without disclosing or recreating it.
  const key = join(root, "key");
  renameSync(key, key + ".held");
  try { await denied("revoked host authority"); } finally { renameSync(key + ".held", key); }
  writeFileSync(request, source + "\nRequire another independent observation.");
  try { await denied("amended source"); } finally { writeFileSync(request, source); }
  const row = db.prepare("SELECT * FROM trials WHERE attempt=?").get(next.candidate.attempt);
  const conflict = JSON.parse(row.evidence);
  Object.assign(conflict.observation, { value: "FAIL", reason: "mismatch", trial: randomUUID() });
  const inserted = db.prepare("INSERT INTO trials VALUES (?,?,?)")
    .run(pin, row.attempt, JSON.stringify(conflict));
  try {
    await denied("conflicting unissued final observation");
    assert.deepEqual((await call("managed_outcome")).eligible, []);
  } finally {
    assert.equal(db.prepare("DELETE FROM trials WHERE rowid=?").run(inserted.lastInsertRowid).changes, 1);
  }
  const journal = new DatabaseSync(join(project.state, "direct-use.sqlite"));
  try {
    const original = journal.prepare("SELECT record FROM output_reviews WHERE id=?").get(completed.output.reviewId);
    inspectReview(completed, JSON.parse(original.record), source);
    const replace = journal.prepare("UPDATE output_reviews SET record=? WHERE id=?");
    assert.equal(replace.run("{}", completed.output.reviewId).changes, 1);
    try { await denied("invalidated review"); }
    finally { assert.equal(replace.run(original.record, completed.output.reviewId).changes, 1); }
  } finally { journal.close(); }
  const race = await Promise.all([0, 1].map(() =>
    client.callTool({ name: "accept_outcome", arguments: next }, undefined, { timeout: 630000 })));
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
  await client.close();
  db.close();
  db = new DatabaseSync(join(project.state, "acceptance.sqlite"), { readOnly: true });
  client = readerClient();
  await connect();
  const reopened = await call("managed_outcome");
  assert.notEqual(reopened.pin, pin);
  assert.deepEqual(reopened.eligible, []);
  await call("accept_outcome", next, true);
  assert.deepEqual(db.prepare("SELECT receipt FROM acceptances").all().map(r => JSON.parse(r.receipt)), [receipt]);
  console.log("I09 restarted with a new pin and verified one unchanged acceptance", reopened.pin);
  // A new live worker has a current plan. Invalidate that plan before the
  // durable inbox wakes this worker. No implementation may be resumed.
  const trial = await call("launch_worker", { ...spec, task: "Inspect the placeholder caption. Leave the file unchanged." });
  const status = async () => call("worker_status", { id: trial.id, waitSeconds: 1 });
  let original;
  do { original = await status(); } while (["starting", "running"].includes(original.status));
  assert.equal(original.status, "idle", original.error);
  assert.equal(original.activity.completedRuns, 1);
  assert.equal(readFileSync(join(original.checkout, file), "utf8"), "Placeholder\n");
  writeFileSync(request, "Write revised.txt exactly \"Fresh\"");
  const who = { workspaceId: project.workspaceId, agentId: project.agentId };
  const { impactIds } = await project.hub("recordWorkChange", { ...who, kind: "routing", scopes: [file],
    severity: "blocking", summary: "Source and scope changed. Review the prior measurement.",
    command: { id: randomUUID(), teamRunId: project.teamRunId } });
  const { impacts } = await project.hub("listImpacts", { ...who, targetAgentId: original.agentId });
  const impactId = impacts.find(i => impactIds.includes(i.impactId) && i.targetProblemId === original.problemId)?.impactId;
  assert.ok(impactId);
  const limit = Date.now() + 25000;
  let held;
  do { await delay(500); held = await status(); } while (held.status !== "held" && Date.now() < limit);
  const unchanged = w => {
    assert.equal(w.status, "held", w.error);
    assert.deepEqual(w.activity, original.activity);
    assert.equal(readFileSync(join(w.checkout, file), "utf8"), "Placeholder\n");
  };
  unchanged(held);
  await call("worker_read_impact", { id: trial.id, impactId });
  const reply = await call("worker_reply", { id: trial.id, impactId, content: "The previous request is stale." });
  assert.equal(reply.agentId, project.agentId);
  await call("resume_worker", { id: trial.id, message: "Continue implementing the old request." });
  do { held = await status(); } while (["starting", "running"].includes(held.status));
  unchanged(held);
  await client.close();
  client = readerClient();
  await connect();
  const amended = await call("managed_outcome");
  assert.notEqual(amended.pin, reopened.pin);
  assert.deepEqual(amended.writeScopes, ["revised.txt"]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM trials WHERE pin=? AND attempt IS NULL").get(amended.pin).n, 3);
  await call("resume_worker", { id: trial.id, message: "Implement using the old write scope." });
  do { held = await status(); } while (["starting", "running"].includes(held.status));
  unchanged(held);
  console.log("I05 wake, explicit resume and old scope held with no additional turns", original.session,
    original.activity, impactId, reply.id, amended.pin, amended.writeScopes);
} finally {
  db?.close();
  try { await client.close(); }
  finally {
    try {
      if (process.env.UC_TRIAL_PUBLIC_DESCRIPTOR) execFileSync("docker",
        ["compose", "-p", name, "-f", "docker-compose.yml", "-f", "docker-compose.sandvault.yml",
          "down", "--volumes", "--rmi", "local"], { cwd: join(import.meta.dirname, "../.."), stdio: "inherit" });
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
}
