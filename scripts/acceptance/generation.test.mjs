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
  const prior = { pin: gate.pin, sourceId: gate.sourceId, base, id: "prior", readScopes: ["text"], writeScopes: ["text"] };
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
  const db = new DatabaseSync(join(state, "acceptance.sqlite"), { readOnly: true });
  t.after(() => db.close());
  const noWrite = () => assert.deepEqual(db.prepare("SELECT receipt FROM acceptances").all(), []);
  const [good] = (await gate.rank()).choices;
  assert.equal(good.candidate.id, "current");
  const unexpected = () => assert.fail("An invalid binding reached the independent authorization step.");
  for (const [w, reason] of [[prior, /Different plan/], [stale[1], /Different source/],
    [stale[2], /Different base/], [unbound, /No current admission/]]) {
    const invalid = { pin: gate.pin, candidate: { ...good.candidate, id: w.id } };
    assert.deepEqual((await gate.rank()).choices, [good]);
    assert.equal(gate.nominate(invalid).selected, null);
    assert.throws(() => gate.accept(invalid, unexpected), reason);
    noWrite();
  }
  // Also invalidate a previously legitimate nomination immediately before
  // the write. Each case keeps the observed revision and attempt unchanged.
  for (const [change, reason] of [[{ base: head }, /Different base/], [{ pin: prior.pin }, /Different plan/],
    [{ sourceId: "other" }, /Different source/], [{ writeScopes: ["different"] }, /Different scope/],
    [{ readScopes: ["more"] }, /No current admission/]]) {
    const saved = { ...current };
    assert.deepEqual((await gate.rank()).choices, [good]);
    assert.deepEqual(gate.nominate(good).selected, good);
    Object.assign(current, change);
    assert.throws(() => gate.accept(good, unexpected), reason);
    noWrite();
    assert.equal(gate.evidence(current), null);
    assert.deepEqual((await gate.rank()).eligible, []);
    Object.assign(current, saved);
  }
  assert.deepEqual((await gate.rank()).choices, [good]);
  assert.deepEqual(gate.nominate(good).selected, good);
  workers.set(current.id, structuredClone(current));
  assert.throws(() => gate.accept(good, unexpected), /No current admission/);
  assert.deepEqual((await gate.rank()).eligible, []);
  assert.deepEqual(db.prepare("SELECT worker FROM attempts WHERE pin=?").all(gate.pin).map(r => r.worker), ["current"]);
  noWrite();
});
