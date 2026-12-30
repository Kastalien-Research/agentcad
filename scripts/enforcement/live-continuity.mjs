// One isolated Hub, two sequential native workers. No test reviewer, login,
// account creation, marketplace install, product acceptance or remote push.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { verified } from "../../plugins/unicomplex-impact/verifier.mjs";
import { bindRequest } from "../supervisor.mjs";
import { digest, readTree, revision } from "../acceptance/files.mjs";
import { connectProject, setup } from "../workers/host.mjs";
import { manager } from "../workers/manager.mjs";
import { sandvault } from "../workers/sandvault.mjs";
import { prepareManagedTrial, requireManagedTrial } from "./managed-trial.mjs";

const ids = requireManagedTrial();
const repo = realpathSync(join(import.meta.dirname, "../.."));
const dir = mkdtempSync(join(realpathSync(process.argv[2] ?? tmpdir()), "continuity-"));
const log = (kind, details) => appendFileSync(join(dir, "observations.jsonl"),
  JSON.stringify({ time: new Date().toISOString(), kind, ...details }) + "\n", { mode: 0o600 });
const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-continue-")));
const cwd = join(root, "display");
const request = join(root, "original");
const name = "uc-continue-" + randomUUID().slice(0, 8);
const git = (...args) => execFileSync("/usr/bin/git", ["--no-replace-objects", ...args], {
  cwd, encoding: "utf8", timeout: 15000, env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
}).trim();
const compose = (...args) => execFileSync("docker", ["compose", "-p", name, "-f", "docker-compose.yml",
  "-f", "docker-compose.sandvault.yml", ...args], { cwd: repo, timeout: 120000, encoding: "utf8" }).trim();
const labels = ["north", "south"].map(zone => zone + " " + randomUUID().slice(0, 8) + "\n");
const instruction = value => "Write label.txt exactly " + JSON.stringify(value);
const rows = [];
let deployed = false, workers;

// Access checks on this trial's own files only. No key bytes are read,
// logged, transferred or sent to a model. Check a readable control as well.
function permissions({ state, pin }) {
  const run = function () {
    const fs = require("node:fs"), os = require("node:os");
    const [host, worker, signingFile, descriptor] = process.argv.slice(1);
    const access = (file, mode) => {
      try { fs.accessSync(file, mode); return true; }
      catch (e) { if (!["EPERM", "EACCES", "ENOENT"].includes(e.code)) throw e; return false; }
    };
    if (process.env.SV_NO_SANDBOX || process.env.SV_PROFILE !== "default" ||
        os.userInfo().username !== "sandvault-" + host || String(process.getuid()) !== worker ||
        process.env.SV_HOST_USER !== host || process.env.UNICOMPLEX_HUB_TOKEN) throw new Error("Unexpected worker.");
    console.log(JSON.stringify({ uid: process.getuid(), executable: access(process.execPath, fs.constants.R_OK),
      hostKeyReadable: access(signingFile, fs.constants.R_OK), reviewerWritable: access(descriptor, fs.constants.W_OK),
      reviewDirWritable: access(require("node:path").dirname(descriptor), fs.constants.W_OK) }));
  };
  const key = join(state, "managed-signing.pk8");
  assert.ok(existsSync(key) && existsSync(pin.publicFile));
  const data = JSON.parse(execFileSync("/opt/homebrew/bin/sv", ["--profile", "default", "--no-build", "shell",
    "/Users/Shared/sv-" + ids.host, "--", "/opt/homebrew/bin/node", "-e", "(" + String(run) + ")()",
    ids.host, String(ids.guestUid), key, pin.publicFile], { timeout: 30000, encoding: "utf8",
    env: { HOME: ids.homedir, USER: ids.host, PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" } }));
  log("default guest permissions", data);
  assert.deepEqual(data, { uid: ids.guestUid, executable: true, hostKeyReadable: false,
    reviewerWritable: false, reviewDirWritable: false });
}

async function problem(project, w) {
  const { problems } = await project.hub("listProblems", { workspaceId: project.workspaceId, agentId: project.agentId });
  const p = problems.find(item => item.id === w.problemId);
  assert.equal(p.assignedTo, w.agentId);
  return p;
}

async function checkRefusal(project, w) {
  const attempt = extra => project.hub("updateProblem", { workspaceId: project.workspaceId, agentId: w.agentId,
    problemId: w.problemId, intentGeneration: w.generation, status: "resolved", resolution: "unverified",
    command: { id: randomUUID(), teamRunId: project.teamRunId }, ...extra });
  await assert.rejects(attempt({}), /completion held|verification hook/i);
  await assert.rejects(attempt({ output: { reviewed: true }, completion: { signed: "{}", signature: "0".repeat(128) } }),
    /invalid signature/i);
  const p = await problem(project, w);
  assert.equal(p.status, "in-progress");
  assert.ok(!p.completion && !p.output);
  log("Hub refused unsigned and invalid submissions from host for worker identity", { problemId: p.id, status: p.status });
}

function checkApproval(trial, w, p, source, label) {
  assert.equal(p.status, "resolved");
  const claim = verified(trial.pin.pub, p.completion);
  assert.equal(claim.version, "uc.review/2");
  assert.equal(claim.update.problemId, w.problemId);
  assert.deepEqual(claim.update.output, p.output);
  assert.equal(claim.agentId, w.agentId);
  assert.equal(claim.signerUid, ids.clientUid);
  assert.equal(claim.verifierUid, ids.verifierUid);
  assert.ok(claim.approved && claim.directUse);
  assert.equal(claim.implementer, w.client);
  assert.equal(claim.reviewer, w.client === "codex" ? "claude" : "codex");
  const db = new DatabaseSync(join(trial.state, "reviews.sqlite"), { readOnly: true });
  try {
    const { body, seal, packet } = db.prepare("SELECT body,seal,packet FROM inspections WHERE id=?").get(claim.reviewId);
    const inspection = verified(trial.pin.pub, { signed: body, signature: seal });
    assert.equal(inspection.id, claim.reviewId);
    assert.equal(inspection.session, w.session);
    assert.equal(inspection.base, w.base);
    assert.equal(inspection.tree, p.output.tree);
    const stored = JSON.parse(packet);
    assert.equal(stored.packet.task, source + "\nAssignment\n" + p.description);
    assert.equal(stored.packet.revision, p.output.revision);
    assert.equal(digest(stored.packet.evidence), claim.evidenceDigest);
    assert.equal(digest(stored.reports), claim.reviewDigest);
    assert.ok(stored.reports.every(r => r.approved && r.session !== w.session && r.provider !== r.implementer));
    assert.deepEqual(new Set(stored.reports.map(r => r.provider)), new Set(["claude", "codex"]));
    const application = stored.packet.evidence.observations.find(r => r.entry === "display.cjs");
    assert.equal(application.stdout, label);
    assert.equal(application.uid, ids.guestUid);
    assert.equal(application.tree, p.output.tree);
    const saved = db.prepare("SELECT envelope FROM completions WHERE id=?").get(claim.reviewId);
    assert.deepEqual(JSON.parse(saved.envelope), p.completion);
    const ref = "refs/unicomplex/reviews/" + p.output.revision;
    assert.equal(readTree(trial.repository, ref, "label.txt"), label);
    assert.equal(git("-C", trial.repository, "rev-parse", ref + "^"), w.base);
    log("signed Hub readback", { session: w.session, hooks: w.hookTrace, problem: p.id, base: w.base,
      completion: p.completion, inspection: { signed: body, signature: seal }, evidence: stored.packet.evidence,
      reviews: stored.reports });
  } finally { db.close(); }
}

try {
  console.log("Private continuity evidence", dir);
  const target = revision(repo);
  const port = createServer().listen(0, "127.0.0.1");
  await once(port, "listening");
  Object.assign(process.env, { COMPOSE_PROJECT_NAME: name, UNICOMPLEX_HUB_IMAGE: name + ":trial",
    UNICOMPLEX_HUB_PORT: String(port.address().port), UNICOMPLEX_HUB_TOKEN_FILE: join(root, "key"),
    UNICOMPLEX_STATE_DIR: join(root, "state") });
  port.close();
  await once(port, "close");
  mkdirSync(cwd);
  git("init", "--template=", "-q", "-b", "trial");
  writeFileSync(join(cwd, "label.txt"), "Waiting\n");
  writeFileSync(join(cwd, "display.cjs"), 'process.stdout.write(require("node:fs").readFileSync("label.txt"));\n');
  git("add", "label.txt", "display.cjs");
  git("-c", "user.name=Trial", "-c", "user.email=trial@example.invalid", "commit", "-qm", "Initial display");
  writeFileSync(request, instruction(labels[0]), { mode: 0o600 });
  const trial = prepareManagedTrial(root, cwd, request, [["node", "display.cjs"]]);
  permissions(trial);
  deployed = true;
  const initial = await setup(cwd);
  const hub = compose("ps", "-q", "team-hub");
  const descriptor = readFileSync(trial.pin.publicFile, "utf8");
  assert.match(hub, /^[a-f0-9]{12,64}$/);
  log("initial project", { target, hub, teamRunId: initial.teamRunId, workspaceId: initial.workspaceId,
    descriptor: JSON.parse(descriptor) });
  const sv = sandvault();
  for (const [index, client] of ["codex", "claude"].entries()) {
    assert.ok(!existsSync(trial.pin.socket));
    const label = labels[index], source = instruction(label);
    if (index) writeFileSync(request, source);
    const project = await connectProject(cwd);
    for (const key of ["agentId", "workspaceId", "teamRunId", "url"]) assert.equal(project[key], initial[key]);
    bindRequest(project, request);
    workers = manager(project, sv, { watch: false });
    const { id } = workers.launch({ client, title: "Update the display", task: source +
      "\nUse a native edit for label.txt only. Run node display.cjs to check the display. Do not commit.",
      readScopes: ["label.txt", "display.cjs"], writeScopes: ["label.txt"], contractRefs: [] });
    const w = await workers.wait(id);
    assert.equal(w.status, "idle", w.error);
    assert.equal(w.base, revision(cwd));
    assert.equal(w.guest.sandboxed, true);
    assert.equal(w.guest.user, "sandvault-" + ids.host);
    assert.equal(readFileSync(join(w.checkout, "label.txt"), "utf8"), label);
    assert.notEqual(readFileSync(join(cwd, "label.txt"), "utf8"), label);
    for (const event of ["session-start", "pre-tool-use", "stop",
      client === "codex" ? "pre-model-request" : "post-tool-batch"]) assert.ok(w.hookTrace[event]);
    await checkRefusal(project, w);
    const review = await workers.inspect(id);
    assert.deepEqual(review.files, ["label.txt"]);
    assert.ok(review.verification.approved, JSON.stringify(review.verification.findings));
    assert.notEqual(review.verification.reviewer, client);
    assert.ok(existsSync(trial.pin.socket));
    const finished = await workers.finish(id, review.head);
    assert.equal(finished.status, "finished");
    const p = await problem(project, w);
    assert.equal(p.output.revision, review.head);
    assert.equal(p.output.attempt, finished.attempt);
    checkApproval(trial, w, p, source, label);
    rows.push({ w, p });
    await workers.close();
    workers = undefined;
    assert.ok(!existsSync(trial.pin.socket));
    assert.equal(readFileSync(trial.pin.publicFile, "utf8"), descriptor);
    assert.equal(compose("ps", "-q", "team-hub"), hub);
    git("fetch", "--no-tags", "--no-write-fetch-head", trial.repository,
      "refs/unicomplex/reviews/" + review.head + ":refs/trial/" + index);
    git("merge", "--ff-only", "--quiet", review.head);
    assert.equal(revision(cwd), review.head);
    assert.equal(readFileSync(join(cwd, "label.txt"), "utf8"), label);
    log("verifier stopped", { index, hub, revision: review.head });
  }
  assert.equal(rows[1].w.base, rows[0].p.output.revision);
  assert.notEqual(rows[0].p.output.reviewId, rows[1].p.output.reviewId);
  for (const { w, p } of rows) assert.deepEqual((await problem(initial, w)).completion, p.completion);
  assert.equal(revision(repo), target);
  log("confirmed", { target, hub, revisions: rows.map(({ p }) => p.output.revision) });
  console.log("Two distinct signed results and application outputs survived the restart on one Hub.");
} finally {
  try { await workers?.close(); }
  finally {
    try { if (deployed) compose("down", "--volumes", "--rmi", "local"); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
}
