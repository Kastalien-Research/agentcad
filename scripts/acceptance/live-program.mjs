// Direct use only. Requires two existing, signed-in vaults. No substitute
// clients, test signatures, account creation, live enrollment or GitHub push.
// node scripts/acceptance/live-program.mjs [private evidence directory] [--packages]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { verified } from "../../plugins/unicomplex-impact/verifier.mjs";
import { prepareManagedTrial, requireManagedTrial } from "../enforcement/managed-trial.mjs";
import { application, build, program, writeProject } from "../enforcement/package-project.mjs";
import { trialPackages } from "../enforcement/package-trial.mjs";
import { pushAccepted } from "../enforcement/publication.mjs";
import { managedService } from "../enforcement/service.mjs";
import { bindRequest } from "../supervisor.mjs";
import { connectProject, setup } from "../workers/host.mjs";
import { digest, revision } from "./files.mjs";
import { inspectReview } from "./inspect-review.mjs";

const packages = process.argv.at(-1) === "--packages";
const [evidence, ...extra] = process.argv.slice(2, packages ? -1 : undefined);
assert.ok(!extra.length && !evidence?.startsWith("--"));
const ids = requireManagedTrial();
const repo = realpathSync(join(import.meta.dirname, "../.."));
const target = revision(repo);
const output = mkdtempSync(join(realpathSync(evidence ?? tmpdir()), "program-"));
const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-program-")));
const cwd = join(root, "commands"), original = join(root, "original");
const name = "uc-program-" + randomUUID().slice(0, 8);
const log = (kind, data) => appendFileSync(join(output, "observations.jsonl"),
  JSON.stringify({ at: new Date().toISOString(), kind, data }) + "\n", { mode: 0o600 });
const git = (...args) => execFileSync("/usr/bin/git", ["--no-replace-objects", ...args], { cwd,
  env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, timeout: 15000 });
let client, trial, project, db, reviews, started = false;

async function call(tool, args = {}, refuse = false) {
  const reply = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 900000 });
  const text = reply.content[0].text;
  if (reply.isError) {
    log("refused", { tool, message: text.slice(0, 600) });
    assert.ok(refuse, tool + " failed. " + text.slice(0, 600));
    return text;
  }
  assert.ok(!refuse, tool + " unexpectedly succeeded");
  return JSON.parse(text);
}
async function disconnect() {
  if (!client) return;
  await client.close();
  client = undefined;
  for (let i = 0; i < 80 && existsSync(trial.pin.socket); ++i) await delay(125);
  assert.ok(!existsSync(trial.pin.socket), "Previous verifier is still running.");
}
async function open(source) {
  await disconnect();
  writeFileSync(original, source, { mode: 0o600 });
  client = new Client({ name: "program-observer", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, env: process.env,
    args: [join(repo, "scripts/supervisor.mjs"), "serve", cwd, "--request", original] }));
  const result = await call("managed_outcome");
  log("initial outcome", { source, result });
  return result;
}
const edits = (path, text) => [{ path, text }];
const greeting = "Running node greet.mjs prints hello";
const greet = { id: "line-1", method: "program", argv: ["node", "greet.mjs"], scope: ["greet.mjs"],
  expected: "hello\n", nearMissOutput: "jello\n", weak: "nonempty-stdout",
  positive: edits("greet.mjs", 'console.log("hello");\n'), nearMiss: edits("greet.mjs", 'console.log("jello");\n') };
const records = (pin, attempt = null) => db.prepare("SELECT evidence FROM trials WHERE pin=? AND attempt IS ? ORDER BY rowid")
  .all(pin, attempt).map(row => JSON.parse(row.evidence));
const empty = () => assert.equal(db.prepare("SELECT count(*) AS n FROM acceptances").get().n, 0);

function inspectPlan(source, result, checks) {
  assert.equal(result.preflight, "READY", JSON.stringify(result.gaps));
  assert.equal(result.coverage.state, "approved");
  const plan = db.prepare("SELECT * FROM plans WHERE pin=?").get(result.pin);
  const manifest = JSON.parse(plan.manifest);
  const envelope = JSON.parse(db.prepare("SELECT envelope FROM plan_reviews WHERE pin=?").get(result.pin).envelope);
  const review = verified(trial.pin.pub, envelope);
  const controls = records(result.pin);
  assert.equal(review.version, "uc.coverage/1");
  assert.ok(review.approved && !review.directUse && !review.update);
  assert.equal(review.pin, result.pin);
  assert.equal(review.manifestId, digest(manifest));
  assert.equal(review.controlsId, digest(controls));
  assert.equal(review.sourceId, digest(source));
  assert.equal(review.base, revision(cwd));
  assert.equal(review.supervisor, project.agentId);
  assert.deepEqual(manifest.proposal, checks);
  assert.deepEqual(new Set(review.reviews.map(r => r.provider)), new Set(["claude", "codex"]));
  for (const r of review.reviews) {
    assert.notEqual(r.provider, r.implementer);
    assert.equal(r.revision, review.manifestId);
    assert.deepEqual(new Set(r.results.map(a => a.criterion)), new Set(["coverage", "contrast"]));
    assert.ok(r.session && r.results.every(a => a.rating === "strong" && a.quote.trim()));
  }
  assert.equal(controls.length, 2 * checks.length);
  assert.equal(new Set(controls.map(c => c.observation.trial)).size, controls.length);
  for (const [index, check] of manifest.checks.entries()) {
    if (packages) assert.deepEqual(check.environment, trialPackages(ids, trial).environment);
    const pair = controls.filter(c => c.check === check.id);
    assert.deepEqual(pair.map(c => c.actual), [check.expected, check.negative]);
    assert.deepEqual(pair.map(c => c.observation.value), ["PASS", "FAIL"]);
    assert.deepEqual(pair.map(c => c.observation.reason), [null, "mismatch"]);
    assert.notEqual(pair[0].wire.inputId, pair[1].wire.inputId);
    for (const row of pair) {
      assert.equal(row.wire.uid, ids.guestUid);
      assert.equal(row.wire.exit, checks[index].expectedExit ?? 0);
      assert.deepEqual(row.wire.argv, checks[index].argv);
      assert.deepEqual(row.wire.environment, check.environment);
      if (packages) assert.match(row.wire.sourceId, /^[a-f0-9]{64}$/);
      assert.ok(row.weakPassed && row.observation.basis === "external");
    }
  }
  empty();
  log("saved plan and independent judgment", { manifest, controls, envelope });
  return review;
}

function inspectIsolation() {
  // Check access only to the disposable project's files. Never read a key.
  function probe() {
    const fs = require("node:fs"), os = require("node:os");
    const [host, uid, ...files] = process.argv.slice(1);
    if (process.env.SV_PROFILE !== "default" || process.env.SV_NO_SANDBOX || process.env.SV_HOST_USER !== host ||
        os.userInfo().username !== "sandvault-" + host || String(process.getuid()) !== uid) throw new Error("Wrong guest.");
    fs.accessSync(process.execPath, fs.constants.R_OK);
    const access = (file, mode) => {
      try { fs.accessSync(file, mode); return true; }
      catch (error) { if (!["EACCES", "EPERM", "ENOENT"].includes(error.code)) throw error; return false; }
    };
    console.log(JSON.stringify(files.map(file => [access(file, fs.constants.R_OK), access(file, fs.constants.W_OK)])));
  }
  const files = [join(project.state, "acceptance.sqlite"), original, join(trial.state, "policy.json")];
  assert.ok(files.every(file => existsSync(file)));
  const result = JSON.parse(execFileSync("/opt/homebrew/bin/sv", ["--profile", "default", "--no-build",
    "shell", "/Users/Shared/sv-" + ids.host, "--", "/opt/homebrew/bin/node", "-e", "(" + probe + ")()",
    ids.host, String(ids.guestUid), ...files], { encoding: "utf8", timeout: 30000,
    env: { HOME: ids.homedir, USER: ids.host, PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" } }));
  assert.deepEqual(result, files.map(() => [false, false]));
  log("worker read and write access to plan, request and policy", result);
}

async function exerciseControls(initial) {
  let { pin } = initial;
  assert.equal(initial.preflight, "HOLD");
  assert.equal(initial.gaps[0].text, greeting);
  for (const argv of [["node", "--eval", "greet.mjs"], ["node", "other.mjs"]]) {
    const args = { pin, checks: [{ ...greet, argv }] };
    if (argv[1].startsWith("-")) await call("propose_checks", args, true);
    else {
      const result = await call("propose_checks", args);
      assert.equal(result.preflight, "HOLD");
      assert.deepEqual(records(result.pin), []);
      pin = result.pin;
    }
  }
  for (const [label, patch] of [
    ["both pass", { nearMiss: edits("greet.mjs", 'console.log("hello")\n') }],
    ["both fail", { positive: edits("greet.mjs", 'console.log("wrong")\n') }],
    ["crash", { nearMiss: edits("greet.mjs", 'throw new Error("crash");\n') }],
    ["timeout", { nearMiss: edits("greet.mjs", "setTimeout(() => {}, 60000);\n") }],
  ]) {
    const result = await call("propose_checks", { pin, checks: [{ ...greet, ...patch }] });
    assert.notEqual(result.pin, pin);
    pin = result.pin;
    assert.equal(result.preflight, "HOLD");
    assert.equal(records(pin).length, 2);
    assert.equal(db.prepare("SELECT * FROM plan_reviews WHERE pin=?").get(pin), undefined);
    if (label === "crash") assert.equal(records(pin)[1].observation.value, "ERROR");
    if (label === "timeout") assert.equal(records(pin)[1].observation.value, "TIMEOUT");
    assert.deepEqual((await call("rank_outcome")).eligible, []);
    empty();
    log(label, { result, records: records(pin) });
  }
  const ready = await call("propose_checks", { pin, checks: [greet] });
  inspectPlan(greeting, ready, [greet]);
  inspectIsolation();
  const held = await call("propose_checks", { pin: ready.pin, checks: [{ ...greet, expected: "different\n" }] });
  assert.equal(held.preflight, "HOLD");
  assert.notEqual(held.pin, ready.pin);
  await call("propose_checks", { pin: ready.pin, checks: [greet] }, true);
  assert.deepEqual((await call("worker_status", { waitSeconds: 0 })), []);
  empty();
}

async function repairObservation() {
  const source = "GET /health returns 200";
  const initial = await open(source);
  const command = { ...greet, expected: "200\n", nearMissOutput: "503\n",
    positive: edits("greet.mjs", "console.log(200);\n"), nearMiss: edits("greet.mjs", "console.log(200)\n") };
  const failed = await call("propose_checks", { pin: initial.pin, checks: [command] });
  assert.equal(failed.preflight, "HOLD");
  const rejected = records(failed.pin);
  assert.deepEqual(rejected.map(row => row.actual[1]), ["200\n", "200\n"]);
  const status = { id: "line-1", method: "http-status", path: "routes.json", weak: "response",
    positive: "200", nearMiss: "503" };
  const repaired = await call("propose_checks", { pin: failed.pin, checks: [status] });
  assert.notEqual(repaired.pin, failed.pin);
  assert.equal(repaired.preflight, "READY", JSON.stringify(repaired.gaps));
  assert.deepEqual(repaired.writeScopes, ["routes.json"]);
  const restarted = await open(source);
  assert.equal(restarted.preflight, "READY");
  assert.notEqual(repaired.pin, restarted.pin);
  const refused = await call("propose_checks", { pin: restarted.pin, checks: [command] }, true);
  assert.match(refused, /HTTP observation/);
  assert.equal((await call("managed_outcome")).pin, restarted.pin);
  for (const pin of [repaired.pin, restarted.pin]) {
    assert.deepEqual(records(pin).map(row => row.wire.status), [200, 404, 503]);
  }
  assert.deepEqual(records(failed.pin), rejected);
  assert.deepEqual(await call("worker_status", { waitSeconds: 0 }), []);
  empty();
  log("command proposal repaired with an independently observed HTTP response", {
    rejected, repaired: records(repaired.pin), restarted: records(restarted.pin),
  });
}

// Different command, inputs and output generated for this trial. No trace
// of the private examples is put in the assignment or delivered to a worker.
const sample = randomInt(11, 1000);
const desired = "receipt-" + sample;
const task = packages ? "After a TypeScript build, node dist/index.js must print exactly " +
  JSON.stringify(desired + "\n") + " to stdout and exit 0." : [
  "Add --json to node report.mjs. With a config.json file containing {\"limit\":" + sample +
    "} print exactly " + JSON.stringify('{"limit":' + sample + '}\n') + " to stdout and exit 0.",
  'When config.json is missing, node report.mjs --json must print exactly ' +
    JSON.stringify('{"limit":10}\n') + " to stdout and exit 0.",
  'If config.json contains just the character { then node report.mjs --json must exit 2, leave stdout empty and write ' +
    JSON.stringify("Invalid config.json\n") + " to stderr.",
].join("\n");
const path = packages ? "index.ts" : "report.mjs";
const reference = 'import { existsSync, readFileSync } from "node:fs";\n' +
  'const json = process.argv.includes("--json");\n' +
  'try {\n  const limit = existsSync("config.json") ? JSON.parse(readFileSync("config.json", "utf8")).limit : 10;\n' +
  '  console.log(json ? JSON.stringify({ limit }) : limit);\n' +
  '} catch { console.error("Invalid config.json"); process.exitCode = 2; }\n';
const common = { method: "program", argv: ["node", path, "--json"], scope: [path],
  positive: edits(path, reference), weak: "nonempty-stdout" };
const cases = packages ? [{ id: "line-1", method: "program", argv: application, scope: [path],
  expected: desired + "\n", nearMissOutput: "reciept-" + sample + "\n", weak: "nonempty-stdout",
  positive: edits(path, program(desired)), nearMiss: [] }] : [
  { ...common, id: "line-1", inputs: edits("config.json", JSON.stringify({ limit: sample })),
    expected: JSON.stringify({ limit: sample }) + "\n", nearMissOutput: sample + "\n",
    nearMiss: [] },
  { ...common, id: "line-2", absent: ["config.json"],
    expected: '{"limit":10}\n', nearMissOutput: '{"limit":0}\n',
    nearMiss: edits(path, reference.replace(": 10;", ": 0;")) },
  { ...common, id: "line-3", inputs: edits("config.json", "{"), weak: "exit-code",
    expectedExit: 2, expected: "", nearMissOutput: "", expectedStderr: "Invalid config.json\n",
    nearMissStderr: "Invalid input\n", nearMiss: edits(path, reference.replace("Invalid config.json", "Invalid input")) },
];
async function invalidReportExamples(pin) {
  for (const invalid of [cases[2].nearMiss[0].text.replace("exitCode = 2", "exitCode = 1"),
    'import { chmodSync, writeFileSync } from "node:fs";\n' +
    'chmodSync("config.json", 0o600); writeFileSync("config.json", "{");\n' + cases[2].nearMiss[0].text]) {
    const checks = [...cases.slice(0, 2), { ...cases[2], nearMiss: edits(path, invalid) }];
    const result = await call("propose_checks", { pin, checks });
    assert.equal(result.preflight, "HOLD");
    pin = result.pin;
    const last = records(pin).at(-1);
    assert.equal(last.check, "line-3");
    assert.equal(last.observation.value, "ERROR");
    empty();
    log("held invalid example", { result, last });
  }
  return pin;
}

async function packageExamples(pin, files) {
  const example = cases[0];
  for (const [name, text, code] of [
    ["package-lock.json", files["package-lock.json"] + "\n", "DEPENDENCY_CHANGE"],
    ["package.json", JSON.stringify({ ...JSON.parse(files["package.json"]), dependencies: {} }), "DEPENDENCY_CHANGE"],
    ["index.ts", "const n: number = 'invalid';", "BUILD_FAILED"],
  ]) {
    const checks = [{ ...example, scope: [...new Set([path, name])], nearMiss: edits(name, text) }];
    const result = await call("propose_checks", { pin, checks });
    pin = result.pin;
    assert.equal(result.preflight, "HOLD");
    const [positive, invalid] = records(pin);
    assert.equal(positive.observation.value, "PASS");
    assert.equal(invalid.observation.value, "ERROR");
    assert.equal(invalid.wire.error, code);
    assert.match(result.gaps[0].reason, code === "DEPENDENCY_CHANGE" ? /lockfile or dependency list/ : /build failed/);
    if (code === "BUILD_FAILED") {
      assert.match(result.gaps[0].reason, /proposed example.*Untrusted compiler diagnostic TS2322/);
      assert.equal(invalid.wire.compiler.number, 2322);
    }
    assert.equal(db.prepare("SELECT * FROM plan_reviews WHERE pin=?").get(pin), undefined);
    empty();
    log("held package example", { result, invalid });
  }
  return pin;
}
async function exerciseResult(files, prior) {
  const initial = prior ?? await open(task);
  assert.equal(initial.preflight, "HOLD");
  assert.deepEqual(initial.gaps.map(g => g.text), task.split("\n"));
  const approved = packages ? application : ["node", path];
  assert.ok(initial.applications.some(args => JSON.stringify(args) === JSON.stringify(approved)));
  assert.ok(!initial.applications.some(args => args.includes("--json")));
  const pin = packages ? await packageExamples(initial.pin, files) : await invalidReportExamples(initial.pin);
  const ready = await call("propose_checks", { pin, checks: cases });
  const coverage = inspectPlan(task, ready, cases);
  assert.deepEqual(ready.writeScopes, [path]);
  const retained = packages && trialPackages(ids, trial);
  if (packages) {
    inspectIsolation();
    log("package access", { environment: retained.environment, access: retained.access() });
  }
  const { id } = await call("launch_worker", { client: "codex",
    title: packages ? "Correct the compiled receipt" : "Make the report command handle JSON",
    task: task + "\nOnly edit " + path + ". Use a native edit. Exercise the command. Do not commit." +
      (packages ? " Keep the zod validation. Use the supplied dependencies. Run npm run build, then node dist/index.js." : ""),
    readScopes: packages ? Object.keys(files) : [path], writeScopes: [path], contractRefs: [] });
  let worker;
  do { worker = await call("worker_status", { id }); } while (["starting", "running"].includes(worker.status));
  assert.equal(worker.status, "idle", worker.error);
  assert.equal(worker.pin, ready.pin);
  assert.equal(worker.guest.user, "sandvault-" + ids.host);
  assert.ok(worker.guest.sandboxed && worker.session && worker.activity.completedRuns);
  for (const event of ["session-start", "pre-tool-use", "pre-model-request", "stop"]) assert.ok(worker.hookTrace[event]);
  const start = db.prepare("SELECT * FROM implementation_starts WHERE pin=?").get(ready.pin);
  assert.equal(start.worker, id);
  assert.equal(start.inventoryId, digest(db.prepare("SELECT inventory FROM plans WHERE pin=?").get(ready.pin).inventory));
  assert.equal(db.prepare("SELECT count(*) AS n FROM attempts WHERE pin=?").get(ready.pin).n, 0);
  log("writer startup recorded before the first measurement", start);
  await call("propose_checks", { pin: ready.pin, checks: cases }, true);
  const review = await call("review_worker", { id });
  assert.equal(review.qualification.state, "ELIGIBLE");
  assert.equal(review.verification.approved, true, JSON.stringify(review.verification.findings));
  assert.equal(review.verification.reviewer, "claude");
  const record = JSON.parse(reviews.prepare("SELECT record FROM output_reviews WHERE id=?")
    .get(review.verification.runId).record);
  assert.ok(!coverage.reviews.some(r => r.session === record.report.session || r.runId === record.report.runId));
  const ballot = await call("rank_outcome");
  assert.equal(ballot.choices.length, 1);
  const [choice] = ballot.choices;
  assert.equal(choice.candidate.revision, review.head);
  assert.equal(choice.candidate.id, id);
  const results = records(ready.pin, choice.candidate.attempt);
  assert.deepEqual(results.map(r => r.wire.exit), cases.map(c => c.expectedExit ?? 0));
  if (packages) {
    retained.verify();
    assert.deepEqual(results[0].wire.environment, retained.environment);
    assert.match(results[0].wire.sourceId, /^[a-f0-9]{64}$/);
    assert.ok(!existsSync(join(worker.checkout, "node_modules")));
  }
  assert.deepEqual(results.map(r => r.actual.slice(1)), cases.map(c =>
    c.expectedStderr ? [c.expected, c.expectedStderr] : [c.expected]));
  assert.ok(results.every(r => r.wire.uid === ids.guestUid && r.observation.value === "PASS" &&
    r.observation.seq > choice.candidate.start));
  assert.deepEqual((await call("nominate_outcome", choice)).selected, choice);
  assert.equal((await call("finish_worker", { id, head: review.head })).status, "finished");
  empty();
  const { problems } = await project.hub("listProblems", { workspaceId: project.workspaceId, agentId: project.agentId });
  const problem = problems.find(p => p.id === worker.problemId);
  assert.equal(problem.status, "resolved");
  inspectReview(problem, record, task);
  log("actual native run and separate review", { id, session: worker.session, hooks: worker.hookTrace,
    results, record, completion: problem.completion });

  const restarted = await open(task);
  const next = inspectPlan(task, restarted, cases);
  assert.notEqual(next.pin, ready.pin);
  assert.equal(next.manifestId, coverage.manifestId);
  assert.notEqual(next.controlsId, coverage.controlsId);
  assert.ok(next.reviews.every(r => !coverage.reviews.some(previous => r.session === previous.session)));
  assert.equal(restarted.eligible.length, 1, JSON.stringify(restarted.recovery));
  await call("accept_outcome", choice, true);
  const [fresh] = (await call("rank_outcome")).choices;
  assert.equal(fresh.candidate.id, id);
  assert.equal(fresh.candidate.revision, review.head);
  assert.notEqual(fresh.candidate.attempt, choice.candidate.attempt);
  assert.deepEqual((await call("nominate_outcome", fresh)).selected, fresh);
  const receipt = await call("accept_outcome", fresh);
  assert.deepEqual(receipt.selected, fresh);
  assert.equal(receipt.approval.pin, ready.pin);
  assert.equal(receipt.approval.attempt, choice.candidate.attempt);
  assert.equal(receipt.approval.signature, problem.completion.signature);
  assert.deepEqual(db.prepare("SELECT receipt FROM acceptances").all().map(r => JSON.parse(r.receipt)), [receipt]);
  assert.equal(revision(cwd), worker.base);
  assert.deepEqual(await call("apply_accepted"), { branch: "trial", revision: review.head });
  assert.equal(revision(cwd), review.head);
  assert.equal(readFileSync(join(cwd, path), "utf8"), readFileSync(join(worker.checkout, path), "utf8"));
  if (packages) {
    retained.verify();
    assert.deepEqual(records(restarted.pin, fresh.candidate.attempt)[0].wire.environment, retained.environment);
    assert.equal(git("diff", "--name-only", worker.base, review.head).toString().trim(), path);
    for (const file of ["dist", "node_modules", "lifecycle-ran"]) assert.ok(!existsSync(join(cwd, file)));
  }
  log("accepted after restart and applied locally", { receipt, head: revision(cwd) });

  // The first near miss is the unedited original command. It no longer
  // exists at HEAD. Publication needs fresh controls on its actual parent.
  const applied = await open(task);
  assert.equal(applied.preflight, "HOLD");
  assert.deepEqual(applied.writeScopes, []);
  assert.match(applied.gaps[0].reason, /publication only/);
  assert.deepEqual((await call("rank_outcome")).eligible, []);
  const first = cases[0];
  const easier = { ...first, positive: first.nearMiss, nearMiss: first.positive,
    expected: first.nearMissOutput, nearMissOutput: first.expected };
  const earlier = db.prepare("SELECT manifest FROM plans WHERE source=? AND inventory IS NOT NULL ORDER BY rowid LIMIT 1")
    .get(digest(task));
  const failed = JSON.parse(earlier.manifest).proposal;
  assert.notDeepEqual(failed, cases);
  for (const checks of [[easier, ...cases.slice(1)], failed]) {
    const refusal = await call("propose_checks", { pin: applied.pin, checks }, true);
    assert.match(refusal, /already measured.*owner/i);
    assert.equal((await call("managed_outcome")).pin, applied.pin);
  }
  const replayed = records(applied.pin);
  assert.equal(replayed.length, 2 * cases.length);
  assert.ok(replayed.every(row => row.wire.revision === worker.base));
  assert.deepEqual(replayed.map(row => row.actual), records(ready.pin).map(row => row.actual));
  const originalTrials = new Set([...records(ready.pin), ...records(restarted.pin)].map(row => row.observation.trial));
  assert.ok(replayed.every(row => !originalTrials.has(row.observation.trial)));
  assert.deepEqual(await call("apply_accepted"), { branch: "trial", revision: review.head });
  assert.deepEqual(db.prepare("SELECT receipt FROM acceptances").all().map(r => JSON.parse(r.receipt)), [receipt]);
  await disconnect();

  const projectAfter = await connectProject(cwd);
  for (const key of ["workspaceId", "teamRunId", "agentId", "url"]) assert.equal(projectAfter[key], project[key]);
  bindRequest(projectAfter, original);
  const destination = join(root, "local.git");
  assert.equal(git("remote", "get-url", "--push", "--all", "origin").toString().trim(), destination);
  const service = managedService(projectAfter);
  try {
    const result = await pushAccepted(projectAfter, service);
    assert.deepEqual(result, { branch: "trial", base: "main", pushed: true, revision: review.head, alreadyPushed: false });
    assert.equal(git("-C", destination, "rev-parse", "refs/heads/trial").toString().trim(), review.head);
    assert.deepEqual(await pushAccepted(projectAfter, service), { ...result, alreadyPushed: true });
    log("repeated original contrast and published only to the disposable bare repository", { replayed, result });
  } finally { await service.close(); }
  await repeatedRequest(destination, receipt, start);
}

// Move beyond the accepted child without changing the published branch.
// All repositories involved belong to this trial. The additional commit
// supplies history only. Never ask a reviewer to approve it.
async function repeatedRequest(destination, receipt, start) {
  const next = join(root, "later");
  git("clone", "--no-local", "--template=", "-q", "-b", "trial", destination, next);
  assert.equal(revision(next), receipt.approval.revision);
  writeFileSync(join(next, "notes.txt"), "Unrelated later change\n", { flag: "wx" });
  git("-C", next, "add", "notes.txt");
  git("-C", next, "-c", "user.name=Trial", "-c", "user.email=trial@example.invalid",
    "commit", "-qm", "Later work on the same branch");
  const later = revision(next);
  git("fetch", "--no-tags", "--no-write-fetch-head", next, later);
  git("merge", "--ff-only", "--no-overwrite-ignore", "--no-edit", later);
  assert.equal(revision(cwd), later);
  const again = await open(task);
  assert.equal(again.preflight, "HOLD");
  assert.deepEqual(again.writeScopes, []);
  assert.deepEqual(again.gaps.map(g => g.text), task.split("\n"));
  assert.deepEqual(records(again.pin), []);
  assert.ok(again.gaps.every(g => /No independent observation/.test(g.reason)));
  // A new contrast is permitted but must still be measured. Both
  // executions print the requested value, so it cannot admit a writer.
  const first = cases[0];
  const changed = { ...first, nearMiss: edits(path, first.positive[0].text + "\n") };
  const held = await call("propose_checks", { pin: again.pin, checks: [changed, ...cases.slice(1)] });
  assert.notEqual(held.pin, again.pin);
  assert.equal(held.preflight, "HOLD");
  assert.deepEqual(held.writeScopes, []);
  const pair = records(held.pin).filter(r => r.check === first.id);
  assert.deepEqual(pair.map(r => r.actual[1]), [first.expected, first.expected]);
  assert.ok(pair.every(r => r.wire.revision === later));
  assert.equal(db.prepare("SELECT 1 FROM plan_reviews WHERE pin=?").get(held.pin), undefined);
  assert.deepEqual(db.prepare("SELECT * FROM implementation_starts WHERE pin=?").get(start.pin), start);
  assert.deepEqual(db.prepare("SELECT receipt FROM acceptances").all().map(r => JSON.parse(r.receipt)), [receipt]);
  assert.equal(git("-C", destination, "rev-parse", "refs/heads/trial").toString().trim(), receipt.approval.revision);
  log("reused request on a descendant with fresh controls and intact prior acceptance", { later, again, held, pair });
}

try {
  console.log("Private program evidence", output);
  const port = createServer().listen(0, "127.0.0.1");
  await once(port, "listening");
  Object.assign(process.env, { COMPOSE_PROJECT_NAME: name, UNICOMPLEX_HUB_IMAGE: name + ":trial",
    UNICOMPLEX_HUB_PORT: String(port.address().port), UNICOMPLEX_HUB_TOKEN_FILE: join(root, "key"),
    UNICOMPLEX_STATE_DIR: join(root, "state") });
  port.close();
  await once(port, "close");
  mkdirSync(cwd);
  git("init", "--template=", "-q", "-b", "trial");
  let files;
  if (packages) {
    files = writeProject(cwd, "reciept-" + sample);
    git("add", ...Object.keys(files));
  } else {
    writeFileSync(join(cwd, "greet.mjs"), 'console.log("bye");\n');
    writeFileSync(join(cwd, path), 'import { readFileSync } from "node:fs";\nconsole.log(JSON.parse(readFileSync("config.json")).limit);\n');
    writeFileSync(join(cwd, "routes.json"), JSON.stringify({ protocol: "uc.http/1", routes: { "GET /health": 503 } }));
    git("add", "greet.mjs", "routes.json", path);
  }
  git("-c", "user.name=Trial", "-c", "user.email=trial@example.invalid", "commit", "-qm", "Initial commands");
  const origin = join(root, "local.git");
  git("init", "--bare", "--template=", "-q", "-b", "main", origin);
  git("remote", "add", "origin", origin);
  git("-C", origin, "fetch", "-q", "--no-tags", cwd, "refs/heads/trial:refs/heads/main");
  writeFileSync(original, packages ? task : greeting, { mode: 0o600, flag: "wx" });
  trial = packages ? prepareManagedTrial(root, cwd, original, [application], build) :
    prepareManagedTrial(root, cwd, original, [["node", "greet.mjs"], ["node", path]]);
  const policy = readFileSync(join(trial.state, "policy.json"), "utf8");
  started = true;
  project = await setup(cwd);
  const first = await open(packages ? task : greeting);
  db = new DatabaseSync(join(project.state, "acceptance.sqlite"), { readOnly: true });
  reviews = new DatabaseSync(join(project.state, "direct-use.sqlite"), { readOnly: true });
  log("installation", { target, descriptor: JSON.parse(readFileSync(trial.pin.publicFile, "utf8")) });
  if (!packages) {
    await exerciseControls(first);
    await repairObservation();
  }
  await exerciseResult(files, packages ? first : undefined);
  assert.equal(revision(repo), target);
  assert.equal(readFileSync(join(trial.state, "policy.json"), "utf8"), policy);
  assert.equal(git("-C", origin, "rev-parse", "main").toString().trim(), revision(trial.repository));
  console.log("Checked approved program arguments, example contrasts, independent review, restart and local acceptance.");
} finally {
  try { await disconnect(); }
  finally {
    db?.close();
    reviews?.close();
    try {
      if (started) execFileSync("docker", ["compose", "-p", name, "-f", "docker-compose.yml",
        "-f", "docker-compose.sandvault.yml", "down", "--volumes", "--rmi", "local"], { cwd: repo, stdio: "inherit" });
    } finally {
      try { if (packages && trial) trialPackages(ids, trial)?.remove(); }
      finally { rmSync(root, { recursive: true, force: true }); }
    }
  }
}
