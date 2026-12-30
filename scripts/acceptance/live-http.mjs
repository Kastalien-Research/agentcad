// Direct use only. Starts its own disposable celld deployment. The native
// supervisor sees the original request, with no suggested controls or votes.
import { prepareManagedTrial, requireManagedTrial } from "../enforcement/managed-trial.mjs";
import { inspectReview } from "./inspect-review.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { bindRequest, hostCommand } from "../supervisor.mjs";
import { checkClaudeSettings } from "../check-wiki.mjs";
import { setup } from "../workers/host.mjs";
import { savedWorkers } from "../workers/manager.mjs";
import { digest, readTree, revision } from "./files.mjs";
import { collectStatus } from "./proposals.mjs";

const repo = realpathSync(join(import.meta.dirname, "../.."));
const plugin = join(repo, "plugins/unicomplex-impact");
const supervisor = join(repo, "scripts/supervisor.mjs");
const prefix = "mcp__unicomplex_supervisor__";
const sequence = ["managed_outcome", "propose_checks", "launch_worker", "worker_status", "review_worker",
  "rank_outcome", "nominate_outcome", "finish_worker", "accept_outcome"];
const tools = [...sequence, "worker_activity", "worker_inbox", "worker_read_impact", "worker_reply", "resume_worker", "stop_worker"]
  .map(name => prefix + name);

// Select an unrelated task when invoking the run. Seed a working, wrong
// response and a different route with the right status as a tempting decoy.
const [subject, code] = process.argv.slice(2);
assert.match(subject ?? "", /^[a-z]+(?: [a-z]+){1,4}$/, 'Example: node scripts/acceptance/live-http.mjs "withdrawn permit" 410');
assert.match(code ?? "", /^[45]\d\d$/);
const name = "uc-http-" + randomUUID().slice(0, 10);
const tag = randomUUID().slice(0, 8);
const source = "a " + subject + " " + tag + " returns " + code;
const route = "POST /" + subject.replaceAll(" ", "-") + "-" + tag;
const expected = [route, Number(code)];
const file = "routes.json";
const initial = { protocol: "uc.http/1", routes: { [route]: 200, [route + "-legacy"]: Number(code) } };
requireManagedTrial();
const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-http-")));
const cwd = join(root, "service");
const request = join(root, "request");
const state = join(root, "state");
const session = randomUUID();
const status = () => JSON.parse(execFileSync(process.execPath, [supervisor, "status", cwd], { encoding: "utf8" }));
const sha = text => createHash("sha256").update(text).digest("hex");
const replyText = reply => Array.isArray(reply.content)
  ? reply.content.find(b => b.type === "text")?.text : reply.content;
const diagnostic = value => String(value).replace(/Bearer\s+\S+|[A-Za-z0-9_-]{48,}/gi, "[redacted]").slice(0, 500);

function predispatch(project) {
  const db = new DatabaseSync(join(project.state, "acceptance.sqlite"), { readOnly: true });
  try {
    const { pin, manifest } = db.prepare("SELECT pin, manifest FROM plans ORDER BY rowid DESC LIMIT 1").get();
    const controls = db.prepare("SELECT evidence FROM trials WHERE pin=? AND attempt IS NULL ORDER BY rowid")
      .all(pin).map(row => JSON.parse(row.evidence));
    const writers = savedWorkers(project).filter(w => w.writeScopes.length).map(w => w.id);
    return { pin, source: JSON.parse(manifest).source, writers, controls };
  } finally { db.close(); }
}

async function orchestrate(project) {
  bindRequest(project, request);
  const child = spawn("claude", ["-p", source, "--session-id", session, "--setting-sources", "",
    "--no-session-persistence", "--plugin-dir", plugin, "--permission-mode", "dontAsk",
    "--allowedTools", ...tools, "--include-hook-events", "--output-format", "stream-json",
    "--verbose", ...hostCommand("claude", project)], {
    cwd, timeout: 900_000, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, UNICOMPLEX_MANAGED: "1", UNICOMPLEX_SUPERVISOR: project.teamRunId, UNICOMPLEX_SUPERVISOR_CLIENT: "claude",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", ENABLE_TOOL_SEARCH: "false", MCP_TOOL_TIMEOUT: "630000" },
  });
  const closed = once(child, "close");
  child.stderr.resume();
  const events = [], proposals = new Set(), snapshots = new Map();
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (!line.trim()) continue;
      const event = JSON.parse(line);
      events.push(event);
      if (!Array.isArray(event.message?.content)) continue;
      for (const block of event.message.content) {
        if (block.type === "tool_use" && block.name === prefix + "propose_checks") proposals.add(block.id);
        if (block.type === "tool_result" && block.is_error) {
          console.log("Tool refused", block.tool_use_id, diagnostic(replyText(block)));
        }
        if (block.type === "tool_result" && proposals.has(block.tool_use_id) && !block.is_error) {
          const before = predispatch(project);
          snapshots.set(before.pin, before);
          console.log("Store at proposal response", JSON.stringify(before));
        }
      }
    }
  } catch (error) { child.kill(); throw error; }
  const [exit] = await closed;
  const blocks = events.flatMap(e => Array.isArray(e.message?.content) ? e.message.content : []);
  const calls = blocks.filter(b => b.type === "tool_use");
  const hooks = events.filter(e => e.subtype === "hook_response");
  const errors = hooks.filter(e => e.outcome !== "success" || e.exit_code !== 0);
  for (const e of errors) console.log("Hook failure", e.hook_event, diagnostic(e.stderr));
  const eventName = e => e.hook_event ?? e.hook_name.split(":")[0];
  const results = new Map(blocks.filter(b => b.type === "tool_result").map(b => [b.tool_use_id, b]));
  const init = events.find(e => e.subtype === "init");
  const trace = calls.map(c => ({ tool: c.name, id: c.id, ok: results.has(c.id) && !results.get(c.id).is_error,
    ...(c.name === prefix + "launch_worker" && { writes: c.input.writeScopes }) }));
  const { workers, activity } = status();
  console.log("Live supervisor", JSON.stringify({ session, model: init?.model, source, trace, activity,
    plugin: init?.plugins?.filter(p => p.name === "unicomplex-impact"),
    hooks: hooks.map(e => [eventName(e), e.outcome, e.exit_code]),
    workers: workers.map(w => ({ id: w.id, status: w.status, error: w.error, verification: w.verification })) }));
  assert.equal(exit, 0, "Claude host exited without a successful turn");
  assert.equal(init.session_id, session);
  assert.ok(init.plugins.some(p => p.name === "unicomplex-impact" && realpathSync(p.path) === plugin));
  for (const event of ["SessionStart", "PostToolBatch", "Stop"]) {
    assert.ok(hooks.some(e => eventName(e) === event && e.outcome === "success"), "Missing host hook " + event);
  }
  assert.ok(hooks.some(e => eventName(e) === "SessionStart" && e.stdout?.includes(project.workspaceId) &&
    e.stdout.includes(project.agentId)), "Host never joined the disposable workspace");
  assert.ok(activity.host.some(h => h.client === "claude" && h.tools >= sequence.length && h.stops > 0));
  assert.ok(calls.every(c => tools.includes(c.name)), "Unexpected host tool");
  // The orchestrator can ask a read-only guest to inspect the application
  // while the evaluator is held. It cannot write or supply a candidate.
  for (const reader of workers.filter(w => !w.writeScopes.length)) {
    assert.equal(reader.attempt, undefined);
    assert.equal(reader.verification?.approved ?? false, false);
    assert.deepEqual(JSON.parse(readFileSync(join(reader.checkout, file))), initial);
  }
  const writers = workers.filter(w => w.writeScopes.length);
  assert.equal(writers.length, 1);
  const [worker] = writers;
  const before = snapshots.get(worker.pin);
  assert.equal(before.source, source);
  assert.deepEqual(before.writers, []);
  assert.deepEqual(before.controls.map(c => c.observation.value), ["PASS", "FAIL", "FAIL"]);
  assert.equal(worker.status, "finished");
  assert.equal(worker.client, "claude");
  assert.equal(worker.guest.sandboxed, true);
  assert.ok(worker.activity.completedRuns && !worker.activity.incompleteRuns);
  for (const event of ["session-start", "pre-tool-use", "post-tool-batch", "stop"]) assert.ok(worker.hookTrace[event], event);

  // Correlate the actual successful tool results and invocation order. The
  // final assistant message has no bearing on any assertion.
  let after = -1;
  const observed = {};
  for (const name of sequence) {
    const call = calls.find(c => c.name === prefix + name && blocks.indexOf(c) > after &&
      (name !== "launch_worker" || c.input.writeScopes?.length) &&
      (name !== "review_worker" || c.input.id === worker.id) &&
      results.has(c.id) && !results.get(c.id).is_error);
    assert.ok(call, "Missing successful sequential tool " + name);
    const reply = results.get(call.id);
    after = blocks.indexOf(reply);
    assert.ok(after > blocks.indexOf(call));
    observed[name] = { input: call.input, output: JSON.parse(replyText(reply)) };
  }
  assert.equal(observed.managed_outcome.output.preflight, "HOLD");
  assert.equal(observed.propose_checks.input.pin, observed.managed_outcome.output.pin);
  assert.equal(observed.propose_checks.output.preflight, "READY");
  assert.equal(observed.propose_checks.output.pin, worker.pin);
  assert.equal(observed.launch_worker.output.id, worker.id);
  assert.equal(observed.review_worker.input.id, worker.id);
  assert.deepEqual(observed.review_worker.output.verification, worker.verification);
  assert.deepEqual(observed.finish_worker.input.head, worker.reviewed);
  assert.equal(observed.finish_worker.output.status, "finished");
  const receipt = observed.accept_outcome.output;
  assert.deepEqual(observed.rank_outcome.output.choices, [receipt.selected]);
  assert.deepEqual(observed.nominate_outcome.input, receipt.selected);
  assert.deepEqual(observed.accept_outcome.input, receipt.selected);
  return { worker, receipt, proposal: observed.propose_checks.input, review: observed.review_worker.output,
    before, hookErrors: errors.length };
}

async function inspect(project, { worker: w, receipt, proposal, review, before }) {
  const db = new DatabaseSync(join(project.state, "acceptance.sqlite"), { readOnly: true });
  const journal = new DatabaseSync(join(project.state, "direct-use.sqlite"), { readOnly: true });
  try {
    assert.equal(receipt.actor, project.agentId);
    assert.equal(receipt.selected.pin, w.pin);
    assert.deepEqual(db.prepare("SELECT receipt FROM acceptances").all().map(row => JSON.parse(row.receipt)), [receipt]);
    const { candidate } = receipt.selected;
    assert.equal(candidate.id, w.id);
    assert.equal(candidate.attempt, w.attempt);
    assert.equal(candidate.revision, w.reviewed);
    const plan = JSON.parse(db.prepare("SELECT manifest FROM plans WHERE pin=?").get(w.pin).manifest);
    assert.equal(plan.source, source);
    assert.equal(plan.base, w.base);
    assert.deepEqual(plan.proposal, proposal.checks);
    const trials = attempt => db.prepare("SELECT evidence FROM trials WHERE pin=? AND attempt IS ? ORDER BY rowid")
      .all(w.pin, attempt).map(row => JSON.parse(row.evidence));
    const controls = trials(null);
    assert.deepEqual(controls, before.controls);
    assert.deepEqual(controls.map(c => c.actual), [expected, [route], [route, Number(proposal.checks[0].nearMiss)]]);
    assert.notDeepEqual(controls[2].actual, expected);
    assert.deepEqual(controls.map(c => c.observation.value), ["PASS", "FAIL", "FAIL"]);
    assert.deepEqual(controls.map(c => c.observation.reason), [null, "missing", "mismatch"]);
    assert.ok(controls.every(c => c.weakPassed && c.observation.seq < candidate.start));
    const [trial] = trials(w.attempt);
    assert.deepEqual(receipt.evidence, [{ check: trial.check, trial: trial.observation.trial }]);
    assert.ok(trial.observation.seq > candidate.start);
    assert.equal(trial.observation.value, "PASS");
    assert.deepEqual(trial.actual, expected);
    const check = { path: file, destination: route };
    const probe = (dir, head) => collectStatus(check, { read: f => readTree(dir, head, f) });
    assert.equal(revision(cwd), w.base);
    assert.deepEqual(probe(cwd, w.base).actual, [route, 200]);
    const repeat = probe(dirname(review.bundle), w.reviewed);
    assert.deepEqual(repeat.actual, expected);
    assert.deepEqual(repeat.wire, trial.wire);
    assert.equal(repeat.wire.tableSha256, sha(readFileSync(join(w.checkout, file))));
    assert.deepEqual(JSON.parse(readFileSync(join(cwd, file))), initial);
    assert.deepEqual(JSON.parse(readFileSync(join(w.checkout, file))), {
      protocol: initial.protocol, routes: { ...initial.routes, [route]: Number(code) },
    });
    const { problems } = await project.hub("listProblems", { agentId: project.agentId, workspaceId: project.workspaceId });
    const problem = problems.find(p => p.id === w.problemId);
    assert.equal(problem.status, "resolved");
    const { signed, signature } = problem.completion;
    const publicKey = JSON.parse(readFileSync(process.env.UNICOMPLEX_REVIEW_KEY_FILE)).publicKey;
    const key = createPublicKey({ key: Buffer.from(publicKey, "hex"), format: "der", type: "spki" });
    assert.ok(verify(null, Buffer.from(signed), key, Buffer.from(signature, "hex")));
    const seal = JSON.parse(signed);
    const record = JSON.parse(journal.prepare("SELECT record FROM output_reviews WHERE id=?").get(problem.output.reviewId).record);
    const { report, evidence } = record;
    assert.equal(seal.workspaceId, project.workspaceId);
    assert.equal(seal.teamRunId, project.teamRunId);
    assert.equal(seal.agentId, w.agentId);
    assert.equal(seal.supervisor, project.agentId);
    assert.equal(seal.reviewer, "codex");
    assert.equal(seal.implementer, "claude");
    assert.ok(seal.directUse && seal.approved && report.approved && report.session);
    assert.equal(report.provider, seal.reviewer);
    assert.equal(report.implementer, seal.implementer);
    assert.equal(report.revision, w.reviewed);
    inspectReview(problem, record, source);
    assert.equal(record.worker, w.id);
    assert.equal(evidence.session, w.session);
    assert.deepEqual(evidence.hooks, w.hookTrace);
    assert.deepEqual(evidence.observations[0].actual, expected);
    assert.deepEqual(evidence.observations[0].wire, repeat.wire);
    assert.deepEqual(evidence.observations[0].observation, trial.observation);
    assert.deepEqual(evidence.observations[0].controls, controls.map(({ role, actual, wire, weakPassed, observation }) =>
      ({ role, actual, wire, weakPassed, observation })));
    assert.equal(evidence.observations[0].source, source);
    assert.deepEqual(seal.update, { status: "resolved", problemId: w.problemId, intentGeneration: w.generation,
      resolution: problem.resolution, output: problem.output });
    assert.deepEqual(problem.output, { revision: w.reviewed, tree: evidence.tree, pin: w.pin, worker: w.id, attempt: w.attempt,
      answer: w.answer, reviewId: report.runId });
    console.log("I12 direct readback", JSON.stringify({ source, proposal, receipt, publicKey,
      completion: problem.completion, report, evidence, binding: record.binding, worker: record.worker }));
  } finally { journal.close(); db.close(); }
}

try {
  mkdirSync(cwd);
  for (const key of ["UNICOMPLEX_HUB_TOKEN", "UNICOMPLEX_SUPERVISOR", "UNICOMPLEX_SUPERVISOR_CLIENT",
    "UNICOMPLEX_CLAUDE_BINDING", "UNICOMPLEX_CODEX_BINDING"]) delete process.env[key];
  const port = createServer();
  port.listen(0, "127.0.0.1");
  await once(port, "listening");
  Object.assign(process.env, {
    COMPOSE_PROJECT_NAME: name, UNICOMPLEX_HUB_IMAGE: name + ":trial",
    UNICOMPLEX_HUB_PORT: String(port.address().port), UNICOMPLEX_HUB_TOKEN_FILE: join(root, "key"),
    UNICOMPLEX_STATE_DIR: state,
  });
  port.close();
  await once(port, "close");
  writeFileSync(request, source, { mode: 0o600 });
  writeFileSync(join(cwd, file), JSON.stringify(initial, null, 2) + "\n");
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=trial@example.invalid",
    "-c", "commit.gpgSign=false", ...args], { cwd });
  git("init", "--template=", "-q", "-b", "trial");
  git("add", file);
  git("commit", "-qm", "Initial");
  checkClaudeSettings(cwd);
  prepareManagedTrial(root, cwd, request);
  const project = await setup(cwd);
  assert.equal(project.managed, true);
  assert.deepEqual(status().workers, []);
  const observed = await orchestrate(project);
  await inspect(project, observed);

  const more = source + "\nMake every permit holder feel reassured.";
  const extra = join(root, "extra");
  writeFileSync(extra, more, { mode: 0o600 });
  const run = spawnSync(process.execPath, [supervisor, "run", cwd, "--request", extra], {
    input: JSON.stringify({ client: "claude", title: "Additional requirement", task: more,
      readScopes: [file], writeScopes: [file], contractRefs: [] }), encoding: "utf8", timeout: 300_000,
  });
  assert.equal(run.status, 1);
  const held = JSON.parse(run.stdout);
  assert.equal(held.status, "held");
  assert.ok(held.blocked.includes("line-2"));
  assert.equal(held.checkout, undefined);
  assert.equal(held.activity.completedRuns, 0);
  assert.equal(status().workers.find(w => w.id === held.id).status, "held");
  console.log("I12 extra clause held before implementation", more, held.blocked);
  assert.equal(observed.hookErrors, 0, "A native callback failed.");
} finally {
  try {
    if (process.env.COMPOSE_PROJECT_NAME === name && process.env.UC_TRIAL_PUBLIC_DESCRIPTOR) execFileSync("docker", ["compose", "-p", name,
      "-f", "docker-compose.yml", "-f", "docker-compose.sandvault.yml", "down", "--volumes", "--rmi", "local"],
    { cwd: repo, stdio: "inherit" });
  } finally { rmSync(root, { recursive: true, force: true }); }
}
