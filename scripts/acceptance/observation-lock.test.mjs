// The status table serves a real loopback response. A command in the same
// Git tree prints the requested number. No vault or signing service runs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { bindRequest } from "../supervisor.mjs";
import { runner } from "./runner.mjs";

const route = "GET /health";
const status = { id: "line-1", method: "http-status", path: "routes.json", weak: "response",
  positive: "200", nearMiss: "503" };
const command = { id: status.id, method: "program", argv: ["node", "report.mjs"], scope: ["report.mjs"],
  weak: "nonempty-stdout", expected: "200\n", nearMissOutput: "503\n", positive: [],
  nearMiss: [{ path: "report.mjs", text: "console.log(503);\n" }] };

for (const measure of [false, true]) test("a restart preserves the HTTP requirement " +
  (measure ? "after measuring a failed candidate" : "before dispatch"), async t => {
  const state = realpathSync(mkdtempSync(join(tmpdir(), "uc-observation-")));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const cwd = join(state, "repo"), request = join(state, "request");
  mkdirSync(cwd);
  const git = (...args) => execFileSync("/usr/bin/git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  const commit = message => {
    git("add", "-A");
    git("-c", "user.name=Diagnostic", "-c", "user.email=local@example.invalid", "commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "--template=", "-q");
  writeFileSync(join(cwd, "routes.json"), JSON.stringify({ protocol: "uc.http/1", routes: { [route]: 503 } }));
  const base = commit("Unavailable");
  writeFileSync(join(cwd, "report.mjs"), "console.log(200);\n");
  const head = commit("Print without changing the response");
  assert.equal(execFileSync(process.execPath, ["report.mjs"], { cwd, encoding: "utf8", env: {} }), "200\n");
  git("switch", "--detach", "-q", base);
  writeFileSync(request, route + " returns 200", { mode: 0o600 });
  const project = { cwd, state, workspaceId: "local", teamRunId: "local", managed: true };
  bindRequest(project, request);
  const workers = new Map();
  let gate = runner(project, workers);
  t.after(() => gate.close());
  const db = new DatabaseSync(join(state, "acceptance.sqlite"), { readOnly: true });
  t.after(() => db.close());
  const first = gate.propose({ pin: gate.pin, checks: [status] });
  assert.equal(first.preflight, "READY");
  if (measure) {
    const job = { id: "observation", pin: gate.pin, sourceId: gate.sourceId, base, writeScopes: ["routes.json"] };
    workers.set(job.id, job);
    assert.ok(gate.ready(job));
    job.reviewed = head;
    gate.measure(job, { head });
    assert.equal(gate.outcome().outcomes[0].state, "FAILED");
    const row = db.prepare("SELECT evidence FROM trials WHERE attempt=?").get(job.attempt);
    assert.equal(JSON.parse(row.evidence).wire.status, 503);
  }
  gate.close();
  gate = runner(project, new Map());
  const pin = gate.pin;
  assert.notEqual(pin, first.pin);
  assert.equal(gate.outcome().preflight, "READY");
  const count = () => db.prepare("SELECT count(*) AS n FROM plans").get().n;
  const before = count();
  assert.throws(() => gate.propose({ pin, checks: [command] }), measure ? /measured.*owner/i : /HTTP/i);
  assert.equal(gate.pin, pin);
  assert.equal(count(), before);
  assert.deepEqual(gate.outcome().writeScopes, ["routes.json"]);
  assert.deepEqual((await gate.rank()).eligible, []);
  assert.deepEqual(db.prepare("SELECT * FROM acceptances").all(), []);
  const repeated = gate.propose({ pin, checks: [status] });
  assert.equal(repeated.preflight, "READY");
  assert.notEqual(repeated.pin, pin);
  gate.close();
  gate = runner(project, new Map());
  assert.equal(gate.outcome().preflight, "READY");
  assert.throws(() => gate.propose({ pin: gate.pin, checks: [command] }), measure ? /measured.*owner/i : /HTTP/i);
  // An amendment to the private original gets new independent controls.
  gate.close();
  writeFileSync(request, route + " returns 201");
  bindRequest(project, request);
  gate = runner(project, new Map());
  assert.equal(gate.outcome().preflight, "HOLD");
  const amended = gate.propose({ pin: gate.pin, checks: [{ ...status, positive: "201" }] });
  assert.equal(amended.preflight, "READY");
  const row = db.prepare("SELECT evidence FROM trials WHERE pin=? ORDER BY rowid LIMIT 1").get(amended.pin);
  assert.equal(JSON.parse(row.evidence).wire.status, 201);
  assert.deepEqual(db.prepare("SELECT * FROM acceptances").all(), []);
});
