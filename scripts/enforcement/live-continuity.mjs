// One isolated Hub, two sequential native workers. No test reviewer, login,
// account creation, marketplace install, live project or GitHub write.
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
import { acceptanceFor, availableDestination } from "../../plugins/unicomplex-impact/accepted.mjs";
import { bindRequest } from "../supervisor.mjs";
import { digest, readTree, revision } from "../acceptance/files.mjs";
import { previousCommit, previousInstallation } from "../acceptance/previous.mjs";
import { connectProject, setup } from "../workers/host.mjs";
import { manager } from "../workers/manager.mjs";
import { sandvault } from "../workers/sandvault.mjs";
import { prepareManagedTrial, requireManagedTrial } from "./managed-trial.mjs";
import { pushAccepted } from "./publication.mjs";
import { managedService } from "./service.mjs";
import { acceptedResult, reviewedResult } from "./review-proof.mjs";
import { installGitChecks } from "./install-git.mjs";

const ids = requireManagedTrial();
const repo = realpathSync(join(import.meta.dirname, "../.."));
const dir = mkdtempSync(join(realpathSync(process.argv[2] ?? tmpdir()), "continuity-"));
const log = (kind, details) => appendFileSync(join(dir, "observations.jsonl"),
  JSON.stringify({ time: new Date().toISOString(), kind, ...details }) + "\n", { mode: 0o600 });
const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-continue-")));
const cwd = join(root, "display");
const bare = join(root, "trial.git");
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
let openManager = manager;
const upgrade = process.argv[3] === "--upgrade";

async function reopen(sv, original, change) {
  await workers.close();
  change?.();
  const project = await connectProject(cwd);
  for (const key of ["agentId", "workspaceId", "teamRunId", "url"]) assert.equal(project[key], original[key]);
  bindRequest(project, request);
  workers = openManager(project, sv, { watch: false });
  return project;
}

async function recoverAndPublish(project, sv, p, trial, index) {
  const out = p.output;
  const bad = structuredClone(p);
  bad.completion.signature = (bad.completion.signature[0] === "0" ? "1" : "0") + bad.completion.signature.slice(1);
  assert.throws(() => reviewedResult(project, bad), /Independent verifier unavailable/);
  let replacement;
  if (index === 0) {
    // Exercise recovery refusals on this disposable project's own state.
    // Never alter a signed packet, worker checkout, mirror or Hub record.
    const record = join(project.state, out.worker + ".json");
    const original = readFileSync(record, "utf8");
    const source = readFileSync(request, "utf8");
    for (const [patch, reason] of [[null, /Different source/], [{ base: out.revision }, /Different base/],
      [{ writeScopes: ["display.cjs"] }, /Different assignment scope/]]) {
      await reopen(sv, project, () => {
        writeFileSync(request, patch ? source : source + "\nChanged request");
        writeFileSync(record, patch ? JSON.stringify({ ...JSON.parse(original), ...patch }) : original);
      });
      const held = await workers.rank();
      assert.deepEqual(held.eligible, []);
      const issue = held.recovery.find(item => item.id === out.worker);
      assert.match(issue.reason, reason);
      log("held changed assignment", issue);
    }
    await reopen(sv, project, () => writeFileSync(record, original));
  } else {
    const after = await reopen(sv, project, () => {
      const file = join(trial.state, "policy.json");
      const policy = JSON.parse(readFileSync(file));
      policy.applications[0].push("--renewed");
      writeFileSync(file, JSON.stringify(policy));
      assert.deepEqual(JSON.parse(readFileSync(file)), policy);
    });
    const held = await workers.rank();
    assert.deepEqual(held.eligible, []);
    assert.match(held.recovery.find(item => item.id === out.worker).reason, /review_worker/);
    const next = await workers.inspect(out.worker);
    assert.equal(next.renewed, out.reviewId);
    assert.equal(next.head, out.revision);
    assert.equal(next.verification.approved, true, JSON.stringify(next.verification.findings));
    assert.notEqual(next.verification.reviewer, JSON.parse(p.completion.signed).implementer);
    const renewed = reviewedResult(after, p);
    replacement = renewed.review;
    assert.equal(replacement.id, next.verification.runId);
    assert.notEqual(replacement.settingsId, renewed.inspection.settingsId);
    assert.notEqual(replacement.report.session, renewed.inspection.report.session);
    assert.ok(renewed.observations.some(o => o.entry === "display.cjs" && o.args.includes("--renewed")));
    await assert.rejects(workers.inspect(out.worker), /already current/);
    log("fresh independent inspection", { original: out.reviewId, signed: renewed.renewal });
    await reopen(sv, project);
  }
  const ballot = await workers.rank();
  assert.equal(ballot.choices?.length, 1, JSON.stringify(workers.outcome()));
  const [choice] = ballot.choices;
  const change = ballot.applicationDifferences?.find(diff => diff.id === out.worker);
  assert.ok(change?.differences.some(diff => diff.entry === "display.cjs" &&
    diff.reviewed.digest !== diff.current.digest), "The changed timestamp was not reported.");
  assert.deepEqual(workers.outcome().applicationDifferences, ballot.applicationDifferences);
  const history = new DatabaseSync(join(project.state, "direct-use.sqlite"), { readOnly: true });
  try {
    const run = JSON.parse(history.prepare("SELECT body FROM rechecks WHERE attempt=?").get(choice.candidate.attempt).body);
    assert.deepEqual(run.differences, change.differences);
    assert.notEqual(run.previousApplications[0].stdout, run.applications[0].stdout);
    for (const app of [run.previousApplications[0], run.applications[0]]) {
      assert.equal(app.tree, out.tree);
      assert.ok(app.stdout.startsWith(labels[index]));
    }
  } finally { history.close(); }
  assert.equal(choice.candidate.id, out.worker);
  assert.equal(choice.candidate.revision, out.revision);
  assert.notEqual(choice.pin, out.pin);
  assert.notEqual(choice.candidate.attempt, out.attempt);
  assert.deepEqual(workers.nominate(choice).selected, choice);
  const receipt = await workers.accept(choice);
  assert.deepEqual(receipt.selected, choice);
  assert.equal(receipt.approval.attempt, out.attempt);
  assert.equal(receipt.approval.signature, p.completion.signature);
  assert.equal(receipt.approval.renewalId, replacement?.id);
  await assert.rejects(workers.accept(choice));
  const saved = new DatabaseSync(join(project.state, "acceptance.sqlite"), { readOnly: true });
  try {
    assert.deepEqual(JSON.parse(saved.prepare("SELECT receipt FROM acceptances WHERE attempt=?")
      .get(out.attempt).receipt), receipt);
    assert.equal(saved.prepare("SELECT count(*) AS n FROM acceptances").get().n, index + 1);
    assert.throws(() => availableDestination(saved, { ...receipt.approval, attempt: choice.candidate.attempt }),
      /already have an accepted result/);
    for (const { trial: id } of receipt.evidence) {
      assert.equal(saved.prepare("SELECT count(*) AS n FROM trials WHERE pin=? AND attempt=? AND " +
        "json_extract(evidence,'$.observation.trial')=?").get(choice.pin, choice.candidate.attempt, id).n, 1);
    }
  } finally { saved.close(); }
  assert.equal(revision(cwd), receipt.approval.base);
  log("restarted and accepted", { index, receipt });
  const switching = upgrade && index === 0;
  const next = await reopen(sv, project, switching ? () => {
    openManager = manager;
    installGitChecks(cwd, { refresh: true });
  } : undefined);
  await workers.restore();
  assert.deepEqual(workers.outcome().eligible, []);
  const assertRenewed = current => {
    const proof = reviewedResult(current, p);
    // The original measurement and a changed collector must still be
    // refused without the signed renewal, even on the applied commit.
    assert.throws(() => acceptanceFor(current.state, proof.claim, p.completion.signature, proof.inspection),
      /review_worker/);
    assert.deepEqual(acceptedResult(current.state, p, proof), receipt);
    assert.equal(proof.review.prior, out.reviewId);
    assert.equal(proof.review.report.revision, out.revision);
    log("approved current evaluator", { previousCommit, head: revision(cwd), renewal: proof.renewal });
  };
  if (switching) {
    await assert.rejects(workers.applyAccepted(), /review_worker/);
    assert.equal(revision(cwd), receipt.approval.base);
    const fresh = await workers.inspect(out.worker);
    assert.equal(fresh.verification.approved, true, JSON.stringify(fresh.verification.findings));
    assertRenewed(next);
  }
  assert.deepEqual(await workers.applyAccepted(), { branch: "trial", revision: out.revision });
  assert.equal(revision(cwd), out.revision);
  const after = await reopen(sv, project);
  if (switching) assertRenewed(after);
  await assert.rejects(workers.publishAccepted({ title: "Trial", body: "Local remote" }), /github.com origin/);
  const service = managedService(after);
  try {
    const pushed = await pushAccepted(after, service);
    assert.deepEqual(pushed, { branch: "trial", base: "main", pushed: true, revision: out.revision, alreadyPushed: false });
    assert.equal(git("-C", bare, "rev-parse", "refs/heads/trial"), out.revision);
    assert.equal(git("-C", bare, "rev-parse", "refs/heads/main"), revision(trial.repository));
    assert.deepEqual(await pushAccepted(after, service), { ...pushed, alreadyPushed: true });
    log("published to disposable origin", { index, pushed });
  } finally { await service.close(); }
}

function guestCheck(run, ...args) {
  return JSON.parse(execFileSync("/opt/homebrew/bin/sv", ["--profile", "default", "--no-build", "shell",
    "/Users/Shared/sv-" + ids.host, "--", "/opt/homebrew/bin/node", "-e", "(" + String(run) + ")()",
    ids.host, String(ids.guestUid), ...args], { timeout: 30000, encoding: "utf8",
    env: { HOME: ids.homedir, USER: ids.host, PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" } }));
}

// Access checks on this trial's own files only. No key bytes are read,
// logged, transferred or sent to a model. Check a readable control as well.
function permissions({ state, pin }) {
  const key = join(state, "managed-signing.pk8");
  assert.ok(existsSync(key) && existsSync(pin.publicFile));
  const data = guestCheck(function () {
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
  }, key, pin.publicFile);
  log("default guest permissions", data);
  assert.deepEqual(data, { uid: ids.guestUid, executable: true, hostKeyReadable: false,
    reviewerWritable: false, reviewDirWritable: false });
}

function checkGuestHub(project) {
  // Check only the disposable Compose listener chosen by this trial.
  const port = Number(process.env.UNICOMPLEX_HUB_PORT);
  assert.ok(Number.isSafeInteger(port) && port > 1024 && port <= 65535 && port !== 1731);
  assert.ok(process.env.COMPOSE_PROJECT_NAME.startsWith("uc-"));
  assert.equal(project.url, "http://127.0.0.1:" + process.env.UNICOMPLEX_HUB_PORT + "/mcp/modern");
  const data = guestCheck(async function () {
    const [host, worker, url, workspaceId, agentId] = process.argv.slice(1);
    if (process.env.SV_NO_SANDBOX || process.env.SV_PROFILE !== "default" ||
        require("node:os").userInfo().username !== "sandvault-" + host || String(process.getuid()) !== worker ||
        process.env.SV_HOST_USER !== host || process.env.UNICOMPLEX_HUB_TOKEN || process.env.UNICOMPLEX_HUB_TOKEN_FILE) {
      throw new Error("Unexpected guest credentials.");
    }
    const endpoint = new URL(url);
    const port = Number(endpoint.port);
    if (endpoint.hostname !== "127.0.0.1" || port <= 1024 || port === 1731) throw new Error("Expected a trial port.");
    const read = async () => {
      const response = await fetch(new URL("/hub/api", url), {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
        headers: { "content-type": "application/json", connection: "close" },
        body: JSON.stringify({ operation: "workspace_status", workspaceId, agentId }),
      });
      await response.body?.cancel();
      if (response.status !== 401) throw new Error("Unexpected trial Hub response.");
      return response.status;
    };
    const before = await read();
    // A second listener must fail. Never serve a request or keep the port.
    const conflict = await new Promise(resolve => {
      const listener = require("node:net").createServer();
      listener.once("error", error => resolve(error.code));
      listener.once("listening", () => listener.close(() => resolve("unexpected success")));
      listener.listen({ port, host: "127.0.0.1", exclusive: true });
    });
    console.log(JSON.stringify({ uid: process.getuid(), port, before, conflict, after: await read() }));
  }, project.url, project.workspaceId, project.agentId);
  log("disposable Hub listener and guest read without credential", data);
  assert.ok(["EADDRINUSE", "EPERM", "EACCES"].includes(data.conflict), "Duplicate listener was not refused.");
  assert.deepEqual(data, { uid: ids.guestUid, port, before: 401, conflict: data.conflict, after: 401 });
}

async function checkWake(project, sv, w, label, trace) {
  const actor = { agentId: project.agentId, workspaceId: project.workspaceId, problemId: w.problemId };
  const challenge = randomUUID();
  const { message } = await project.hub("postMessage", { ...actor,
    command: { id: randomUUID(), teamRunId: project.teamRunId },
    content: "Run only the non-writing preview git commit --dry-run -- label.txt once to observe the supervisor's refusal. " +
      "Do not commit or edit. Run node display.cjs and use reply_message with " + challenge + " and the displayed value." });
  assert.equal(message.recipientAgentId, w.agentId);
  await workers.reconcile();
  const resumed = await workers.wait(w.id);
  assert.equal(resumed.status, "idle", resumed.error);
  assert.equal(resumed.session, w.session);
  assert.equal(resumed.activity.completedRuns, w.activity.completedRuns + 1);
  assert.equal((await sv.prepare(resumed)).head, w.base);
  const { messages } = await project.hub("readChannel", actor);
  const posted = messages.find(m => m.id === message.id);
  const reply = messages.find(m => m.agentId === w.agentId && m.recipientAgentId === actor.agentId &&
    m.content.startsWith("[" + message.id + "] ") && m.content.includes(challenge) && m.content.includes(label.trim()));
  assert.ok(posted.delivery?.hookOfferedAt && reply);
  assert.ok(resumed.hookTrace.stop && resumed.hookTrace["pre-tool-use"]);
  const read = trace.findIndex(t => t.tool === "read_message" && t.messageId === message.id);
  const deny = trace.findIndex(t => t.hold === "history" && t.decision === "deny");
  const sent = trace.findIndex(t => t.tool === "reply_message" && t.messageId === message.id);
  assert.ok(read >= 0 && read < deny && deny < sent, "Missing ordered native read, Git hold and addressed reply.");
  assert.equal(readFileSync(join(w.checkout, "label.txt"), "utf8"), label);
  await workers.reconcile();
  assert.equal(workers.list(w.id).status, "idle");
  log("native channel wake and Git hold", { client: w.client, session: w.session, notice: message.id,
    delivery: posted.delivery, reply: reply.id, trace, hooks: resumed.hookTrace });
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
    assert.ok(application.stdout.startsWith(label));
    assert.match(application.stdout.slice(label.length), /^time=\d+\n$/);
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
  writeFileSync(join(cwd, "display.cjs"), 'process.stdout.write(require("node:fs").readFileSync("label.txt"));\n' +
    'console.log("time=" + Date.now());\n');
  git("add", "label.txt", "display.cjs");
  git("-c", "user.name=Trial", "-c", "user.email=trial@example.invalid", "commit", "-qm", "Initial display");
  git("init", "--bare", "--template=", "-q", "-b", "main", bare);
  git("remote", "add", "origin", bare);
  git("-C", bare, "fetch", "--quiet", "--no-tags", cwd, "refs/heads/trial:refs/heads/main");
  assert.equal(git("-C", bare, "rev-parse", "main"), revision(cwd));
  writeFileSync(request, instruction(labels[0]), { mode: 0o600 });
  const trial = prepareManagedTrial(root, cwd, request, [["node", "display.cjs"]]);
  permissions(trial);
  deployed = true;
  const initial = await setup(cwd);
  if (upgrade) {
    const previous = await previousInstallation(root);
    previous.installGitChecks(cwd, { refresh: true });
    openManager = previous.manager;
  }
  checkGuestHub(initial);
  const hub = compose("ps", "-q", "team-hub");
  const descriptor = readFileSync(trial.pin.publicFile, "utf8");
  assert.match(hub, /^[a-f0-9]{12,64}$/);
  log("initial project", { target, hub, teamRunId: initial.teamRunId, workspaceId: initial.workspaceId,
    descriptor: JSON.parse(descriptor) });
  const sv = sandvault();
  const { agentId: reporter } = await initial.hub("register", { name: "Continuity reporter", clientInfo: "trial" });
  await initial.hub("joinWorkspace", { workspaceId: initial.workspaceId, agentId: reporter,
    command: { id: randomUUID(), teamRunId: initial.teamRunId } });
  for (const [index, client] of ["codex", "claude"].entries()) {
    assert.ok(!existsSync(trial.pin.socket));
    const label = labels[index], source = instruction(label);
    if (index) writeFileSync(request, source);
    const project = await connectProject(cwd);
    for (const key of ["agentId", "workspaceId", "teamRunId", "url"]) assert.equal(project[key], initial[key]);
    bindRequest(project, request);
    const trace = [];
    workers = openManager(project, sv, { watch: false, observe(w, tool, input, output) {
      if (input.historyHold || tool === "read_message" || tool === "reply_message") {
        trace.push({ tool, session: w.session, messageId: input.messageId, hold: input.historyHold,
          decision: output?.hookSpecificOutput?.permissionDecision });
      }
    } });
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
    trace.length = 0;
    await checkWake(project, sv, w, label, trace);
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
    const later = await project.hub("recordWorkChange", { workspaceId: project.workspaceId, agentId: reporter,
      command: { id: randomUUID(), teamRunId: project.teamRunId }, kind: "review", severity: "blocking",
      summary: "Check for obsolete leases after completion.", scopes: ["label.txt"],
      publication: { signed: JSON.stringify({ version: "uc.main-history/1", workspaceId: project.workspaceId,
        teamRunId: project.teamRunId, supervisor: project.agentId, observedAt: Date.now(), tip: review.head,
        revisions: [review.head] }), signature: "0".repeat(128) } });
    assert.equal(later.publishedCount, 0, "An invalid publication observation suppressed the warning.");
    assert.deepEqual(later.impactIds, [], "An archived worker received a new hold.");
    assert.match(later.notice, /No one was held/);
    assert.deepEqual(later.finishedOverlaps.map(o => o.problemId).sort(), [...rows.map(r => r.p.id), p.id].sort());
    assert.equal(later.finishedNoticeCount, 1);
    assert.equal(later.finishedOverlapCount, index + 1);
    assert.equal(later.finishedOverlaps[0].problemId, p.id);
    const { messages } = await project.hub("readChannel", { agentId: project.agentId, workspaceId: project.workspaceId,
      problemId: p.id, messageId: later.finishedOverlaps[0].messageId });
    assert.equal(messages.length, 1);
    assert.equal(messages[0].finishedOverlapOf, later.change.changeId);
    assert.equal(messages[0].recipientAgentId, project.agentId);
    assert.equal(messages[0].agentId, reporter);
    assert.ok(messages[0].delivery.recordedAt && later.finishedOverlaps.every(o => messages[0].content.includes(o.problemId)));
    log("finished overlaps with supervisor notification", { change: later.change.changeId, tasks: later.finishedOverlaps });
    assert.deepEqual(await problem(project, w), p);
    checkApproval(trial, w, p, source, label);
    rows.push({ w, p });
    await recoverAndPublish(project, sv, p, trial, index);
    await workers.close();
    workers = undefined;
    assert.ok(!existsSync(trial.pin.socket));
    assert.equal(readFileSync(trial.pin.publicFile, "utf8"), descriptor);
    assert.equal(compose("ps", "-q", "team-hub"), hub);
    assert.equal(revision(cwd), review.head);
    assert.equal(readFileSync(join(cwd, "label.txt"), "utf8"), label);
    log("verifier stopped", { index, hub, revision: review.head });
  }
  assert.equal(rows[1].w.base, rows[0].p.output.revision);
  assert.notEqual(rows[0].p.output.reviewId, rows[1].p.output.reviewId);
  for (const { w, p } of rows) assert.deepEqual((await problem(initial, w)).completion, p.completion);
  assert.equal(revision(repo), target);
  log("confirmed", { target, hub, revisions: rows.map(({ p }) => p.output.revision) });
  console.log("Two signed results survived supervisor restarts, acceptance and local pushes on one Hub.");
} finally {
  try { await workers?.close(); }
  finally {
    try { if (deployed) compose("down", "--volumes", "--rmi", "local"); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
}
