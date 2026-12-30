// Check the negative half of an upgrade with two actual installations.
// No signed approval, fake executable or workstation service is used.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { requireEvaluator } from "../../plugins/unicomplex-impact/accepted.mjs";
import { bindRequest } from "../supervisor.mjs";
import { previousCommit, previousInstallation } from "./previous.mjs";
import { managedEvaluator, runner } from "./runner.mjs";

const state = realpathSync(mkdtempSync(join(tmpdir(), "uc-version-")));
try {
  const cwd = join(state, "project"), request = join(state, "request");
  mkdirSync(cwd);
  const git = (...args) => execFileSync("/usr/bin/git", args, { cwd, encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"], timeout: 5000,
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
  const commit = text => {
    writeFileSync(join(cwd, "label"), text);
    git("add", "label");
    git("-c", "user.name=Trial", "-c", "user.email=trial@example.invalid", "commit", "-qm", text);
    return git("rev-parse", "HEAD");
  };
  git("init", "--template=", "-q", "-b", "trial");
  const base = commit("before");
  const project = { cwd, state, workspaceId: "version", teamRunId: "version" };
  writeFileSync(request, 'Write label exactly "after"', { mode: 0o600 });
  bindRequest(project, request);
  function observe(start) {
    const gate = start(project, new Map());
    let db;
    try {
      const result = gate.outcome();
      assert.equal(result.preflight, "READY");
      db = new DatabaseSync(join(state, "acceptance.sqlite"), { readOnly: true });
      const { provenance, manifest } = db.prepare("SELECT provenance, manifest FROM generations JOIN plans USING(pin) WHERE pin=?")
        .get(result.pin);
      assert.equal(db.prepare("SELECT count(*) AS n FROM trials WHERE pin=? AND attempt IS NULL").get(result.pin).n, 3);
      assert.equal(db.prepare("SELECT count(*) AS n FROM acceptances").get().n, 0);
      return { ...JSON.parse(provenance), manifest: JSON.parse(manifest) };
    } finally { db?.close(); gate.close(); }
  }
  const previous = await previousInstallation(state);
  const old = observe(previous.runner);
  assert.equal(old.manifest.base, base);
  assert.doesNotThrow(() => requireEvaluator(old, observe(previous.runner)));
  for (const head of [base, "next"]) {
    const revision = head === base ? head : commit("after");
    const current = observe(runner);
    assert.deepEqual(current.manifest, { ...old.manifest, base: revision });
    assert.notEqual(current.collector, old.collector);
    assert.equal(current.evaluator, managedEvaluator().evaluator);
    assert.equal(current.collector, managedEvaluator().collector);
    assert.throws(() => requireEvaluator(old, current), /review_worker/);
  }
  console.log(JSON.stringify({ previousCommit, sameVersion: "matched", beforeApply: "held",
    afterApply: "held", acceptances: 0, signedRenewal: "UNVERIFIED" }));
} finally { rmSync(state, { recursive: true, force: true }); }
