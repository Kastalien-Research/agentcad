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
import { laterBase } from "./history.mjs";
import { runner } from "./runner.mjs";

const route = "GET /health";
const status = { id: "line-1", method: "http-status", path: "routes.json", weak: "response",
  positive: "200", nearMiss: "503" };
const command = { id: status.id, method: "program", argv: ["node", "report.mjs"], scope: ["report.mjs"],
  weak: "nonempty-stdout", expected: "200\n", nearMissOutput: "503\n", positive: [],
  nearMiss: [{ path: "report.mjs", text: "console.log(503);\n" }] };

for (const phase of ["before dispatch", "after the writer starts", "after measuring a failed candidate"])
test("a restart preserves the HTTP requirement " + phase, async t => {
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
  const measure = phase === "after measuring a failed candidate";
  const reason = measure ? /measured.*owner/i : phase === "after the writer starts" ? /started.*owner/i : /HTTP/i;
  if (phase !== "before dispatch") {
    const job = { id: "observation", pin: gate.pin, sourceId: gate.sourceId, base, writeScopes: ["routes.json"] };
    workers.set(job.id, job);
    assert.ok(gate.ready(job));
    if (measure) {
      // Exercise legacy measurements that predate the startup record too.
      job.reviewed = head;
      gate.measure(job, { head });
      assert.equal(gate.outcome().outcomes[0].state, "FAILED");
      const row = db.prepare("SELECT evidence FROM trials WHERE attempt=?").get(job.attempt);
      assert.equal(JSON.parse(row.evidence).wire.status, 503);
    } else {
      assert.throws(() => gate.recordStart({ ...job }));
      gate.recordStart(job);
      gate.recordStart(job);
      assert.equal(db.prepare("SELECT count(*) AS n FROM implementation_starts").get().n, 1);
      assert.equal(db.prepare("SELECT count(*) AS n FROM attempts").get().n, 0);
    }
  }
  gate.close();
  gate = runner(project, new Map());
  const pin = gate.pin;
  assert.notEqual(pin, first.pin);
  assert.equal(gate.outcome().preflight, "READY");
  const count = () => db.prepare("SELECT count(*) AS n FROM plans").get().n;
  const before = count();
  assert.throws(() => gate.propose({ pin, checks: [command] }), reason);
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
  assert.throws(() => gate.propose({ pin: gate.pin, checks: [command] }), reason);
  if (phase !== "before dispatch") {
    gate.close();
    writeFileSync(join(cwd, "note"), "Later change on a sibling branch\n");
    const sibling = commit("Unrelated change");
    assert.equal(laterBase(cwd, head, sibling), false);
    assert.equal(laterBase(cwd, base, sibling), true);
    assert.equal(laterBase(cwd, sibling, sibling), false);
    gate = runner(project, new Map());
    assert.equal(gate.outcome().preflight, "READY");
    assert.throws(() => gate.propose({ pin: gate.pin, checks: [command] }), reason);
    gate.close();
    git("switch", "--detach", "-q", head);
    writeFileSync(join(cwd, "note"), "After the unaccepted candidate\n");
    const later = commit("Even a descendant does not prove acceptance");
    assert.equal(laterBase(cwd, head, later), true);
    gate = runner(project, new Map());
    assert.equal(gate.outcome().preflight, "READY");
    assert.throws(() => gate.propose({ pin: gate.pin, checks: [command] }), reason);
    assert.deepEqual(db.prepare("SELECT * FROM acceptances").all(), []);
  }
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
