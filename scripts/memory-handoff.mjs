#!/usr/bin/env node
// No Hub, provider, prior checkout or user data. Every invocation below is
// a new process. The successor receives only a symptom and a reader ticket.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-handoff-")));
const memory = join(import.meta.dirname, "memory.mjs");
const a = join(root, "original");
const b = join(root, "successor");
const vault = join(root, "store");
const env = { PATH: process.env.PATH, HOME: root, UNICOMPLEX_STATE_DIR: join(root, "state"),
  GIT_CONFIG_NOSYSTEM: "1", UC_MEMORY_SOURCE: "1", NODE_NO_WARNINGS: "1" };
const run = (cwd, program, args, input) => {
  const result = spawnSync(program, args, { cwd, input: JSON.stringify(input), encoding: "utf8", env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return result.stdout ? JSON.parse(result.stdout) : null;
};
const git = (...args) => run(a, "git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture",
  "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args]);
const invoke = (cwd, op, path, input, ...args) => run(cwd, process.execPath, [memory, op, path, ...args], input);
const owner = (op, input, ...args) => invoke(a, op, vault, input, ...args);
const ticket = name => join(vault, name + ".json");
const call = (op, params) => invoke(b, "call", ticket("reader"),
  { schema: "uc.memory/1", requestId: randomUUID(), op, params });
const expires = Date.now() + 3600000;
const kind = ["opened", "proposal", "dispatched", "test_result", "returned", "timeout", "gap", "effect", "denied", "answer", "closed"];
const policy = { kinds: kind, bodies: ["test_result", "effect"], ttlMs: 3600000 };
try {
  mkdirSync(a);
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "Fixture");
  git("worktree", "add", "-q", "--detach", b);
  owner("init", { project: "fictional", features: ["capture", "bodies", "team", "publish", "sql"] });
  owner("vault", { alias: "personal", owner: "worker", policy });
  owner("vault", { alias: "project", policy });
  owner("approve", { from: "personal", to: "project", kinds: kind.filter(k => !["answer", "effect"].includes(k)), expires });
  const native = randomUUID();
  const worker = { actor: "worker", tree: a, host: "codex", native, expires, audience: "personal", run: "invoice-c2" };
  owner("issue", { ...worker, role: "host", rights: ["capture"] }, "host");
  owner("issue", { ...worker, role: "executor", rights: ["executor"] }, "executor");
  owner("issue", { actor: "successor", tree: b, host: "claude", native: randomUUID(), expires, audience: "project",
    role: "reader", rights: ["read"] }, "reader");
  const hook = (hook_event_name, fields = {}) => invoke(a, "observe", ticket("host"),
    { session_id: native, cwd: a, hook_event_name, ...fields }, "codex");
  hook("SessionStart", { source: "startup" });
  const checks = [];
  for (const divisor of [1, 10, 100]) {
    const turn = "attempt-" + divisor;
    const action = randomUUID();
    hook("PreToolUse", { tool_name: "Bash", turn_id: turn, tool_use_id: action, tool_input: { command: "private-input-not-stored" } });
    const save = entry => invoke(a, "capture", ticket("executor"),
      { events: [{ nonce: randomUUID(), action, turn, call: action, ...entry }] });
    save({ kind: "dispatched" });
    writeFileSync(join(a, "importer.cjs"),
      "const total=1250/" + divisor + "; console.log('invoice discrepancy divisor " + divisor + " total',total); process.exitCode=total===12.5?0:1");
    const check = spawnSync(process.execPath, ["importer.cjs"], { cwd: a, encoding: "utf8", env });
    assert.equal(check.status, divisor === 100 ? 0 : 1);
    checks.push(check.stdout);
    save({ kind: "test_result", fields: { result: check.status === 0 ? "success" : "failure" }, text: check.stdout });
    hook("PostToolUse", { tool_name: "Bash", turn_id: turn, tool_use_id: action });
  }
  invoke(a, "capture", ticket("executor"), { events: [
    { kind: "effect", nonce: randomUUID(), fields: { result: "success" }, text: "privatecontrol" },
    { kind: "gap", nonce: randomUUID() },
  ] });
  // No summary, task, close event, chat or manual publication.
  const search = call("search", { terms: ["discrepancy"] });
  assert.equal(search.items.length, 3);
  const sessions = call("sessions", {});
  assert.equal(sessions.items.length, 1);
  assert.equal(sessions.items[0].coverage, "partial");
  const turns = call("turns", { sid: sessions.items[0].session_ref });
  assert.ok(turns.items.some(t => t.events.some(e => e.kind === "proposal")));
  const rows = call("query", { sql: "SELECT e.ref, e.kind, s.run_ref FROM events AS e JOIN sessions AS s ON s.session_ref = e.session_ref WHERE e.kind = ? ORDER BY e.ordinal LIMIT 25",
    bindings: ["test_result"] }).items;
  assert.equal(rows.length, 3);
  const evidence = rows.map(row => call("read", { ref: row.ref, encoding: "text" }).items[0]);
  assert.deepEqual(evidence.map(e => e.data), checks);
  assert.deepEqual(evidence.map(e => e.fields.result), ["failure", "failure", "success"]);
  assert.ok(rows.every(row => row.run_ref === "invoice-c2"));
  assert.equal(call("search", { terms: ["privatecontrol"] }).items.length, 0);
  console.log(JSON.stringify({ worktrees: 2, handoff: false, coverage: sessions.items[0].coverage,
    observations: evidence.map(e => ({ text: e.data.trim(), result: e.fields.result, run: e.run })), privateHits: 0 }, null, 2));
} finally { rmSync(root, { recursive: true, force: true }); }
