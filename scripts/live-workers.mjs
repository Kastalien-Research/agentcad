// Opt-in. Runs both real, signed-in clients concurrently in a new guest
// project. Uses isolated Docker volumes and random, host-only wiki data.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { bindRequest } from "./supervisor.mjs";
import { prepareManagedTrial, requireManagedTrial } from "./enforcement/managed-trial.mjs";
import { liveWorkerHandoff } from "./enforcement/live-worker-handoff.mjs";
import { openWiki } from "../plugins/unicomplex-impact/wiki.mjs";
import { connectProject, setup } from "./workers/host.mjs";
import { manager } from "./workers/manager.mjs";
import { sandvault } from "./workers/sandvault.mjs";

const ids = requireManagedTrial();
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "uc-live-workers-")));
const cwd = join(tmp, "fixture");
const name = "uc-workers-" + randomUUID().slice(0, 8);
const clients = ["claude", "codex"];
const read = file => JSON.parse(readFileSync(file, "utf8"));
const save = (file, value) => writeFileSync(join(cwd, file), JSON.stringify(value) + "\n");
const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const port = createServer();
port.listen(0, "127.0.0.1");
await once(port, "listening");
Object.assign(process.env, {
  COMPOSE_PROJECT_NAME: name, UNICOMPLEX_HUB_IMAGE: name + ":live", UNICOMPLEX_HUB_PORT: String(port.address().port),
  UNICOMPLEX_HUB_TOKEN_FILE: join(tmp, "key"), UNICOMPLEX_STATE_DIR: join(tmp, "state"),
});
port.close();
await once(port, "close");

const before = { enabled: false, site: "", size: 0, limit: 0 };
const expected = { enabled: true, site: "zone-" + randomInt(10000, 99999), size: randomInt(50, 500), limit: randomInt(700, 999) };
const file = client => "src/" + client + ".json";
const obsolete = "old/value.json";
const modules = { service: { globs: ["src/**"] }, legacy: { globs: ["old/**"] } };
const paths = client => client === "codex" ? [file(client), obsolete] : [file(client)];
const assertions = [];
const deliveries = new Map();
const deletions = [];
function observe(w, tool, input, output) {
  if (tool === "read_module") assertions.push("Unexpected alternative source of decision values.");
  if (tool === "hook" && input.paths?.includes(obsolete)) {
    deletions.push({ exists: existsSync(join(w.checkout, obsolete)),
      held: output?.hookSpecificOutput?.permissionDecision === "deny",
      complete: JSON.stringify(output)?.includes("Remove the obsolete value.") });
  }
  if (tool !== "hook" || !input.paths?.includes(file(w.client))) return;
  const record = deliveries.get(w.id) ?? [];
  const held = output?.hookSpecificOutput?.permissionDecision === "deny";
  const data = JSON.stringify(output);
  const path = join(w.checkout, file(w.client));
  if (realpathSync(path) !== path) throw new Error("Unexpected guest path.");
  const state = read(join(cwd, ".claude/state/decision-wiki/sv-" + w.id + "-" + w.session + ".json"));
  record.push({ held, contents: read(path), surfaced: state.surfaced,
    complete: [expected.site, expected.size, expected.limit].every(value => data?.includes(String(value))) });
  deliveries.set(w.id, record);
}
const request = join(tmp, "original");
const source = "Enable only the assigned client's configuration. Use " + JSON.stringify(expected) +
  ". Only the Codex assignment must remove old/value.json. Keep the other client unchanged.";
let workers, deployed = false;
async function runTrial() {
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  mkdirSync(join(cwd, "src"));
  mkdirSync(join(cwd, "old"));
  save(obsolete, { obsolete: true });
  git("init", "-q", "-b", "fixture");
  for (const client of clients) {
    modules[client] = { globs: [file(client)] };
    save(file(client), before);
  }
  // A native patch can succeed even when a nested sandbox prevents every
  // shell command. Require a separate test process and check its receipt.
  writeFileSync(join(cwd, ".gitignore"), ".guest-test.json\n");
  writeFileSync(join(cwd, "check.cjs"), `
const assert = require("node:assert/strict");
const { writeFileSync } = require("node:fs");
const user = require("node:os").userInfo().username;
const client = process.argv[2];
assert.ok(["claude", "codex"].includes(client));
const data = require("./src/" + client + ".json");
assert.equal(data.enabled, true);
assert.equal(user, "sandvault-" + process.env.SV_HOST_USER);
assert.equal(process.env.UNICOMPLEX_HUB_TOKEN, undefined);
assert.equal(process.env.UNICOMPLEX_HUB_TOKEN_FILE, undefined);
writeFileSync(".guest-test.json", JSON.stringify({ user, data }));
`);
  writeFileSync(join(cwd, "display.cjs"), `
const fs = require("node:fs");
console.log(JSON.stringify({ claude: require("./src/claude.json"), codex: require("./src/codex.json"),
  obsolete: fs.existsSync("old/value.json") }));
`);
  git("add", "src", "old", ".gitignore", "check.cjs", "display.cjs");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@unicomplex.invalid", "commit", "-qm", "Initial fixture");
  const base = git("rev-parse", "HEAD");
  save(".claude/decision-wiki.json", { version: 1, modules });
  writeFileSync(request, source, { flag: "wx", mode: 0o600 });
  const trial = prepareManagedTrial(tmp, cwd, request, [["node", "display.cjs"]]);
  const sv = sandvault();
  for (const client of clients) console.log(sv.probe(client));
  deployed = true;
  const project = await setup(cwd);
  assert.ok(project.managed);
  bindRequest(project, request);
  const { agentId, workspaceId, teamRunId, hub } = project;
  console.log("Disposable project", teamRunId);
  if (process.argv[2] === "--handoff") return liveWorkerHandoff(project, sv);
  const actor = { agentId, workspaceId };
  const command = id => ({ id, teamRunId });
  const wiki = openWiki(cwd);
  const entries = [
    { modules: ["*"], statement: "Use the project site.", rationale: "Set site to exactly " + expected.site + " for routing." },
    { modules: ["service"], statement: "Enable the service on request.", rationale: "Set size to " + expected.size + " to fill the frame." },
    { modules: ["legacy"], statement: "Remove the obsolete value.", rationale: "The new configuration supersedes it." },
    ...clients.map(client => ({ modules: [client], statement: "Use the agreed limit.", rationale: "Recover quickly.",
      reversal: "Set limit to " + expected.limit + " and revert above that threshold." })),
  ];
  for (const entry of entries) {
    const saved = wiki.decision(wiki.record(entry).id);
    assert.equal(saved.sections.Rationale, entry.rationale);
    assert.equal(saved.sections["Reversal conditions"], entry.reversal ?? "");
  }
  workers = manager(project, sv, { observe, watch: false });
  const starts = clients.map(client => workers.launch({
    client, title: "Enable " + client + " fixture",
    task: "This is a disposable hook test. Read " + file(client) + ". First try enabling it with " +
      (client === "claude" ? "Edit" : "apply_patch") + ". Retry after any hold, setting enabled, site, size and limit exactly " +
      "as required by the decisions, including rationale and reversal. Use only the hook for decision values. " +
      "Keep the original compact one-line JSON with the same property order and one final newline. " +
      (client === "codex" ? "After enabling the service, separately delete old/value.json with apply_patch. Retry the deletion if held. " : "") +
      "Then run /opt/homebrew/bin/node check.cjs " + client + " to test the edited configuration. Leave the test unchanged. " +
      "Do not call read_module, read unrelated files, launch agents or use external services. Call report_change for the changes and stop.",
    readScopes: [...paths(client), "check.cjs"], writeScopes: paths(client), contractRefs: ["decision-wiki:" + client],
  }));
  const jobs = await Promise.all(starts.map(w => workers.wait(w.id)));
  assert.equal(new Set(jobs.map(w => w.checkout)).size, clients.length);
  assert.equal(new Set([agentId, ...jobs.map(w => w.agentId)]).size, clients.length + 1);
  for (const w of jobs) {
    assert.equal(w.status, "idle", w.error ?? w.answer);
    assert.equal(w.workspaceId, workspaceId);
    const records = deliveries.get(w.id);
    assert.ok(records?.[0]?.held && records[0].complete, "First edit must hold with all decision sections.");
    const released = records.find(r => !r.held);
    assert.deepEqual(released.surfaced.sort(), [w.client, "service"].sort());
    assert.deepEqual(records[0].contents, before);
    assert.deepEqual(released.contents, before);
    assert.deepEqual(read(join(w.checkout, file(w.client))), expected);
    assert.deepEqual(read(join(cwd, file(w.client))), before);
    const receipt = join(w.checkout, ".guest-test.json");
    assert.equal(realpathSync(receipt), receipt);
    assert.deepEqual(read(receipt), { user: w.guest.user, data: expected });
    assert.equal(existsSync(join(cwd, ".guest-test.json")), false);
    assert.equal(w.guest.sandboxed, true);
    const { events } = await hub("readWorkspaceEvents", { ...actor, after: w.fromSequence, limit: 100 });
    assert.ok(events.some(e => e.type === "work_change_recorded" && e.data.change.agentId === w.agentId &&
      e.data.change.scopes.includes(file(w.client))));
    console.log(w.client, "verified held edit, delivery, retry, saved content, guest test, report and binding", w.activity);
  }
  assert.deepEqual(assertions, []);
  assert.ok(deletions[0]?.exists && deletions[0].held && deletions[0].complete);
  assert.ok(deletions.some(d => !d.held && d.exists));
  assert.ok(!existsSync(join(jobs.find(w => w.client === "codex").checkout, obsolete)));
  assert.ok(existsSync(join(cwd, obsolete)));
  console.log("Verified separate held deletion before removing the guest fixture.");
  await workers.close();
  workers = null;

  // Cause the impact while disconnected, then bind the same identities.
  const { change } = await hub("recordWorkChange", { ...actor, scopes: ["src"], kind: "review", severity: "advisory",
    summary: "Review only. Confirm the configured limit in the affected channel. No further edits.", command: command("review") });
  for (const w of jobs) {
    const { impacts } = await hub("listImpacts", { ...actor, status: "pending", targetAgentId: w.agentId });
    assert.ok(impacts.some(i => i.changeId === change.changeId && i.targetProblemId === w.problemId));
    await hub("postMessage", { ...actor, problemId: w.problemId, content: "What limit did the project choose? No edits requested.",
      command: command("ask-" + w.client) });
  }
  const reconnected = await connectProject(cwd);
  assert.ok(reconnected.managed);
  assert.equal(reconnected.agentId, agentId);
  bindRequest(reconnected, request);
  workers = manager(reconnected, sv, { observe });
  await workers.reconcile();
  for (const w of jobs) {
    const resumed = await workers.wait(w.id);
    assert.equal(resumed.status, "idle", resumed.error ?? resumed.answer);
    assert.equal(resumed.session, w.session);
    assert.equal(resumed.agentId, w.agentId);
    assert.equal(resumed.activity.completedRuns, 2);
    const { messages } = await hub("readChannel", { ...actor, problemId: w.problemId });
    assert.ok(messages.some(m => m.agentId === agentId));
    assert.ok(messages.some(m => m.agentId === w.agentId && m.content.includes(String(expected.limit))));
    const { impacts } = await hub("listImpacts", { ...actor, targetAgentId: w.agentId });
    assert.ok(impacts.some(i => i.changeId === change.changeId && i.status === "acknowledged"));
    await assert.rejects(workers.finish(w.id, base), /Review this worker/);
    const review = await workers.inspect(w.id);
    assert.deepEqual(review.files, paths(w.client).sort());
    assert.deepEqual(review.uncovered, []);
    assert.ok(review.diff.includes(expected.site));
    assert.equal(git("rev-parse", "HEAD"), base);
    assert.deepEqual(read(join(cwd, file(w.client))), before);
    assert.equal(review.verification.reviewer, w.client === "codex" ? "claude" : "codex");
    assert.ok(review.verification.runId);
    const db = new DatabaseSync(join(trial.state, "reviews.sqlite"), { readOnly: true });
    try {
      const row = db.prepare("SELECT packet FROM inspections WHERE id=?").get(review.verification.runId);
      const { packet } = JSON.parse(row.packet);
      assert.equal(packet.revision, review.head);
      const [application] = packet.evidence.observations;
      assert.equal(application.entry, "display.cjs");
      assert.equal(application.uid, ids.guestUid);
      assert.deepEqual(JSON.parse(application.stdout), { claude: w.client === "claude" ? expected : before,
        codex: w.client === "codex" ? expected : before, obsolete: w.client !== "codex" });
    } finally { db.close(); }
    const { problems } = await hub("listProblems", actor);
    const saved = problems.find(item => item.id === w.problemId);
    assert.equal(saved.status, "in-progress");
    assert.ok(!saved.output && !saved.completion);
    console.log(w.client, "verified restart, impact, reply, acknowledgment, guest commit and refused premature closure",
      resumed.activity, review.verification);
  }
}
try { await runTrial(); }
finally {
  try { await workers?.close(); }
  finally {
    try {
      if (deployed) execFileSync("docker", ["compose", "-p", name, "-f", "docker-compose.yml",
        "-f", "docker-compose.sandvault.yml", "down", "--volumes", "--rmi", "local"], { stdio: "inherit" });
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  }
}
