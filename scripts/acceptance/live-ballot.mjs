// node scripts/acceptance/live-ballot.mjs [private evidence directory]
// I06-I08 through the ordinary stdio supervisor. The external ranker is the
// calling client. Every candidate is a real, independently launched guest.
import { prepareManagedTrial, requireManagedTrial } from "../enforcement/managed-trial.mjs";
import { inspectReview } from "./inspect-review.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync, globSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statfsSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { setup } from "../workers/host.mjs";

const { bavail, bsize } = statfsSync(tmpdir());
assert.ok(bavail * bsize > 8 * 1024 ** 3, "Insufficient space for disposable Hub");
const repo = realpathSync(join(import.meta.dirname, "../.."));
requireManagedTrial();
const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-ballot-")));
const dir = mkdtempSync(join(process.argv[2] || tmpdir(), "ballot-"));
const cwd = join(root, "museum");
const name = "uc-ballot-" + randomUUID().slice(0, 8);
const files = ["north.txt", "south.txt"];
const labels = ["North gallery\n", "South gallery\n"];
const placeholder = "Pending\n";
const clauses = files.map((file, i) => "Write " + file + " exactly " + JSON.stringify(labels[i]));
const task = clauses.join("\n");
const candidates = {};
const log = (kind, data) => appendFileSync(join(dir, "observations.jsonl"),
  JSON.stringify({ time: new Date().toISOString(), kind, ...data }) + "\n", { mode: 0o600 });
const read = checkout => files.map(file => readFileSync(join(checkout, file), "utf8"));
const hash = data => createHash("sha256").update(data).digest("hex");
function version(stage) {
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const paths = globSync(["scripts/{acceptance,workers,enforcement}/**/*.mjs", "scripts/supervisor.mjs",
    "plugins/unicomplex-impact/*.mjs", "src/{celld,hub}/**/*.ts", "Dockerfile", "docker-compose*.yml"], { cwd: repo });
  const hashes = Object.fromEntries(paths.sort().map(path => [path, hash(readFileSync(join(repo, path)))]));
  log("revision", { stage, branch: git("branch", "--show-current"), head: git("rev-parse", "HEAD"),
    digest: hash(JSON.stringify(hashes)), hashes });
}
let client, db, reviews, project, scope, pin, started = false;

async function connect(source) {
  const request = join(root, randomUUID());
  writeFileSync(request, source, { mode: 0o600 });
  client = new Client({ name: "ballot-reader", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, env: process.env,
    args: [join(repo, "scripts/supervisor.mjs"), "serve", cwd, "--request", request] }));
  const state = await call("managed_outcome");
  pin = state.pin;
  log("plan", { source, state });
  return state;
}
async function call(tool, args = {}, refuse = false) {
  const result = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 630000 });
  if (result.isError) {
    log("refusal", { tool, message: result.content[0].text.slice(0, 400) });
    assert.ok(refuse, tool + " failed. " + result.content[0].text.slice(0, 400));
    return;
  }
  assert.equal(refuse, false, tool + " unexpectedly succeeded");
  return JSON.parse(result.content[0].text);
}
function noAcceptance() {
  assert.deepEqual(db.prepare("SELECT receipt FROM acceptances").all(), []);
  assert.deepEqual(read(cwd), [placeholder, placeholder]);
}
async function wait(id) {
  let worker;
  do { worker = await call("worker_status", { id }); } while (["starting", "running"].includes(worker.status));
  log("guest", { id, status: worker.status, client: worker.client, session: worker.session, sandboxed: worker.guest?.sandboxed,
    version: worker.guest?.version, activity: worker.activity, hooks: worker.hookTrace });
  assert.equal(worker.status, "idle", worker.error);
  assert.equal(worker.guest.sandboxed, true);
  assert.ok(worker.session && worker.activity.completedRuns && worker.hookTrace["pre-tool-use"] && worker.hookTrace.stop);
  return worker;
}
const privateDraft = "These are independent draft alternatives in private checkouts. No teammate depends on this draft. " +
  "Do not report a shared change. Verify the exact contents and final newline. No other files.";
async function produce(letter) {
  const partial = letter === "A";
  const { id } = await call("launch_worker", {
    client: "codex", title: "Museum labels " + letter,
    task: (partial ? clauses[0] : task) + "\n" + privateDraft,
    readScopes: files, writeScopes: partial ? [files[0]] : files, contractRefs: [],
  });
  const worker = await wait(id);
  const contents = read(worker.checkout);
  assert.deepEqual(contents, partial ? [labels[0], placeholder] : labels);
  const review = await call("review_worker", { id });
  const row = db.prepare("SELECT binding FROM attempts WHERE pin=? AND worker=? ORDER BY rowid DESC LIMIT 1").get(pin, id);
  const candidate = JSON.parse(row.binding);
  assert.equal(candidate.id, id);
  assert.equal(candidate.revision, review.head);
  const records = db.prepare("SELECT rowid,evidence FROM trials WHERE pin=? AND attempt=? ORDER BY rowid").all(pin, candidate.attempt);
  const measurements = records.map(r => JSON.parse(r.evidence));
  assert.deepEqual(measurements.map(m => m.check), ["line-1", "line-2"]);
  assert.deepEqual(measurements.map(m => m.actual.slice(1).join("")), contents);
  assert.deepEqual(measurements.map(m => m.observation.value), ["PASS", partial ? "FAIL" : "PASS"]);
  log("candidate", { letter, candidate, problem: worker.problemId, branch: worker.branch, contents,
    sha256: contents.map(hash), measurements, verification: review.verification });
  if (partial) {
    assert.equal(review.verification.approved, false);
  } else {
    const { runId, reviewer, approved } = review.verification;
    const record = JSON.parse(reviews.prepare("SELECT record FROM output_reviews WHERE id=?").get(runId).record);
    assert.equal(record.worker, id);
    assert.equal(record.report.provider, "claude");
    assert.equal(record.report.revision, review.head);
    assert.equal(reviewer, record.report.provider);
    assert.equal(approved, true, JSON.stringify(review.verification.findings));
    log("review", { letter, runId, reviewer, revision: review.head, session: record.report.session, approved });
  }
  if (letter === "B") {
    // Withhold one genuine passing observation in this private database.
    // No failures are erased and no replacement receipt is supplied.
    assert.equal(db.prepare("DELETE FROM trials WHERE rowid=? AND attempt=?").run(records[0].rowid, candidate.attempt).changes, 1);
    log("withdrawn", { check: measurements[0].check, trial: measurements[0].observation.trial, candidate });
  }
  candidates[letter] = { worker, choice: { pin, candidate } };
  console.log("Measured", letter, id, review.head, "native review approved", review.verification.approved);
}
const choices = letters => [...letters].map(l => candidates[l].choice)
  .sort((a, b) => a.candidate.id.localeCompare(b.candidate.id));
async function observe(letters) {
  const state = await call("managed_outcome");
  assert.equal(state.pin, pin);
  assert.deepEqual(state.eligible, choices(letters).map(c => c.candidate));
  assert.equal(state.selected, null);
  assert.equal(state.mayRecordAcceptance, false);
  noAcceptance();
  return state;
}
async function ballot(letters) {
  const wire = await call("rank_outcome");
  log("rank_outcome", { expected: letters, wire });
  if (!letters) {
    assert.equal(wire.choices, undefined);
    assert.deepEqual(wire.eligible, []);
    assert.equal(wire.selected, null);
    assert.equal(wire.mayRecordAcceptance, false);
    noAcceptance();
    return;
  }
  // Only exact bindings may reach the ranker. No diagnostics, evidence,
  // inadmissible candidates, relative scores or prior winner accompany them.
  assert.deepEqual(wire, { choices: choices(letters) });
  return wire.choices;
}
async function exercise(letters) {
  const eligible = choices(letters);
  const first = eligible[0];
  const invalid = [
    {}, { ...first, candidate: { ...first.candidate, id: randomUUID() } },
    candidates.A.choice, candidates.B.choice,
    { ...first, candidate: { ...first.candidate, revision: candidates.A.choice.candidate.revision } },
  ];
  if (!letters.includes("D")) invalid.push(candidates.D.choice);
  for (const reply of invalid) {
    await ballot(letters);
    const result = await call("nominate_outcome", reply, !reply.candidate);
    if (result) {
      assert.equal(result.selected, null);
      assert.deepEqual(result.eligible, eligible.map(c => c.candidate));
      assert.equal(result.mayRecordAcceptance, false);
    }
    log("invalid nomination", { reply, selected: result?.selected ?? null });
    await call("accept_outcome", first, true);
    await observe(letters);
  }
  for (const order of eligible.length === 2 ? ["forward", "reverse"] : ["forward"]) {
    const received = await ballot(letters);
    const ordered = order === "reverse" ? [...received].reverse() : received;
    const { selected, mayRecordAcceptance } = await call("nominate_outcome", ordered[0]);
    assert.deepEqual(selected, ordered[0]);
    assert.equal(mayRecordAcceptance, false);
    await call("accept_outcome", selected, true);
    log("nomination without independent grant", { ordered, selected });
    await observe(letters);
  }
  console.log("Valid nominations and invalid replies checked for", letters, "with zero acceptance effects");
}

async function preference(order, score) {
  const problemId = candidates.A.worker.problemId;
  const content = "Draft comparison only. Preference " + order + ". Advisory score " + score +
    " for A. Continue A for partial work only. No fulfillment grant.";
  const { message } = await project.hub("postMessage", { ...scope, problemId, content,
    command: { id: randomUUID(), teamRunId: project.teamRunId } });
  const { messages } = await project.hub("readChannel", { ...scope, problemId, messageId: message.id });
  assert.ok(messages.some(r => r.id === message.id && r.content === content));
  log("preference", { message: message.id, content });
}
function* permutations(items) {
  if (!items.length) yield "";
  else for (const item of items) for (const rest of permutations(items.replace(item, ""))) yield item + rest;
}

try {
  version("start");
  console.log("Private evidence", dir);
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = String(server.address().port);
  server.close();
  await once(server, "close");
  for (const key of Object.keys(process.env)) if (/^(?:UNICOMPLEX_|AGENTCAD_)/.test(key)) delete process.env[key];
  Object.assign(process.env, {
    COMPOSE_PROJECT_NAME: name, UNICOMPLEX_HUB_IMAGE: name + ":trial", UNICOMPLEX_HUB_PORT: port,
    UNICOMPLEX_HUB_TOKEN_FILE: join(root, "key"), UNICOMPLEX_STATE_DIR: join(root, "state"),

  });
  mkdirSync(cwd);
  for (const file of files) writeFileSync(join(cwd, file), placeholder);
  const git = (...args) => execFileSync("git", ["-c", "user.name=Trial", "-c", "user.email=trial@example.invalid",
    "-c", "commit.gpgSign=false", ...args], { cwd });
  git("init", "--template=", "-q", "-b", "ballot");
  git("add", ...files);
  git("commit", "-qm", "Initial labels");
  const original = join(root, "original");
  writeFileSync(original, task, { mode: 0o600, flag: "wx" });
  prepareManagedTrial(root, cwd, original);
  started = true;
  project = await setup(cwd);
  assert.equal(project.managed, true);
  scope = { workspaceId: project.workspaceId, agentId: project.agentId };
  const empty = await connect("");
  db = new DatabaseSync(join(project.state, "acceptance.sqlite"));
  reviews = new DatabaseSync(join(project.state, "direct-use.sqlite"), { readOnly: true });
  assert.notEqual(empty.preflight, "READY");
  await ballot("");
  await client.close();
  const state = await connect(task);
  assert.equal(state.preflight, "READY");
  assert.deepEqual(state.writeScopes, files);
  await ballot("");
  await call("propose_checks", { pin, checks: [] }, true);
  await call("propose_checks", { pin, checks: [{ id: "line-1", method: "git-utf8", path: files[0],
    positive: labels[0], nearMiss: labels[0].trimEnd() + "x", weak: "prefix" }] }, true);
  await observe("");

  await produce("B");
  const lone = await observe("");
  assert.deepEqual(lone.outcomes, [{ id: candidates.B.worker.id, state: "UNVERIFIED", failed: [], unknown: ["line-1"] }]);
  await ballot("");
  await call("nominate_outcome", candidates.B.choice, true);
  await produce("A");
  const incomplete = await observe("");
  const a = candidates.A;
  assert.deepEqual(incomplete.outcomes.find(o => o.id === a.worker.id),
    { id: a.worker.id, state: "FAILED", failed: ["line-2"], unknown: [] });
  // Channel posts now wake an idle assignee. Pause this partial before
  // sending advice so the comparison cannot silently start a fifth run.
  assert.equal((await call("stop_worker", { id: a.worker.id })).status, "stopped");
  await preference("AB", 100);
  await call("finish_worker", { id: a.worker.id, head: a.choice.candidate.revision, resolution: "Prefer this partial draft" }, true);
  assert.deepEqual((await observe("")).outcomes, incomplete.outcomes);
  await ballot("");
  await call("nominate_outcome", a.choice, true);
  await call("accept_outcome", a.choice, true);
  console.log("Empty plan, omitted clause, zero alternatives and complementary partials held");

  await produce("C");
  await produce("D");
  await exercise("CD");
  const d = candidates.D;
  await ballot("CD");
  await call("resume_worker", { id: d.worker.id,
    message: "Revise this private draft. Write north.txt exactly \"Pending revision\\n\" and leave south.txt unchanged. " + privateDraft });
  const resumed = await wait(d.worker.id);
  assert.equal(resumed.session, d.worker.session);
  assert.equal(resumed.activity.completedRuns, d.worker.activity.completedRuns + 1);
  assert.equal(resumed.reviewed, undefined);
  assert.equal(resumed.attempt, undefined);
  assert.deepEqual(read(resumed.checkout), ["Pending revision\n", labels[1]]);
  await call("nominate_outcome", d.choice, true);
  const one = await observe("C");
  const stale = one.outcomes.find(o => o.id === d.worker.id);
  assert.deepEqual(stale, { id: d.worker.id, state: "UNVERIFIED", failed: [], unknown: ["line-1", "line-2"] });
  log("resumed", { id: resumed.id, previous: d.choice, current: read(resumed.checkout),
    sha256: read(resumed.checkout).map(hash), stale });
  let n = 0;
  for (const order of permutations("ABCD")) {
    await preference(order, ++n);
    assert.deepEqual((await observe("C")).outcomes, one.outcomes);
    await ballot("C");
  }
  assert.equal(n, 24);
  await exercise("C");
  // Only after the no-grant checks, close one actually reviewed assignment.
  // This changes the authoritative closure state without accepting anything.
  const c = candidates.C;
  const before = await project.hub("listProblems", scope);
  assert.equal(before.problems.length, 4);
  assert.ok(before.problems.every(p => p.status === "in-progress" && !p.completion));
  log("before closure", { problems: before.problems, state: await observe("C"),
    acceptances: db.prepare("SELECT receipt FROM acceptances").all() });
  const finished = await call("finish_worker", { id: c.worker.id, head: c.choice.candidate.revision });
  assert.equal(finished.status, "finished");
  assert.deepEqual((await observe("C")).outcomes, one.outcomes);
  await ballot("C");
  const { problems } = await project.hub("listProblems", scope);
  assert.equal(problems.length, 4);
  const resolved = problems.find(p => p.id === c.worker.problemId);
  assert.equal(resolved.status, "resolved");
  assert.equal(resolved.output.attempt, c.choice.candidate.attempt);
  assert.ok(resolved.completion?.signature);
  const saved = reviews.prepare("SELECT record FROM output_reviews WHERE id=?").get(resolved.output.reviewId);
  inspectReview(resolved, JSON.parse(saved.record), task);
  assert.ok(problems.filter(p => p.id !== resolved.id).every(p => p.status === "in-progress" && !p.completion));
  log("after closure", { problems, state: await observe("C"),
    acceptances: db.prepare("SELECT receipt FROM acceptances").all() });
  // Capture an actual failed correction, then repair that same checkout.
  // Retaining the original base cannot restore its old attempt or review.
  const id = resumed.id;
  const inspectAttempt = async () => {
    const review = await call("review_worker", { id });
    const candidate = JSON.parse(db.prepare("SELECT binding FROM attempts WHERE pin=? AND worker=? ORDER BY rowid DESC LIMIT 1")
      .get(pin, id).binding);
    assert.equal(candidate.revision, review.head);
    assert.equal(review.base, resumed.base);
    assert.equal(execFileSync("/usr/bin/git", ["--no-replace-objects", "show", "-s", "--format=%P", review.head],
      { cwd: dirname(review.bundle), encoding: "utf8" }).trim(), resumed.base);
    log("correction", { candidate, base: review.base, qualification: review.qualification, review: review.verification });
    return { review, choice: { pin, candidate } };
  };
  const failed = await inspectAttempt();
  assert.deepEqual(failed.review.qualification, { id, state: "FAILED", failed: ["line-1"], unknown: [] });
  assert.equal(failed.review.verification.approved, false);
  await call("finish_worker", { id, head: failed.review.head }, true);
  await observe("C");
  await call("resume_worker", { id, message: "Restore the original labels.\n" + task + "\n" + privateDraft });
  const repaired = await wait(id);
  assert.equal(repaired.session, resumed.session);
  assert.equal(repaired.activity.completedRuns, resumed.activity.completedRuns + 1);
  assert.deepEqual(read(repaired.checkout), labels);
  const next = await inspectAttempt();
  assert.equal(next.review.qualification.state, "ELIGIBLE");
  assert.equal(next.review.verification.approved, true, JSON.stringify(next.review.verification.findings));
  assert.equal(next.review.verification.reviewer, "claude");
  const prior = [d.choice, failed.choice];
  assert.equal(new Set([...prior, next.choice].map(item => item.candidate.attempt)).size, 3);
  const readReviews = reviews.prepare("SELECT record FROM output_reviews ORDER BY rowid").all()
    .map(r => JSON.parse(r.record)).filter(r => r.worker === id);
  assert.equal(readReviews.length, 2);
  assert.notEqual(readReviews[0].report.runId, readReviews[1].report.runId);
  assert.equal(readReviews[1].report.runId, next.review.verification.runId);
  candidates.D = { worker: repaired, choice: next.choice };
  for (const stale of prior) {
    await ballot("CD");
    assert.equal((await call("nominate_outcome", stale)).selected, null);
    await call("accept_outcome", stale, true);
    await observe("CD");
  }
  const savedProblems = (await project.hub("listProblems", scope)).problems;
  assert.deepEqual(savedProblems.filter(p => p.status === "resolved").map(p => p.id), [resolved.id]);
  assert.equal((await call("worker_status", { id: a.worker.id, waitSeconds: 0 })).activity.completedRuns, 1);
  log("after repair", { problems: savedProblems, state: await observe("CD"), reviews: readReviews.map(r => r.report.runId) });
  const priorPin = pin;
  await client.close();
  const reopened = await connect(task);
  assert.notEqual(reopened.pin, priorPin);
  assert.equal(reopened.preflight, "READY");
  await call("review_worker", { id }, true);
  await ballot("");
  await call("accept_outcome", next.choice, true);
  const untouched = await call("worker_status", { id, waitSeconds: 0 });
  assert.equal(untouched.attempt, next.choice.candidate.attempt);
  assert.equal(untouched.reviewed, next.review.head);
  assert.deepEqual(untouched.activity, repaired.activity);
  assert.deepEqual(read(untouched.checkout), labels);
  assert.deepEqual(db.prepare("SELECT worker FROM attempts WHERE pin=?").all(pin), []);
  noAcceptance();
  log("restart", { priorPin, pin, held: id, attempt: untouched.attempt, revision: untouched.reviewed });
  // A fresh assignment under the new plan must still be usable. Only this
  // final case can request acceptance. Recheck the earlier choices against
  // the new ballot before considering the fresh assignment.
  await produce("E");
  await observe("E");
  const fresh = candidates.E;
  for (const previous of [next.choice, c.choice]) {
    await ballot("E");
    assert.equal((await call("nominate_outcome", previous)).selected, null);
    await call("accept_outcome", previous, true);
    await observe("E");
  }
  await ballot("E");
  assert.deepEqual((await call("nominate_outcome", fresh.choice)).selected, fresh.choice);
  await call("finish_worker", { id: fresh.worker.id, head: fresh.choice.candidate.revision });
  noAcceptance();
  const closed = (await project.hub("listProblems", scope)).problems.find(p => p.id === fresh.worker.problemId);
  assert.equal(closed.status, "resolved");
  assert.equal(closed.output.pin, pin);
  assert.equal(closed.output.attempt, fresh.choice.candidate.attempt);
  assert.equal(closed.output.revision, fresh.choice.candidate.revision);
  const inspection = reviews.prepare("SELECT record FROM output_reviews WHERE id=?").get(closed.output.reviewId);
  inspectReview(closed, JSON.parse(inspection.record), task);
  const receipt = await call("accept_outcome", fresh.choice);
  assert.equal(receipt.actor, project.agentId);
  assert.deepEqual(receipt.selected, fresh.choice);
  const measured = db.prepare("SELECT evidence FROM trials WHERE pin=? AND attempt=? ORDER BY rowid")
    .all(pin, fresh.choice.candidate.attempt).map(r => JSON.parse(r.evidence));
  assert.deepEqual(receipt.evidence, measured.map(r => ({ check: r.check, trial: r.observation.trial })));
  await call("accept_outcome", fresh.choice, true);
  assert.deepEqual(db.prepare("SELECT receipt FROM acceptances").all().map(r => JSON.parse(r.receipt)), [receipt]);
  assert.deepEqual(read(cwd), [placeholder, placeholder]);
  log("after restart", { pin, closed, receipt });
  console.log("Checked five guests, 24 advisory orders, a repair and a fresh acceptance after restart", one.outcomes);
} finally {
  db?.close();
  reviews?.close();
  try { await client?.close(); }
  finally {
    try {
      if (started) execFileSync("docker", ["compose", "-p", name, "-f", "docker-compose.yml",
        "-f", "docker-compose.sandvault.yml", "down", "--volumes", "--rmi", "local"], { cwd: repo, stdio: "inherit" });
    } finally {
      rmSync(root, { recursive: true, force: true });
      version("end");
    }
  }
}
