// Setup diagnostics only. No client, account, reviewer or completion.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bindRequest } from "../supervisor.mjs";
import { applicationPolicy } from "./authority.mjs";
import { applicationEnvironment } from "./dependencies.mjs";
import { directFiles } from "./direct-files.mjs";

test("ordinary requests name missing setup without disabling investigation or exact files", t => {
  const state = realpathSync(mkdtempSync(join(tmpdir(), "uc-setup-")));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const cwd = join(state, "repo"), request = join(state, "request.txt");
  mkdirSync(cwd);
  const git = (...args) => execFileSync("/usr/bin/git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  git("init", "-q", "--template=");
  git("-c", "user.name=Setup", "-c", "user.email=setup@example.invalid", "commit", "--allow-empty", "-qm", "Base");
  const base = git("rev-parse", "HEAD");
  const project = { cwd, state, agentId: "supervisor", workspaceId: "local", teamRunId: "local",
    url: "http://127.0.0.1:1/mcp/modern", managed: true, authorize: () => true };
  const source = "Fix the crash when the config file is missing";
  const configure = value => {
    writeFileSync(request, value, { mode: 0o600 });
    bindRequest(project, request);
    const gate = directFiles(project);
    const worker = { base, pin: gate.pin, sourceId: gate.sourceId, writeScopes: ["report"] };
    return { gate, worker };
  };
  const { gate, worker } = configure(source);
  assert.equal(gate.ready(worker), false);
  assert.match(gate.refusal(worker), /managed verifier/i);
  const save = (file, data) => writeFileSync(join(state, file), JSON.stringify(data), { mode: 0o600 });
  save("enrollment.json", { workspaceId: "local", teamRunId: "local", supervisor: project.agentId,
    credential: "unused", pauseFile: join(state, "pause"), hub: project.url });
  const policy = { clientUid: process.getuid(), guestUid: process.getuid() + 1, repository: join(cwd, ".git"),
    base, managedRequest: request };
  // An empty approved commit needs no packages. A missing object must
  // still prevent the application from being prepared.
  assert.equal(applicationEnvironment(policy), undefined);
  assert.throws(() => applicationEnvironment({ ...policy, base: "f".repeat(40) }));
  save("policy.json", policy);
  assert.throws(() => applicationPolicy(state, project, source), /no approved application for this project/i);
  const applications = [["node", "report.mjs"]];
  save("policy.json", { ...policy, applications });
  assert.deepEqual(applicationPolicy(state, project, source), applications);
  assert.throws(() => applicationPolicy(state, project, "changed"), /binding/);
  const exact = configure('Write report exactly "approved"');
  assert.ok(exact.gate.ready(exact.worker));
  assert.equal(gate.ready(worker), false);
});
