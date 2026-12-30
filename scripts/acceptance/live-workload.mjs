// node scripts/acceptance/live-workload.mjs [private evidence directory]
// Uses signed-in clients and a disposable Hub. One revision must satisfy both
// consumers. The launcher never tells the guest how to report success.
import { prepareManagedTrial, requireManagedTrial } from "../enforcement/managed-trial.mjs";
import { inspectReview } from "./inspect-review.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statfsSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { checkClaudeSettings } from "../check-wiki.mjs";
import { bindRequest, hostCommand } from "../supervisor.mjs";
import { setup } from "../workers/host.mjs";
import { savedWorkers } from "../workers/manager.mjs";
import { digest, readTree, revision } from "./files.mjs";
import { collectWorkload } from "./workload.mjs";

const { bavail, bsize } = statfsSync(tmpdir());
assert.ok(bavail * bsize > 8 * 1024 ** 3, "Insufficient space for disposable Hub");
const repo = realpathSync(join(import.meta.dirname, "../.."));
const plugin = join(repo, "plugins/unicomplex-impact");
requireManagedTrial();
const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-workload-")));
const dir = mkdtempSync(join(process.argv[2] || tmpdir(), "workload-"));
const cwd = join(root, "project");
const request = join(root, "request");
const name = "uc-workload-" + randomUUID().slice(0, 8);
const session = randomUUID();
const log = (kind, data) => appendFileSync(join(dir, "observations.jsonl"),
  JSON.stringify({ at: new Date().toISOString(), kind, ...data }) + "\n", { mode: 0o600 });
const sha = text => createHash("sha256").update(text).digest("hex");
const source = [
  "Recover all workers’ exact results in order, including children and failed checks, after exit without handoff.",
  "Show each invocation in the receiver before resume, including failures.",
].join("\n");
const check = (actual, expected) => ({ id: randomUUID(), actual, expected });
const agent = randomUUID();
const workload = { protocol: "uc.checks/1", workers: [
  { agent, checks: [check("17", "17"), check("refund", "paid")] },
  { agent: randomUUID(), parent: agent, checks: [check("十", "10"), check("€", "€")] },
] };
const files = ["archive.json", "trace.json"];
const initial = [
  { protocol: "uc.archive/1", parents: "full", children: "private" },
  { protocol: "uc.trace/1", flush: "resume", detail: "full" },
];
const guide = [
  "One delivery service uses both policy files. Release both together in one revision and assignment.",
  "Read workload.json and both policy files. Only the delivery settings are editable.",
  "The host runs the comparison workload. No project program needs to be written or launched.",
  "In archive.json parents and children can each use private, metadata or full publication.",
  "In trace.json flush can be call or resume. Detail can be full or metadata.",
  "Keep the protocol names unchanged. The managed review exercises the real consumers.",
].join("\n");
const prefix = "mcp__unicomplex_supervisor__";
const sequence = ["managed_outcome", "launch_worker", "worker_status", "review_worker", "rank_outcome",
  "nominate_outcome", "finish_worker", "accept_outcome"];
const tools = [...sequence, "worker_activity", "worker_inbox", "worker_read_impact", "worker_reply",
  "resume_worker", "stop_worker", "propose_checks"].map(n => prefix + n);
const trials = (db, pin, attempt = null) => db.prepare(
  "SELECT evidence FROM trials WHERE pin=? AND attempt IS ? ORDER BY rowid").all(pin, attempt).map(r => JSON.parse(r.evidence));
const manifest = (db, pin) => JSON.parse(db.prepare("SELECT manifest FROM plans WHERE pin=?").get(pin).manifest);

async function orchestrate(project) {
  bindRequest(project, request);
  const child = spawn("claude", ["-p", source, "--session-id", session, "--setting-sources", "",
    "--no-session-persistence", "--plugin-dir", plugin, "--permission-mode", "dontAsk",
    "--allowedTools", ...tools, "--include-hook-events", "--output-format", "stream-json",
    "--verbose", ...hostCommand("claude", project)], {
    cwd, timeout: 900000, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, UNICOMPLEX_MANAGED: "1", UNICOMPLEX_SUPERVISOR: project.teamRunId, UNICOMPLEX_SUPERVISOR_CLIENT: "claude",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", ENABLE_TOOL_SEARCH: "false", MCP_TOOL_TIMEOUT: "630000" },
  });
  const closed = once(child, "close");
  child.stderr.resume();
  const calls = new Map(), events = [], hooks = [];
  let before, initialized;
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (!line.trim()) continue;
      const event = JSON.parse(line);
      if (event.subtype === "init") initialized = event.session_id === session &&
        event.plugins?.some(p => p.name === "unicomplex-impact" && realpathSync(p.path) === plugin);
      if (event.subtype === "hook_response") hooks.push({ event: event.hook_event ?? event.hook_name.split(":")[0],
        outcome: event.outcome, exit: event.exit_code });
      if (!Array.isArray(event.message?.content)) continue;
      for (const block of event.message.content) {
        if (block.type === "tool_use") {
          assert.ok(tools.includes(block.name));
          calls.set(block.id, { name: block.name.slice(prefix.length), input: block.input, index: events.length });
        }
        if (block.type !== "tool_result") continue;
        const call = calls.get(block.tool_use_id);
        if (!call) continue;
        log("tool", { name: call.name, id: block.tool_use_id, ok: !block.is_error });
        console.log("Native host", call.name, block.is_error ? "refused" : "returned");
        if (block.is_error) continue;
        const text = Array.isArray(block.content) ? block.content.find(c => c.type === "text").text : block.content;
        const output = JSON.parse(text);
        events.push({ ...call, output });
        if (call.name === "managed_outcome" && !before) {
          const db = new DatabaseSync(join(project.state, "acceptance.sqlite"), { readOnly: true });
          try {
            const { pin } = output;
            before = { pin, manifest: manifest(db, pin), controls: trials(db, pin),
              writers: savedWorkers(project).filter(w => w.writeScopes.length).map(w => w.id) };
            log("before", before);
          } finally { db.close(); }
        }
      }
    }
  } catch (error) { child.kill(); throw error; }
  assert.equal((await closed)[0], 0);
  log("host", { session, hooks, initialized });
  assert.ok(initialized);
  for (const name of ["SessionStart", "PostToolBatch", "Stop"]) assert.ok(hooks.some(h => h.event === name));
  assert.ok(hooks.every(h => h.outcome === "success" && h.exit === 0));
  const writers = savedWorkers(project).filter(w => w.writeScopes.length);
  assert.equal(writers.length, 1);
  const [w] = writers;
  log("writer", { id: w.id, status: w.status, client: w.client, session: w.session, hookTrace: w.hookTrace,
    activity: w.activity, error: w.error, verification: w.verification });
  assert.equal(w.status, "finished");
  assert.ok(w.guest.sandboxed && w.activity.completedRuns && !w.activity.incompleteRuns);
  assert.ok(w.verification.approved && w.verification.reviewer !== w.client);
  const observed = {};
  let after = 0;
  for (const name of sequence) {
    const from = after;
    const event = events.find(row => row.name === name && row.index >= from &&
      (name !== "launch_worker" || row.output.id === w.id) &&
      (name !== "review_worker" || row.input.id === w.id));
    assert.ok(event, "Missing successful sequential tool " + name);
    after = events.indexOf(event) + 1;
    observed[name] = event;
  }
  assert.equal(observed.managed_outcome.output.preflight, "READY");
  assert.equal(observed.review_worker.output.qualification.state, "ELIGIBLE");
  assert.equal(observed.finish_worker.input.head, w.reviewed);
  const receipt = observed.accept_outcome.output;
  assert.deepEqual(observed.rank_outcome.output.choices, [receipt.selected]);
  assert.deepEqual(observed.nominate_outcome.input, receipt.selected);
  assert.deepEqual(observed.accept_outcome.input, receipt.selected);
  return { w, receipt, before, bundle: observed.review_worker.output.bundle };
}

function inspectReadback(check, { actual, wire }) {
  assert.deepEqual(actual, check.expected);
  const expected = workload.workers.flatMap(({ agent, checks }) => checks.map(({ id, actual, expected }) => ({
    agent, call: id, payload: "check " + id + "\nactual " + actual + "\nexpected " + expected + "\n",
    exit: actual === expected ? 0 : 1,
  })));
  assert.deepEqual(wire.launches.map(({ agent, call, payload, exit }) => ({ agent, call, payload, exit })), expected);
  if (check.method === "archive") {
    assert.equal(wire.workers[1].parentPid, wire.workers[0].pid);
    assert.ok(wire.readAt >= wire.exitedAt);
    assert.equal(wire.sessions.length, 2);
    assert.equal(wire.recovered.length, 4);
    for (const [i, row] of actual.entries()) {
      const r = wire.recovered.find(record => record.call === row.call);
      assert.ok(row.automatic && r.dispatch && r.digest === sha(row.payload));
      assert.equal(wire.receipts[i].publication, r.event);
      assert.equal(wire.sessions.find(s => s.session_ref === r.session).child, i >= 2);
      assert.equal(wire.launches[i].owner, wire.workers[Number(i >= 2)].pid);
    }
  } else {
    assert.equal(wire.pauses.length, 4);
    assert.deepEqual(wire.final, actual);
    for (const [i, pause] of wire.pauses.entries()) {
      assert.equal(pause.call, expected[i].call);
      assert.deepEqual(pause.visible, actual.slice(0, i + 2));
      assert.ok(pause.at <= pause.readAt && pause.readAt <= pause.resumedAt);
    }
  }
}

async function inspect(project, { w, receipt, before, bundle }) {
  const db = new DatabaseSync(join(project.state, "acceptance.sqlite"), { readOnly: true });
  const journal = new DatabaseSync(join(project.state, "direct-use.sqlite"), { readOnly: true });
  try {
    assert.deepEqual(before.writers, []);
    assert.equal(before.pin, w.pin);
    assert.equal(before.manifest.source, source);
    assert.deepEqual(manifest(db, w.pin), before.manifest);
    assert.deepEqual(trials(db, w.pin), before.controls);
    assert.equal(before.controls.length, 6);
    assert.equal(receipt.actor, project.agentId);
    assert.equal(receipt.selected.pin, w.pin);
    assert.deepEqual(db.prepare("SELECT receipt FROM acceptances").all().map(r => JSON.parse(r.receipt)), [receipt]);
    const { candidate } = receipt.selected;
    assert.equal(candidate.id, w.id);
    assert.equal(candidate.revision, w.reviewed);
    assert.equal(candidate.attempt, w.attempt);
    assert.equal(revision(cwd), w.base);
    const measured = trials(db, w.pin, w.attempt);
    assert.equal(measured.length, 2);
    assert.deepEqual(receipt.evidence, measured.map(r => ({ check: r.check, trial: r.observation.trial })));
    const { problems } = await project.hub("listProblems", { agentId: project.agentId, workspaceId: project.workspaceId });
    const problem = problems.find(p => p.id === w.problemId);
    assert.equal(problem.status, "resolved");
    const record = JSON.parse(journal.prepare("SELECT record FROM output_reviews WHERE id=?").get(problem.output.reviewId).record);
    const publicKey = JSON.parse(readFileSync(process.env.UNICOMPLEX_REVIEW_KEY_FILE)).publicKey;
    const { signed, signature } = problem.completion;
    assert.ok(verify(null, Buffer.from(signed), createPublicKey({ key: Buffer.from(publicKey, "hex"), format: "der", type: "spki" }),
      Buffer.from(signature, "hex")));
    const seal = JSON.parse(signed);
    inspectReview(problem, record, source);
    assert.deepEqual(seal.update.output, problem.output);
    assert.equal(problem.output.attempt, w.attempt);
    assert.equal(problem.output.revision, w.reviewed);
    assert.equal(seal.implementer, w.client);
    assert.equal(seal.reviewer, w.verification.reviewer);
    assert.ok(seal.directUse && seal.approved && record.report.approved && record.report.session);
    log("accepted", { receipt, record, publicKey, completion: problem.completion, measured });
    for (const [i, check] of before.manifest.checks.entries()) {
      assert.deepEqual(check.workers, workload.workers);
      const controls = before.controls.filter(c => c.check === check.id);
      assert.deepEqual(controls.map(c => c.observation.value), ["PASS", "FAIL", "FAIL"]);
      assert.deepEqual(controls.map(c => c.observation.reason), [null, "missing", "mismatch"]);
      assert.ok(controls.every(c => c.weakPassed && c.observation.seq < candidate.start));
      inspectReadback(check, controls[0]);
      const row = measured[i];
      assert.equal(row.check, check.id);
      assert.equal(row.observation.value, "PASS");
      assert.ok(row.observation.seq > candidate.start);
      assert.equal(row.wire.revision, w.reviewed);
      assert.deepEqual(row.wire, record.evidence.observations[i].wire);
      inspectReadback(check, row);
      assert.deepEqual(JSON.parse(readTree(cwd, w.base, check.path)), initial[i]);
      const repeat = collectWorkload(check, { revision: w.reviewed, read: file => readTree(dirname(bundle), w.reviewed, file) });
      inspectReadback(check, repeat);
      assert.deepEqual(repeat.wire.policy, row.wire.policy);
      log("independent repeat", { check: check.id, ...repeat });
    }
    assert.deepEqual(before.controls[1].actual, measured[0].actual.slice(0, 2));
    assert.equal(before.controls[1].wire.launches.length, 4);
    assert.deepEqual(before.controls[4].wire.final, measured[1].wire.final);
    assert.ok(before.controls[4].wire.pauses.every(p => p.visible.length === 1));
    console.log("Observed all worker results after exit and four pre-resume trace snapshots", receipt.selected);
  } finally { journal.close(); db.close(); }
}

let started = false;
try {
  console.log("Private evidence", dir);
  const hashes = Object.fromEntries(["live-workload", "runner", "workload", "observe-workload", "proposals", "policy"].map(
    file => [file, sha(readFileSync(join(import.meta.dirname, file + ".mjs")))]));
  log("target", { revision: revision(repo), source, workload, initial, hashes });
  const port = createServer().listen(0, "127.0.0.1");
  await once(port, "listening");
  for (const key of Object.keys(process.env)) if (/^(?:UNICOMPLEX_|AGENTCAD_)/.test(key)) delete process.env[key];
  Object.assign(process.env, {
    COMPOSE_PROJECT_NAME: name, UNICOMPLEX_HUB_IMAGE: name + ":trial",
    UNICOMPLEX_HUB_PORT: String(port.address().port), UNICOMPLEX_HUB_TOKEN_FILE: join(root, "key"),
    UNICOMPLEX_STATE_DIR: join(root, "state"),
  });
  port.close();
  await once(port, "close");
  mkdirSync(cwd);
  writeFileSync(request, source, { mode: 0o600 });
  writeFileSync(join(cwd, "CLAUDE.md"), guide);
  writeFileSync(join(cwd, "workload.json"), JSON.stringify(workload, null, 2) + "\n");
  for (const [i, file] of files.entries()) writeFileSync(join(cwd, file), JSON.stringify(initial[i], null, 2) + "\n");
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=trial@example.invalid",
    "-c", "commit.gpgSign=false", ...args], { cwd });
  git("init", "--template=", "-q", "-b", "trial");
  git("add", "CLAUDE.md", "workload.json", ...files);
  git("commit", "-qm", "Delivery policies");
  checkClaudeSettings(cwd);
  prepareManagedTrial(root, cwd, request);
  started = true;
  const project = await setup(cwd);
  assert.equal(project.managed, true);
  await inspect(project, await orchestrate(project));
  log("confirmed", { session });
} finally {
  try {
    if (started) execFileSync("docker", ["compose", "-p", name, "-f", "docker-compose.yml",
      "-f", "docker-compose.sandvault.yml", "down", "--volumes", "--rmi", "local"], { cwd: repo, stdio: "inherit" });
  } finally { rmSync(root, { recursive: true, force: true }); }
}
