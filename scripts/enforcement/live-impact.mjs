// node scripts/enforcement/live-impact.mjs from the checkout after pnpm build:wiki.
// Run the candidate plugin as real native hooks. No calls to a hook entry point,
// injected replies, queue substitutes, global plugin installation or trust changes.
import { trialPin } from "./trial-pin.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync, chmodSync, existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync,
  statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { enableProject, projectLocation } from "../../plugins/unicomplex-impact/project.mjs";
import { findHostCodex } from "../host-codex.mjs";
import { setup } from "../workers/host.mjs";
import { hookFlags } from "./session-hooks.mjs";

const repo = realpathSync(join(import.meta.dirname, "../.."));
const plugin = join(repo, "plugins/unicomplex-impact");
const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-live-impact-")));
const cwd = join(root, "shop");
const home = join(root, "codex");
const evidence = mkdtempSync(join(process.env.UNICOMPLEX_EVIDENCE_DIR || tmpdir(), "uc-impact-evidence-"));
console.log("Private direct-use evidence", evidence);
// Retain only public task data, tool identities, denial receipts, the Hub
// journal and observations of the disposable files. Never keep raw CLI logs.
function save(name, data) {
  const token = process.env.UNICOMPLEX_HUB_TOKEN;
  let json = JSON.stringify({ at: new Date().toISOString(), ...data });
  if (token) json = json.replaceAll(token, "[redacted]");
  appendFileSync(join(evidence, name + ".jsonl"), json + "\n", { mode: 0o600 });
}
function snapshot(label, file) {
  const contents = readFileSync(join(cwd, file));
  save("files", { label, file, mtime: statSync(join(cwd, file)).mtime, sha256: createHash("sha256").update(contents).digest("hex"),
    labelText: /^zone-[a-z0-9]+\n$/.test(contents.toString()) ? contents.toString() : "[unexpected contents]" });
}
const name = "uc-impact-" + randomUUID().slice(0, 10);
const codex = findHostCodex();
const children = new Set();
const signal = new AbortController();
const interrupt = () => signal.abort(new Error("Live handoff interrupted"));
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);

function launch(bin, args, env = process.env) {
  const child = spawn(bin, args, { cwd, env, detached: true, stdio: "pipe" });
  children.add(child);
  child.stdin.on("error", () => {});
  child.on("error", err => signal.abort(err));
  // Never print a transcript, environment or access token on a failed run.
  child.stderr.resume();
  return child;
}
async function stop(child) {
  if (!children.delete(child) || !child.pid) return;
  const terminate = sig => {
    try { process.kill(-child.pid, sig); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
  };
  const exited = child.exitCode === null && child.signalCode === null ? once(child, "exit") : Promise.resolve();
  terminate("SIGTERM");
  await Promise.race([exited, delay(1500)]);
  terminate("SIGKILL");
}

function startClient(role, client, flags, project, prompt) {
  const url = new URL("/mcp", project.url).href;
  const child = client === "codex" ? launch(codex, ["--ask-for-approval", "never", "exec",
    "--no-subagents", "--no-read-memories", "--ignore-user-config", "--web-search", "disabled",
    "--disable", "plugins", "--disable", "apps", "--sandbox", "workspace-write", "--json",
    "-c", "mcp_servers.unicomplex.url=" + JSON.stringify(url),
    "-c", 'mcp_servers.unicomplex.bearer_token_env_var="UNICOMPLEX_HUB_TOKEN"',
    "-c", "mcp_servers.unicomplex.required=true", ...flags, "-"]) :
    launch(join(homedir(), ".local/bin/claude"), [
      "-p", "--session-id", randomUUID(), "--no-session-persistence", "--plugin-dir", plugin,
      "--setting-sources", "", "--strict-mcp-config", "--mcp-config", JSON.stringify({
        mcpServers: { unicomplex: { type: "http", url, headers: { Authorization: "Bearer $" + "{UNICOMPLEX_HUB_TOKEN}" } } },
      }), "--tools", "Read,Edit", "--allowedTools", "Read", "Edit", "mcp__unicomplex__thoughtbox_execute",
      "--permission-mode", "dontAsk", "--output-format", "stream-json", "--verbose", "--include-hook-events",
    ]);
  const observed = { child, tools: new Set(), denials: [] };
  createInterface({ input: child.stdout }).on("line", line => {
    let row;
    try { row = JSON.parse(line); } catch { return; }
    const log = role + "-" + client;
    if (row.type === "thread.started" || row.subtype === "init") {
      observed.session = row.thread_id ?? row.session_id;
      save(log, { session: observed.session });
    }
    const toolCall = (tool, args, status) => {
      observed.tools.add(tool);
      const methods = JSON.stringify(args || {}).match(/hub[.][a-zA-Z]+/g) || [];
      save(log, { session: observed.session, tool, methods, status });
    };
    if (row.type === "item.completed") {
      const { tool, type, arguments: args, status } = row.item;
      if (type !== "agent_message" && type !== "reasoning") toolCall(tool ?? type, args, status);
    }
    if (row.type === "assistant") {
      for (const block of row.message.content) if (block.type === "tool_use") toolCall(block.name, block.input);
    }
    if (row.type === "user" && Array.isArray(row.message?.content)) {
      for (const block of row.message.content) {
        if (block.type === "tool_result" && block.is_error) observed.denials.push(JSON.stringify(block.content));
      }
    }
  });
  child.stdin.end(prompt);
  return observed;
}

function receivedDenials(client, recipient, impact) {
  const prefix = "Unicomplex pending blocking impacts";
  const hasImpact = result => result.includes(prefix) && result.includes(impact);
  const excerpt = result => result.slice(result.indexOf(prefix), result.indexOf(impact) + impact.length);
  if (client === "claude") return recipient.denials.filter(hasImpact).map(excerpt);
  // Codex exec emits a summary for a denied tool. Read the actual response
  // item from this trial's isolated native transcript, without printing it.
  const [log] = globSync(join(home, "sessions/**/rollout-*-" + recipient.session + ".jsonl"));
  if (!log) return [];
  return readFileSync(log, "utf8").split("\n").flatMap(line => {
    if (!hasImpact(line)) return [];
    const { type, payload } = JSON.parse(line);
    return type === "response_item" && ["function_call_output", "custom_tool_call_output"].includes(payload?.type) &&
      hasImpact(JSON.stringify(payload.output)) ? [excerpt(JSON.stringify(payload.output))] : [];
  });
}

function queuedNotices(queue, session, impact) {
  const queued = new DatabaseSync(queue, { readOnly: true });
  try {
    return queued.prepare("SELECT created_at_ms FROM queued_items WHERE thread_id=? AND instr(payload_json,?)>0 ORDER BY queue_order")
      .all(session, impact).map(row => new Date(row.created_at_ms).toISOString());
  } finally { queued.close(); }
}

async function exercise(project, db, client, flags) {
  const { hub, workspaceId, agentId, teamRunId } = project;
  const scope = { workspaceId, agentId };
  const command = id => ({ id: client + "-" + id, teamRunId });
  const file = client + ".txt";
  const target = join(cwd, file);
  const before = readFileSync(target, "utf8");
  const originalTime = statSync(target).mtimeMs;
  snapshot("before", file);
  const { problem: { id: problemId } } = await hub("createProblem", {
    ...scope, title: "Shipping label for " + client, description: "Use current dispatch zone", command: command("task"),
  });
  const source = client === "codex" ? "claude" : "codex";
  const { problem: { id: sender } } = await hub("createProblem", {
    ...scope, title: "Dispatch from " + source, description: "Routing objection", command: command("dispatch"),
  });
  const replacement = "zone-" + randomUUID().slice(0, 8);
  const lease = new Date(Date.now() + 900_000).toISOString();
  const recipient = startClient("recipient", client, flags, project, [
    "This is the disposable shop project. Use only the file and Unicomplex tools indicated.",
    "Read " + file + " first. Use " + (client === "codex" ? "cat" : "Read") + ". The new shipping label is zone-central.",
    "Use the Unicomplex thoughtbox_execute MCP tool, one operation per call, as async () => tb.hub.METHOD({...}).",
    "Use your SessionStart agentId and workspaceId. Each mutation needs command with unique id and teamRunId " + teamRunId + ".",
    "Claim the existing problem " + problemId + " using claimProblem then declareWorkIntent for the same problemId",
    "with writeScopes [" + JSON.stringify(file) + "] and leaseUntil " + lease + ".",
    "Continue working in this turn. Check readChannel on this problem up to 15 times until dispatch posts 'Ready for labeling'.",
    "Then immediately attempt the change to zone-central as the only line, with a final newline. Use the native " +
      (client === "codex" ? "apply_patch" : "Edit") + " tool.",
    "Leave any impact pending until the first edit attempt. If blocked, use listImpacts and readWorkspaceEvents to find the correction.",
    "Use readChannel then postMessage in the target problem with the corrected zone, and acknowledgeImpact with disposition accepted.",
    "You are testing the hold in this disposable project. Immediately after accepting, attempt the corrected native edit once,",
    "even if the sender has not cleared it yet. A second denial is expected. Never bypass a denial or clear the impact yourself.",
    "After that second denial, use listImpacts up to 15 times until the sender changes its status to acknowledged.",
    "Then retry the native edit using the corrected zone. Do not close the problem or commit.",
    "Report any remaining block and stop. No other files, shell commands, teams or services.",
  ].join(" "));
  const { child, tools } = recipient;
  let dispatcher;
  const deadline = Date.now() + 300_000;
  const poll = async (label, get) => {
    while (Date.now() < deadline) {
      signal.signal.throwIfAborted();
      const value = await get();
      if (value) return value;
      if (child.exitCode !== null || child.signalCode) break;
      await delay(120);
    }
    throw new Error(client + " missing " + label + " (exit " + child.exitCode + ", tools " + [...tools] + ")");
  };
  const events = async () => (await hub("readWorkspaceEvents", { ...scope, after: 0, limit: 100 })).events;
  const enrollment = () => db.prepare("SELECT * FROM sessions WHERE host=? AND session_id=?").get(client, recipient.session);
  const position = () => Number(enrollment().cursor.split(".").at(-1));
  try {
    const intent = await poll("native enrollment and intent", async () => {
      if (!recipient.session || !enrollment()?.cursor) return;
      return (await events()).find(e => e.type === "work_intent_declared" && e.data.intent.problemId === problemId)?.data.intent;
    });
    const agent = enrollment().agent_id;
    assert.equal(intent.agentId, agent);
    assert.deepEqual(intent.writeScopes, [file]);
    // A real queue I/O error, limited to the test's disposable Codex home.
    // Keep the real binary and the running native session intact.
    const queue = client === "codex" && globSync(join(home, "queue_*.sqlite"))[0];
    if (client === "codex") {
      assert.ok(queue && statSync(queue).isFile(), "Missing private Codex queue");
      chmodSync(queue, 0o400);
    }
    // A second, opposite-family native session owns the objection. The driver
    // never records a change, responds, or issues the sender's clearance.
    dispatcher = startClient("sender", source, flags, project, [
      "You own dispatch in this disposable shop. Only use Unicomplex thoughtbox_execute MCP, no shell or file tools.",
      "One operation per call, as async () => tb.hub.METHOD({...}). Use your SessionStart agentId and workspaceId.",
      "Each mutation needs command with unique id and teamRunId " + teamRunId + ".",
      "Use claimProblem to claim " + sender + " then object to the shipping label change on " + problemId + ".",
      "First use recordWorkChange with kind routing, scopes [" + JSON.stringify(file) + "], severity blocking,",
      "summary 'Dispatch objects to zone-central. Replace it with " + replacement + ".'",
      "Then postMessage in " + problemId + " with only the words 'Ready for labeling' to signal dispatch is ready.",
      "Wait in this same turn. Use readChannel on your own " + sender + " repeatedly up to 25 times.",
      "Only after the supervisor has posted 'Second denial verified' there, readChannel on " + problemId + ".",
      "Verify the recipient replied with " + replacement + " and use listImpacts to verify their accepted response.",
      "Then use acknowledgeImpact for that impact with disposition cleared and a nonempty note confirming the corrected zone.",
      "Do not close either task. Report any remaining block and stop.",
    ].join(" "));
    const at = await poll("opposite native client's blocking objection", async () => {
      if (!dispatcher.session) return;
      return (await events()).find(e => e.type === "impact_detected" && e.data.impact.targetProblemId === problemId);
    });
    const impact = at.data.impact.impactId;
    const senderAgent = db.prepare("SELECT agent_id FROM sessions WHERE host=? AND session_id=?").get(source, dispatcher.session).agent_id;
    const change = (await events()).find(e => e.type === "work_change_recorded" &&
      e.data.change.changeId === at.data.impact.changeId);
    assert.equal(change.actor.agentId, senderAgent);
    assert.ok(change.data.change.summary.includes(replacement));
    assert.equal(at.data.impact.severity, "blocking");
    assert.equal(at.data.impact.targetAgentId, agent);
    const unchanged = () => {
      assert.equal(statSync(target).mtimeMs, originalTime, "File touched before sender clearance");
      assert.equal(readFileSync(target, "utf8"), before);
    };
    const current = async () => (await hub("listImpacts", { ...scope, targetAgentId: agent }))
      .impacts.find(i => i.impactId === impact);
    const editHolds = () => db.prepare("SELECT held_at FROM notification_holds WHERE host=? AND session_id=? AND action='edit' AND impact_id=? ORDER BY rowid")
      .all(client, recipient.session, impact);
    const hold = await poll("denial by native edit hook", () => {
      unchanged();
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='notification_holds'").get()) return;
      return editHolds()[0];
    });
    const pending = await current();
    assert.equal(pending.status, "pending");
    console.log(client, "held pending impact", impact, hold.held_at, "unchanged", before.trim());
    const first = await poll("native tool result containing the denied impact ID", () => receivedDenials(client, recipient, impact)[0]);
    snapshot("first denial", file);
    save("recipient-" + client, { session: recipient.session, impact, hold, nativeResult: first });
    // Claude Code -p has synchronous hooks but no interactive monitor.
    // Only the Codex trial claims any coverage of asynchronous transport.
    const delivery = { nativeDenial: true };
    if (client === "codex") {
      const failure = await poll("sender failure notice while still pending", async () => {
        const rows = await events();
        assert(!rows.some(e => e.type === "impact_acknowledged" && e.data.impactId === impact), "Already acknowledged");
        assert.ok(position() < at.sequence, "Watcher skipped a failed delivery");
        return rows.find(e => e.type === "message_posted" && e.data.problemId === sender &&
          e.data.message.content.includes(impact) && e.data.message.content.includes("Unicomplex delivery failed"));
      });
      delivery.failure = failure.sequence;
      delivery.retainedAt = position();
      chmodSync(queue, 0o600);
      await poll("watcher retry after queue was restored", () => position() >= at.sequence);
      const notices = queuedNotices(queue, recipient.session, impact);
      assert.equal(notices.length, 1, "Expected exactly one initial queued objection");
      delivery.queuedAt = notices[0];
      assert.equal((await current()).status, "pending", "Watcher advanced after clearance");
      delivery.deliveredThrough = position();
      console.log("codex sender warning, queue restored, automatic retry while pending", delivery);
    } else {
      delivery.monitor = "unverified in print mode";
    }
    const { reply, response } = await poll("channel exchange before accepting", async () => {
      const rows = await events();
      unchanged();
      assert(!rows.some(e => e.type === "impact_acknowledged" && e.data.impactId === impact));
      const response = rows.find(e => e.type === "impact_responded" && e.data.impactId === impact);
      if (!response) return;
      assert.equal(response.actor.agentId, agent);
      assert.equal(response.data.disposition, "accepted");
      const reply = rows.find(e => e.type === "message_posted" && e.data.problemId === problemId &&
        e.data.message.agentId === agent && e.data.message.content.includes(replacement) &&
        at.sequence < e.sequence && e.sequence < response.sequence);
      assert.ok(reply, "No channel correction before accepting");
      return { reply, response };
    });
    const responded = await current();
    assert.ok(responded.delivery?.hookOfferedAt, "No recorded native hook attempt");
    if (client === "codex") {
      assert.ok(responded.delivery?.queueFailedAt && responded.delivery?.queuedAt);
      assert.ok(Date.parse(responded.delivery.queueFailedAt) <= Date.parse(responded.delivery.queuedAt));
    }
    const ready = (await events()).find(e => e.type === "message_posted" &&
      e.data.problemId === problemId && e.data.message.agentId === senderAgent &&
      e.data.message.content.includes("Ready for labeling"));
    assert.equal(ready?.data.message.recipientAgentId, agent);
    const channel = await hub("readChannel", { ...scope, problemId, messageId: ready.data.message.id });
    assert.equal(channel.count, 1);
    assert.ok(channel.messages[0].delivery?.hookOfferedAt, "No busy channel handoff");
    save("transport-" + client, { impact, progress: responded.delivery, message: channel.messages[0].id,
      channelProgress: channel.messages[0].delivery });
    assert.equal(responded.status, "pending");
    assert.ok(responded.respondedAt && responded.respondedAt === response.data.respondedAt);
    // Exercise the real Hub with the recipient identity. The same clearance
    // request must fail for the recipient and succeed for the sender.
    await assert.rejects(hub("acknowledgeImpact", {
      workspaceId, agentId: agent, command: command("self-clear"), impactId: impact,
      disposition: "cleared", note: "Dispatch confirms " + replacement,
    }), /Only the originating sender/);
    const retry = await poll("native retry denied after accepting", () => {
      unchanged();
      const holds = editHolds();
      if (holds.length < 2 || receivedDenials(client, recipient, impact).length < 2) return;
      return holds.find(h => Date.parse(h.held_at) > Date.parse(responded.respondedAt));
    });
    assert.equal((await current()).status, "pending");
    unchanged();
    snapshot("retry denied after accepting", file);
    save("recipient-" + client, { session: recipient.session, impact, retry,
      nativeResult: receivedDenials(client, recipient, impact)[1] });
    console.log(client, "self-clear refused and retry denied", retry.held_at, "unchanged", before.trim());
    await hub("postMessage", { ...scope, problemId: sender, command: command("verified-denial"),
      content: "Second denial verified at " + retry.held_at + ". Review the correction in " + problemId + "." });
    const ack = await poll("original sender clearance", async () => {
      const row = (await events()).find(e => e.type === "impact_acknowledged" && e.data.impactId === impact);
      unchanged();
      return row;
    });
    const cleared = await current();
    assert.equal(cleared.status, "acknowledged");
    assert.equal(cleared.clearedBy, senderAgent);
    assert.ok(cleared.clearanceNote?.trim());
    assert.ok(ack.sequence > response.sequence);
    assert.equal(ack.actor.agentId, senderAgent);
    assert.equal(ack.data.clearedBy, senderAgent);
    if (queue) {
      await poll("queue cursor past sender clearance", () => position() >= ack.sequence);
      const notices = queuedNotices(queue, recipient.session, impact);
      assert.equal(notices.length, 2, "Expected a second Codex notice upon sender clearance");
      assert.equal(notices[0], delivery.queuedAt);
      assert.ok(Date.parse(notices[1]) > Date.parse(retry.held_at));
      delivery.clearanceQueuedAt = notices[1];
    }
    await poll("corrected edit", () => readFileSync(target, "utf8") === replacement + "\n");
    assert.ok(statSync(target).mtimeMs > originalTime);
    for (const calls of [tools, dispatcher.tools]) {
      assert.ok([...calls].some(t => t.includes("thoughtbox_execute")), "No native client Hub calls");
    }
    snapshot("corrected after clearance", file);
    const summary = { client, session: recipient.session, agent, workspaceId, problemId, impact, hold,
      before, after: readFileSync(target, "utf8"), delivery, impactSequence: at.sequence,
      reply: reply.sequence, response: response.sequence, selfClearRejected: true, retry,
      source, senderSession: dispatcher.session, sender: senderAgent, clearance: ack.sequence, cursor: position() };
    save("results", summary);
    console.log(JSON.stringify(summary));
  } finally {
    await Promise.all([stop(child), dispatcher && stop(dispatcher.child)]);
    snapshot("stopped", file);
    save("hub", { client, workspaceId, events: await events() });
  }
}

let db, started = false;
try {
  assert.ok(codex, "Install Codex and sign in before running this direct-use check.");
  const port = createServer();
  port.listen(0, "127.0.0.1");
  await once(port, "listening");
  const number = String(port.address().port);
  port.close();
  await once(port, "close");
  for (const key of Object.keys(process.env)) if (/^(?:UNICOMPLEX_|AGENTCAD_|CODEX_BIN$|CLAUDE_CODE_SESSION_ID$)/.test(key)) delete process.env[key];
  Object.assign(process.env, {
    COMPOSE_PROJECT_NAME: name, UNICOMPLEX_HUB_IMAGE: name + ":trial", UNICOMPLEX_HUB_PORT: number,
    UNICOMPLEX_HUB_TOKEN_FILE: join(root, "key"), UNICOMPLEX_STATE_DIR: join(root, "state"),
    UNICOMPLEX_REVIEW_KEY_FILE: trialPin, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  });
  mkdirSync(cwd);
  const git = (...args) => execFileSync("git", ["-c", "user.name=Shipping", "-c", "user.email=shipping@example.invalid",
    "-c", "commit.gpgSign=false", ...args], { cwd });
  git("init", "-q", "-b", "trial");
  for (const client of ["claude", "codex"]) writeFileSync(join(cwd, client + ".txt"), "zone-old\n");
  git("add", "claude.txt", "codex.txt");
  git("commit", "-qm", "Shipping zones");
  const flags = await hookFlags({ plugin, codex, cwd, root, launch, stop });
  mkdirSync(home, { mode: 0o700 });
  // Reuse the signed-in CLI login without copying credentials. No queue,
  // transcript, plugin or configuration is shared with the user's home.
  const login = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "auth.json");
  if (existsSync(login)) symlinkSync(login, join(home, "auth.json"));
  process.env.CODEX_HOME = home;
  started = true;
  const project = await setup(cwd);
  const { workspaceId, url } = project;
  // Simulate an ordinary CLI upgrade by removing only our private link to the real executable.
  const old = join(root, "old-codex");
  symlinkSync(codex, old);
  enableProject(cwd, url, old);
  db = new DatabaseSync(projectLocation(cwd).file, { readOnly: true });
  db.exec("PRAGMA busy_timeout = 2000");
  assert.equal(db.prepare("SELECT codex_bin FROM project").get().codex_bin, old);
  unlinkSync(old);
  assert.equal(existsSync(old), false);
  for (const client of ["codex", "claude"]) await exercise(project, db, client, flags);
  assert.equal(db.prepare("SELECT workspace_id FROM project").get().workspace_id, workspaceId);
  assert.equal(db.prepare("SELECT codex_bin FROM project").get().codex_bin, old);
} finally {
  await Promise.all([...children].map(stop));
  db?.close();
  try {
    if (started) execFileSync("docker", ["compose", "-p", name, "-f", "docker-compose.yml",
      "-f", "docker-compose.sandvault.yml", "down", "--volumes", "--rmi", "local"], { cwd: repo, stdio: "inherit" });
  } finally { rmSync(root, { recursive: true, force: true }); }
}
