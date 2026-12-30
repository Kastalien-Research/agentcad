// Direct Git and runner diagnostic. No client or completion claim.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { bindRequest } from "../supervisor.mjs";
import { measureManaged } from "../enforcement/observer.mjs";
import { runner } from "./runner.mjs";

test("real Git deletion requires an existing tracked target and rejects truncation and replacement", async t => {
  const state = realpathSync(mkdtempSync(join(tmpdir(), "uc-git-check-")));
  const cwd = join(state, "project"), file = "old/a.json", request = join(state, "request");
  t.after(() => rmSync(state, { recursive: true, force: true }));
  mkdirSync(join(cwd, "old"), { recursive: true });
  const git = (...args) => execFileSync("/usr/bin/git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
  git("init", "-q", "--template=");
  writeFileSync(join(cwd, file), "original\n");
  git("add", file);
  git("-c", "user.name=Example", "-c", "user.email=trial@example.invalid", "commit", "-qm", "Original");
  const base = git("rev-parse", "HEAD");
  const project = { state, cwd, workspaceId: "workspace", teamRunId: "team" };
  const workers = new Map();
  const start = name => {
    const managedSource = "Delete " + JSON.stringify(name);
    writeFileSync(request, managedSource, { mode: 0o600 });
    bindRequest(project, request);
    const gate = runner(project, workers);
    t.after(() => gate.close());
    return { gate, managedSource };
  };
  assert.notEqual(start("old/missing.json").gate.outcome().preflight, "READY");
  const { gate, managedSource } = start(file);
  assert.equal(gate.outcome().preflight, "READY");
  const w = { id: "inspection", base, pin: gate.pin, sourceId: gate.sourceId, writeScopes: [file] };
  workers.set(w.id, w);
  assert.ok(gate.ready(w));
  const plan = gate.measurementPlan();
  const readback = () => {
    w.reviewed = git("write-tree");
    gate.measure(w, { head: w.reviewed });
    return () => measureManaged({ ...project, managedSource },
      { dir: cwd, tree: w.reviewed, changed: [file], base }, plan);
  };
  for (const text of ["original\n", "", "changed\n"]) {
    writeFileSync(join(cwd, file), text);
    git("add", file);
    const inspect = readback();
    assert.equal(gate.outcome().outcomes[0].state, "FAILED");
    assert.deepEqual((await gate.rank()).eligible, []);
    assert.throws(inspect, /ineligible/);
  }
  rmSync(join(cwd, file));
  git("add", "-u", "--", file);
  const inspect = readback();
  assert.equal(git("ls-tree", w.reviewed, "--", file), "");
  const [local] = gate.evidence(w);
  const [independent] = inspect();
  assert.deepEqual(local.actual, [file, "absent"]);
  assert.deepEqual(independent.actual, local.actual);
  assert.notEqual(independent.observation.trial, local.observation.trial);
  assert.deepEqual(independent.controls.map(c => c.actual), [[file, "absent"], [file], [file, "present"]]);
  assert.deepEqual(independent.controls.map(c => c.observation.reason), [null, "missing", "mismatch"]);
  // A completed deletion cannot admit a second worker. Publication of
  // the original result still needs the current runner's controls.
  git("-c", "user.name=Example", "-c", "user.email=trial@example.invalid", "commit", "-qm", "Delete");
  const restarted = start(file).gate;
  assert.notEqual(restarted.outcome().preflight, "READY");
  Object.assign(w, { pin: restarted.pin, base: git("rev-parse", "HEAD") });
  assert.equal(restarted.ready(w), false);
  assert.deepEqual((await restarted.rank()).eligible, []);
  const view = new DatabaseSync(join(state, "acceptance.sqlite"), { readOnly: true });
  try {
    const controls = pin => view.prepare("SELECT evidence FROM trials WHERE pin=? AND attempt IS NULL ORDER BY rowid")
      .all(pin).map(row => JSON.parse(row.evidence));
    const previous = controls(gate.pin), current = controls(restarted.pin);
    assert.deepEqual(current.map(c => c.actual), [[file, "absent"], [file], [file, "present"]]);
    assert.deepEqual(current.map(c => c.observation.reason), [null, "missing", "mismatch"]);
    assert.ok(current.every(c => !previous.some(p => p.observation.trial === c.observation.trial)));
    const inventory = pin => view.prepare("SELECT inventory FROM plans WHERE pin=?").get(pin).inventory;
    assert.ok(inventory(gate.pin));
    assert.equal(inventory(restarted.pin), inventory(gate.pin));
    assert.deepEqual(view.prepare("SELECT receipt FROM acceptances").all(), []);
  }
  finally { view.close(); }
});
