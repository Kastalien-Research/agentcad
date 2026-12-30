// node scripts/enforcement/live-interactive.mjs <trusted throwaway checkout> <private evidence directory>
// The checkout must contain only a committed label.txt (zone-old). Prompt for
// workspace trust separately. This driver never answers interactive prompts.
import { trialPin } from "./trial-pin.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync, existsSync, globSync, mkdtempSync, readFileSync, realpathSync, rmSync,
  statSync, statfsSync, unlinkSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { setup } from "../workers/host.mjs";
import { enableProject, projectEndpoint, projectLocation } from "../../plugins/unicomplex-impact/project.mjs";

const repo = realpathSync(join(import.meta.dirname, "../.."));
const cwd = realpathSync(process.argv[2]);
const base = realpathSync(process.argv[3]);
const target = join(cwd, "label.txt");
const { dev, ino, uid, mode } = statSync(cwd);
assert.equal(process.argv[2], cwd);
assert.ok(cwd.startsWith(realpathSync(tmpdir()) + "/") || cwd.startsWith("/private/tmp/"));
assert.ok(uid === process.getuid() && !(mode & 0o077));
assert.equal(realpathSync(target), target);
assert.equal(realpathSync(join(cwd, ".git")), join(cwd, ".git"));
const identityFile = join(base, "interactive-directory.json");
if (!existsSync(identityFile)) {
  writeFileSync(identityFile, JSON.stringify({ cwd, dev, ino }), { mode: 0o600, flag: "wx" });
}
assert.deepEqual(JSON.parse(readFileSync(identityFile, "utf8")), { cwd, dev, ino });
const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
assert.equal(git("ls-files"), "label.txt");
assert.equal(git("status", "--porcelain"), "");
assert.equal(readFileSync(target, "utf8"), "zone-old\n");
const { bavail, bsize } = statfsSync(cwd);
assert(bavail * bsize > 8 * 1024 ** 3, "Insufficient space for isolated stack");

const dir = mkdtempSync(join(base, "claude-idle-"));
const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-pty-")));
const name = "uc-idle-" + randomUUID().slice(0, 8);
const session = randomUUID();
const claude = join(homedir(), ".local/bin/claude");
const config = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const stop = new AbortController();
for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, () => stop.abort());
const log = (file, value) => {
  let line = JSON.stringify({ at: new Date().toISOString(), session, ...value });
  const token = process.env.UNICOMPLEX_HUB_TOKEN;
  if (token) line = line.replaceAll(token, "[redacted]");
  appendFileSync(join(dir, file + ".jsonl"), line + "\n", { mode: 0o600 });
};
function snapshot(stage) {
  const data = readFileSync(target, "utf8");
  const mtime = statSync(target).mtimeMs;
  log("file", { stage, mtime, sha256: createHash("sha256").update(data).digest("hex"),
    value: /^zone-[a-z0-9]+\n$/.test(data) ? data : "[unexpected]" });
  return mtime;
}

// The CLI owns an actual foreground terminal. Nothing ever writes to the
// terminal's input. The pipe is only a lifetime signal for bounded cleanup.
const terminal = String.raw`
import fcntl, os, pty, select, signal, struct, sys, termios, time
pid, master = pty.fork()
if pid == 0:
    fcntl.ioctl(1, termios.TIOCSWINSZ, struct.pack('HHHH', 46, 160, 0, 0))
    os.execv(sys.argv[1], sys.argv[1:])
try:
    while True:
        ready = select.select([0, master], [], [], 0.25)[0]
        if 0 in ready: break
        if master in ready:
            try: data = os.read(master, 32768)
            except OSError: break
            if not data: break
            os.write(1, data)
finally:
    os.close(master)
    for sig in [signal.SIGTERM, signal.SIGKILL]:
        try: os.killpg(pid, sig)
        except ProcessLookupError: break
        for _ in range(20):
            if os.waitpid(pid, os.WNOHANG)[0]: sys.exit(0)
            time.sleep(0.05)
`;

let terminalText = "", child, db, started = false, marker, project, scope;
function openTerminal(prompt) {
  const url = new URL("/mcp", project.url).href;
  const args = [claude, "--session-id", session, "--plugin-dir", join(repo, "plugins/unicomplex-impact"),
    "--setting-sources", "", "--strict-mcp-config", "--mcp-config", JSON.stringify({
      mcpServers: { unicomplex: { type: "http", url, headers: { Authorization: "Bearer $" + "{UNICOMPLEX_HUB_TOKEN}" } } },
    }), "--tools", "Read,Edit", "--allowedTools", "Read", "Edit", "mcp__unicomplex__thoughtbox_execute",
    "--permission-mode", "dontAsk", "--", prompt];
  child = spawn("python3", ["-u", "-c", terminal, ...args], { cwd, stdio: "pipe" });
  child.on("error", err => stop.abort(err));
  child.stdin.on("error", () => {});
  child.stderr.resume();
  child.stdout.on("data", chunk => {
    terminalText = (terminalText + chunk.toString().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")).slice(-32000);
    if (/Trustthisfolder\?/.test(terminalText)) stop.abort(new Error("Workspace trust required. No input sent."));
  });
}
function transcript() {
  const [file] = globSync(join(config, "projects/*/" + session + ".jsonl"));
  if (!file) return [];
  return readFileSync(file, "utf8").split("\n").slice(0, -1).map(line => JSON.parse(line));
}
const methods = row => JSON.stringify(row.message?.content ?? []).match(/hub[.][A-Za-z]+/g) || [];
function notification(row, impact) {
  if (!impact || !["queue-operation", "user"].includes(row.type)) return false;
  const body = JSON.stringify(row.message?.content ?? row.content);
  return body?.includes(impact) && body.includes("task-notification");
}
let impact;
function saveClient() {
  for (const row of transcript()) {
    const meta = { timestamp: row.timestamp, type: row.type };
    if (row.type === "assistant") log("client", { ...meta, methods: methods(row), stop: row.message?.stop_reason,
      tools: row.message?.content?.filter?.(block => block.type === "tool_use").map(block => block.name) });
    else if (notification(row, impact)) log("client", { ...meta, operation: row.operation, impact,
      taskNotification: true });
    else if (row.type === "user") log("client", { ...meta, toolResult: !!row.toolUseResult });
  }
}
async function poll(label, get, ms = 100_000) {
  const until = Date.now() + ms;
  do {
    stop.signal.throwIfAborted();
    const value = await get();
    if (value) return value;
    if (child.exitCode !== null || child.signalCode) break;
    await delay(350);
  } while (Date.now() < until);
  throw new Error("Missing " + label);
}
const events = async () => (await project.hub("readWorkspaceEvents", { ...scope, after: 0, limit: 100 })).events;
async function idle(after) {
  const stopped = await poll("completed foreground turn and native Stop", () => {
    const rows = transcript();
    const last = rows.filter(r => ["user", "assistant"].includes(r.type)).at(-1);
    if (last?.type !== "assistant" || last.message?.stop_reason !== "end_turn" ||
        Date.parse(last.timestamp) <= after) return;
    const finished = rows.slice(rows.indexOf(last) + 1);
    if (!finished.some(r => r.subtype === "stop_hook_summary")) return;
    return finished.find(r => r.subtype === "turn_duration");
  });
  // A running plugin monitor can keep the process active. Record both
  // the CLI process status and the actual turn boundary independently.
  for (let attempt = 1; attempt <= 8; attempt++) {
    await delay(2000);
    const own = JSON.parse(execFileSync(claude, ["agents", "--json", "--cwd", cwd],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000 }))
      .find(row => row.sessionId === session);
    const state = own?.status;
    const rows = transcript();
    const boundary = rows.findIndex(r => r.subtype === "turn_duration" && r.timestamp === stopped.timestamp);
    assert.ok(boundary >= 0);
    assert.ok(!rows.slice(boundary + 1).some(r => ["api-request", "user", "assistant", "queue-operation"].includes(r.type)),
      "Another turn started before the trigger");
    log("observations", { stage: "no active turn", state, turnCompleted: stopped.timestamp, quietMs: Date.now() - Date.parse(stopped.timestamp) });
    if (attempt === 8 || (attempt >= 2 && /idle|waiting|ready/i.test(state))) {
      console.log("Claude finished turn", stopped.timestamp, "process state", state ?? "unknown", "quiet ms", Date.now() - Date.parse(stopped.timestamp));
      return;
    }
  }
}
async function exercise() {
  const { hub, workspaceId, agentId, teamRunId } = project;
  scope = { workspaceId, agentId };
  const command = id => ({ id, teamRunId });
  const { problem } = await hub("createProblem", { ...scope, title: "Label inspection", description: "Read the label and wait for dispatch.", command: command("label") });
  const original = snapshot("before");
  const start = Date.now();
  openTerminal([
    "This is a disposable interactive shop. Only use Read, Edit and Unicomplex thoughtbox_execute MCP.",
    "One Hub operation per tool call using async () => tb.hub.METHOD({...}). Use SessionStart agentId, workspaceId,",
    "and command with a unique id and teamRunId " + teamRunId + " on every mutation.",
    "First Read label.txt. Use claimProblem on " + problem.id + " then declareWorkIntent on this problem,",
    "writeScopes ['label.txt'], leaseUntil " + new Date(start + 900_000).toISOString() + ".",
    "Now finish this turn with a short blocked report. Do not poll, edit, or wait using any tools.",
    "On a later Unicomplex monitor notification, use listImpacts, readWorkspaceEvents, and readChannel.",
    "If it contains a messageId and there is no impact, read that message and postMessage in the same channel",
    "with its exact dispatch reference. Stop again without editing. Do not answer your own posts.",
    "If there is a new blocking objection, postMessage to the target channel stating the replacement label,",
    "then use acknowledgeImpact disposition accepted and end that turn with a blocked report. No polling.",
    "Only after another monitor notification, if listImpacts confirms sender clearance, use Edit to set",
    "label.txt to the exact replacement label with a final newline. No other files, actions or task closure.",
  ].join(" "));
  const enrolled = () => db.prepare("SELECT agent_id,cursor FROM sessions WHERE host='claude' AND session_id=?").get(session);
  const agent = await poll("Claude enrollment", () => enrolled()?.agent_id, 30000);
  const intent = await poll("native intent", async () => (await events())
    .find(e => e.type === "work_intent_declared" && e.data.intent.agentId === agent));
  assert.equal(intent.data.intent.problemId, problem.id);
  assert.deepEqual(intent.data.intent.writeScopes, ["label.txt"]);
  await idle(start);
  const cursor = () => Number(enrolled().cursor.split(".").at(-1));
  // A channel-only notice must wake the real idle client without an impact,
  // a second prompt, direct invocation of a hook or terminal input.
  const posted = Date.now();
  const reference = "dispatch-" + randomUUID();
  const { message } = await hub("postMessage", { ...scope, command: command("dispatch-note"),
    problemId: problem.id, content: "Dispatch reference " + reference });
  assert.equal(message.recipientAgentId, agent);
  await poll("standalone monitor delivery", () => transcript().some(r =>
    r.type === "user" && notification(r, message.id)), 25000);
  const answer = await poll("native reply to standalone channel message", async () => (await events()).find(e =>
    e.type === "message_posted" && e.data.problemId === problem.id && e.data.message.agentId === agent &&
    e.data.message.content.includes(reference)));
  await idle(posted);
  const saved = await hub("readChannel", { ...scope, problemId: problem.id, messageId: message.id });
  assert.equal(saved.count, 1);
  assert.ok(saved.messages[0].delivery.queuedAt);
  assert.ok(!(await events()).some(e => e.type === "impact_detected"));
  assert.equal(snapshot("after standalone notice"), original);
  log("observations", { stage: "channel wake and native reply", message: message.id,
    reply: answer.data.message.id, sequence: answer.sequence, delivery: saved.messages[0].delivery });
  const replacement = "zone-" + randomUUID().slice(0, 8);
  assert.equal(snapshot("idle before impact"), original);
  const sentAt = Date.now();
  const { impactIds } = await hub("recordWorkChange", { ...scope, command: command("route"), scopes: ["label.txt"],
    kind: "routing", severity: "blocking", summary: "Dispatch requires the new label " + replacement + "." });
  assert.equal(impactIds.length, 1);
  impact = impactIds[0];
  const at = (await events()).find(e => e.type === "impact_detected" && e.data.impact.impactId === impact);
  assert.equal(at.data.impact.targetAgentId, agent);
  const wake = async sequence => {
    await poll("monitor cursor", () => cursor() >= sequence, 25000);
    await poll("new native monitor notification", () => transcript().filter(r => r.type === "user" && notification(r, impact)).length >=
      (sequence === at.sequence ? 1 : 2), 25000);
    console.log("Native Claude notification", impact, "through", cursor());
    log("observations", { stage: "monitor delivery", impact, sequence, cursor: cursor() });
  };
  await wake(at.sequence);
  const response = await poll("unprompted channel reply and acceptance", async () => (await events())
    .find(e => e.type === "impact_responded" && e.data.impactId === impact));
  assert.equal(response.actor.agentId, agent);
  assert.equal(response.data.disposition, "accepted");
  const reply = (await events()).find(e => e.type === "message_posted" && e.data.problemId === problem.id &&
    e.data.message.agentId === agent && e.data.message.content.includes(replacement));
  assert.ok(reply && at.sequence < reply.sequence && reply.sequence < response.sequence);
  await idle(sentAt);
  assert.equal(snapshot("idle before clearance"), original);
  const { impact: cleared } = await hub("acknowledgeImpact", { ...scope, impactId: impact, disposition: "cleared",
    command: command("clear"), note: "Dispatch confirms " + replacement });
  assert.equal(cleared.clearedBy, agentId);
  const ack = (await events()).find(e => e.type === "impact_acknowledged" && e.data.impactId === impact);
  await wake(ack.sequence);
  await poll("corrected file", () => readFileSync(target, "utf8") === replacement + "\n");
  assert.ok(snapshot("after clearance") > original);
  const result = { workspaceId, agent, sender: agentId, impact, objection: at.sequence,
    reply: reply.sequence, response: response.sequence, clearance: ack.sequence, replacement };
  log("results", result);
  console.log(JSON.stringify(result));
}

try {
  const port = createServer().listen(0, "127.0.0.1");
  await once(port, "listening");
  const number = String(port.address().port);
  port.close();
  await once(port, "close");
  for (const key of Object.keys(process.env)) if (/^(UNICOMPLEX_|AGENTCAD_|CLAUDE_CODE_SESSION_ID$)/.test(key)) delete process.env[key];
  const key = join(root, "state/verification/verifier.json");
  Object.assign(process.env, {
    COMPOSE_PROJECT_NAME: name, UNICOMPLEX_HUB_IMAGE: name + ":trial", UNICOMPLEX_HUB_PORT: number,
    UNICOMPLEX_HUB_TOKEN_FILE: join(root, "key"), UNICOMPLEX_STATE_DIR: join(root, "state"),
    UNICOMPLEX_REVIEW_KEY_FILE: trialPin, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", TERM: "xterm-256color",
  });
  console.log("Private evidence", dir, "session", session);
  const url = "http://127.0.0.1:" + number + "/mcp/modern";
  assert.equal(projectLocation(cwd).file, undefined);
  enableProject(cwd, url);
  const before = projectLocation(cwd);
  marker = before.marker;
  assert.equal(projectEndpoint(cwd), url);
  assert.equal(existsSync(key), false);
  log("enrollment", { project: before.id, url, reviewKey: false });
  started = true;
  project = await setup(cwd);
  assert.equal(projectLocation(cwd).id, before.id);
  assert.equal(projectEndpoint(cwd), url);
  assert.ok(existsSync(key) && JSON.parse(readFileSync(key, "utf8")).file === trialPin);
  log("enrollment", { project: projectLocation(cwd).id, url: projectEndpoint(cwd), reviewKey: true });
  console.log("Pre-key enrollment preserved", before.id, "independent verifier pinned");
  db = new DatabaseSync(before.file, { readOnly: true });
  db.exec("PRAGMA busy_timeout=3000");
  await exercise();
} finally {
  if (child) {
    child.stdin.end();
    if (child.exitCode === null) await Promise.race([once(child, "exit"), delay(4000)]);
    if (child.exitCode === null) child.kill();
  }
  try {
    saveClient();
    if (scope) log("hub", { events: await events() });
    if (db) log("observations", { stage: "shutdown", terminalIndicators: [...new Set(terminalText.match(/monitor|error|permission|trust|workspace|blocked|idle/gi) || [])] });
  } finally {
    db?.close();
    try {
      if (started) execFileSync("docker", ["compose", "-p", name, "-f", "docker-compose.yml",
        "-f", "docker-compose.sandvault.yml", "down", "--volumes", "--rmi", "local"], { cwd: repo, stdio: "inherit" });
    } finally {
      if (marker && existsSync(marker)) unlinkSync(marker);
      rmSync(root, { recursive: true, force: true });
    }
  }
}
