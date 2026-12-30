// Port of the enforcement draft's setup diagnostic to the active runner.
// Uses a private request, a local Git repository and the policy reader.
// No signer, worker process, service or acceptance is involved.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { applicationPolicy, managedPolicy } from "../enforcement/authority.mjs";
import { observationSetup } from "../enforcement/coverage.mjs";
import { applicationEnvironment } from "../enforcement/dependencies.mjs";
import { bindRequest } from "../supervisor.mjs";
import { createBridge } from "../workers/bridge.mjs";
import { requestAt } from "./proposals.mjs";
import { runner } from "./runner.mjs";

test("ordinary requests name missing setup without disabling investigation or exact files", async t => {
  const state = realpathSync(mkdtempSync(join(tmpdir(), "uc-setup-")));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const cwd = join(state, "repo"), request = join(state, "request.txt");
  mkdirSync(cwd);
  const git = (...args) => execFileSync("/usr/bin/git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  git("init", "-q", "--template=");
  git("-c", "user.name=Setup", "-c", "user.email=setup@example.invalid", "commit", "--allow-empty", "-qm", "Base");
  const empty = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "report"), "pending");
  git("add", "report");
  git("-c", "user.name=Setup", "-c", "user.email=setup@example.invalid", "commit", "-qm", "Existing report");
  const base = git("rev-parse", "HEAD");
  const project = { cwd, state, agentId: "supervisor", workspaceId: "local", teamRunId: "local",
    url: "http://127.0.0.1:1/mcp/modern", managed: true };
  const source = "Fix the crash when the config file is missing";
  const configure = value => {
    writeFileSync(request, value, { mode: 0o600 });
    bindRequest(project, request);
    const workers = new Map();
    const gate = runner(project, workers);
    t.after(() => gate.close());
    const worker = { id: "writer", base, pin: gate.pin, sourceId: gate.sourceId, writeScopes: ["report"] };
    workers.set(worker.id, worker);
    return { gate, worker };
  };

  const { gate, worker } = configure(source);
  assert.equal(gate.ready(worker), false);
  const held = gate.outcome();
  assert.equal(held.preflight, "HOLD");
  assert.deepEqual(held.writeScopes, []);
  assert.equal(held.gaps[0].text, source);
  assert.match(held.gaps[0].reason, /managed verifier/i);
  assert.deepEqual((await gate.rank()).eligible, []);
  const read = createBridge(undefined, { cwd, base, readScopes: ["report", "config.json"], writeScopes: [],
    leaseUntil: new Date(Date.now() + 60000).toISOString() });
  assert.equal(await read("read_source", { file: "report" }), "pending");
  assert.equal(await read("read_source", { file: "config.json" }), null);
  await assert.rejects(read("read_source", { file: "private" }), /outside assigned read scopes/i);

  const save = (file, data) => writeFileSync(join(state, file), JSON.stringify(data), { mode: 0o600 });
  save("enrollment.json", { workspaceId: project.workspaceId, teamRunId: project.teamRunId, supervisor: project.agentId,
    credential: "unused", pauseFile: join(state, "pause"), hub: project.url });
  const settings = { clientUid: process.getuid(), guestUid: process.getuid() + 1, repository: join(cwd, ".git"),
    base, managedRequest: request };
  save("policy.json", settings);
  const policy = managedPolicy(state, project);
  assert.equal(applicationEnvironment({ ...policy, base: empty }), undefined);
  assert.throws(() => applicationEnvironment({ ...policy, base: "f".repeat(40) }));

  // Exercise only the verifier's setup check with its parsed configuration.
  // No application can run and a policy alone cannot approve the plan.
  const missing = observationSetup(project, requestAt(cwd, source, base), { authority: { policy } });
  assert.match(missing.reason, /no approved application for this project/i);
  const applications = [["node", "report.mjs"]];
  save("policy.json", { ...settings, applications });
  assert.deepEqual(applicationPolicy(state, project, source), applications);
  assert.throws(() => applicationPolicy(state, project, "changed"), /binding/);
  assert.equal(gate.ready(worker), false);

  const exact = configure('Write report exactly "approved"');
  assert.equal(exact.gate.outcome().preflight, "READY");
  assert.ok(exact.gate.ready(exact.worker));
  writeFileSync(request, source);
  assert.equal(exact.gate.ready(exact.worker), false);
  assert.equal(gate.ready(worker), false);
  const db = new DatabaseSync(join(state, "acceptance.sqlite"), { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT * FROM implementation_starts").all(), []);
    assert.deepEqual(db.prepare("SELECT * FROM acceptances").all(), []);
  } finally { db.close(); }
});
