// Real Git, runner and SQLite. This diagnostic has no client or signing authority.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { bindRequest } from "../supervisor.mjs";
import { runner } from "./runner.mjs";

test("I05/I06 a correct Git tree needs a current assignment before measurement and ranking", async t => {
  const state = realpathSync(mkdtempSync(join(tmpdir(), "uc-generation-")));
  const cwd = join(state, "repo"), request = join(state, "request");
  t.after(() => rmSync(state, { recursive: true, force: true }));
  mkdirSync(cwd);
  const git = (...args) => execFileSync("/usr/bin/git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
  git("init", "-q", "--template=");
  writeFileSync(join(cwd, "text"), "before");
  git("add", "text");
  git("-c", "user.name=Diagnostic", "-c", "user.email=local@example.invalid", "commit", "-qm", "Before");
  const base = git("rev-parse", "HEAD");
  writeFileSync(request, 'Write text exactly "correct"', { mode: 0o600 });
  const project = { state, cwd, workspaceId: "local", teamRunId: "local" };
  bindRequest(project, request);
  const workers = new Map();
  let gate = runner(project, workers);
  const prior = { pin: gate.pin, sourceId: gate.sourceId, base, id: "prior", writeScopes: ["text"] };
  workers.set(prior.id, prior);
  assert.ok(gate.ready(prior));
  writeFileSync(join(cwd, "text"), "correct");
  git("add", "text");
  const head = git("write-tree");
  prior.reviewed = head;
  gate.measure(prior, { head });
  assert.equal(gate.outcome().eligible.length, 1);
  gate.close();
  gate = runner(project, workers);
  t.after(() => gate.close());
  assert.notEqual(gate.pin, prior.pin);
  const current = { ...prior, pin: gate.pin, id: "current", attempt: undefined };
  const stale = [prior, { ...current, id: "source", sourceId: "different" }, { ...current, id: "base", base: head }];
  for (const w of stale) {
    workers.set(w.id, w);
    assert.equal(gate.ready(w), false);
    gate.measure(w, { head });
    assert.equal(gate.evidence(w), null);
  }
  const unbound = { ...current, id: "unbound" };
  workers.set(unbound.id, unbound);
  gate.measure(unbound, { head });
  assert.deepEqual((await gate.rank()).eligible, []);
  workers.set(current.id, current);
  assert.ok(gate.ready(current));
  gate.measure(current, { head });
  assert.deepEqual((await gate.rank()).choices.map(c => c.candidate.id), ["current"]);
  for (const change of [{ base: head }, { pin: prior.pin }, { sourceId: "other" }, { writeScopes: ["different"] }]) {
    const saved = { ...current };
    Object.assign(current, change);
    assert.equal(gate.evidence(current), null);
    assert.deepEqual((await gate.rank()).eligible, []);
    Object.assign(current, saved);
  }
  workers.set(current.id, structuredClone(current));
  assert.deepEqual((await gate.rank()).eligible, []);
  const db = new DatabaseSync(join(state, "acceptance.sqlite"), { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT worker FROM attempts WHERE pin=?").all(gate.pin).map(r => r.worker), ["current"]);
    assert.deepEqual(db.prepare("SELECT receipt FROM acceptances").all(), []);
  } finally { db.close(); }
});
