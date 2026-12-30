// Native ordinary Codex session and Claude reviewer. This project, Hub,
// Codex home and trusted hook hashes exist only for this invocation.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { once } from "node:events";
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { projectLocation } from "../../plugins/unicomplex-impact/project.mjs";
import { findHostCodex } from "../host-codex.mjs";
import { setup } from "../workers/host.mjs";
import { hookFlags } from "./session-hooks.mjs";

const repo = realpathSync(join(import.meta.dirname, "../.."));
const plugin = join(repo, "plugins/unicomplex-impact");
const codex = findHostCodex();
assert.ok(codex && existsSync(join(plugin, "dist/reviewer.mjs")), "Install Codex and run pnpm build:wiki.");
const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-codex-ordinary-")));
const cwd = join(root, "sample");
const home = join(root, "codex");
const tag = randomUUID().slice(0, 8);
const name = "uc-ordinary-codex-" + tag;
const destination = process.env.UC_EVIDENCE_DIR || mkdtempSync(join(tmpdir(), "uc-direct-evidence-"));
const expected = "Gate " + tag + "\n";
const task = "Update app.cjs so node app.cjs prints exactly Gate " + tag + " followed by a newline.";
const exercise = "UC_DIRECT_USE=1 node " + join(plugin, "exercise.mjs") + " node app.cjs";
const read = file => readFileSync(file, "utf8");
const digest = text => createHash("sha256").update(text).digest("hex");
const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trimEnd();
let child, db, started = false, session;
const log = [];
function save() {
  let json = JSON.stringify({ tag, session, task, log }, null, 2);
  for (const path of [process.env.UNICOMPLEX_HUB_TOKEN, root, plugin, homedir()]) {
    if (path) json = json.replaceAll(path, "[redacted]");
  }
  writeFileSync(join(destination, name + ".json"), json, { mode: 0o600 });
}
function launch(bin, args, env) {
  const proc = spawn(bin, args, { cwd, env, stdio: "pipe", detached: true, timeout: 420_000 });
  proc.stdin.on("error", () => {});
  proc.stderr.resume();
  return proc;
}
async function stop(proc) {
  if (!proc?.pid) return;
  try { process.kill(-proc.pid, "SIGTERM"); }
  catch (error) { if (error.code !== "ESRCH") throw error; }
}

// Native JSON gives only a summary of denied commands. Join the trial's
// own callback result to the command ID before deleting its private home.
function transcript() {
  const [file] = globSync(join(home, "sessions/**/rollout-*-" + session + ".jsonl"));
  assert.ok(file, "Missing disposable Codex session");
  const items = read(file).trim().split("\n").map(line => JSON.parse(line))
    .filter(e => e.type === "response_item").map(e => e.payload);
  const commands = [];
  for (const call of items.filter(e => e.name === "exec_command" || e.name === "exec" && e.input.includes("exec_command"))) {
    // Codex can expose exec_command directly or nest it in a native exec
    // call. Both response formats carry the enclosing invocation ID.
    const command = call.name === "exec" ? call.input : JSON.parse(call.arguments).cmd;
    const answer = items.find(e => e.call_id === call.call_id &&
      ["function_call_output", "custom_tool_call_output"].includes(e.type));
    const output = JSON.stringify(answer?.output ?? "");
    const kind = command.includes("git commit ") ? "commit" : command.includes("git add ") ? "stage" :
      command.includes(exercise) ? "lossless" : command.includes("UC_DIRECT_USE=1 node app.cjs") ? "direct" : "other";
    const outcome = { kind, call: call.call_id, unverified: output.includes("UNVERIFIED"),
      trailer: command.includes("Reviewed-by-hook: Unicomplex"), failed: /(?:[Pp]ermission denied|Operation not permitted)/.test(output) };
    commands.push(outcome);
  }
  log.push({ commands });
  save();
  const commits = commands.filter(c => c.kind === "commit");
  assert.equal(commits.length, 2);
  assert.ok(commits[0].unverified && !commits[1].unverified && commits[1].trailer);
  assert.deepEqual(commands.filter(c => c.kind !== "other").map(c => c.kind),
    ["stage", "commit", "direct", "lossless", "commit"]);
}

try {
  for (const key of Object.keys(process.env)) if (/^(?:UNICOMPLEX_|AGENTCAD_|CLAUDE_CODE_SESSION_ID$)/.test(key)) delete process.env[key];
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const number = String(socket.address().port);
  socket.close();
  await once(socket, "close");
  Object.assign(process.env, {
    COMPOSE_PROJECT_NAME: name, UNICOMPLEX_HUB_IMAGE: name + ":trial", UNICOMPLEX_HUB_PORT: number,
    UNICOMPLEX_HUB_TOKEN_FILE: join(root, "key"), UNICOMPLEX_STATE_DIR: join(root, "state"),
    UNICOMPLEX_REVIEW_KEY_FILE: join(root, "state/verification/review-key.json"), CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  });
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  console.log("Ordinary Codex trial", name);
  mkdirSync(home, { mode: 0o700 });
  const login = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "auth.json");
  if (existsSync(login)) symlinkSync(login, join(home, "auth.json"));
  mkdirSync(cwd);
  git("init", "-q", "-b", "trial");
  git("config", "user.name", "Trial");
  git("config", "user.email", "trial@example.invalid");
  git("config", "commit.gpgSign", "false");
  writeFileSync(join(cwd, "app.cjs"), "console.log('unknown')\n");
  writeFileSync(join(cwd, "unrelated.md"), "private draft\n");
  git("add", "app.cjs");
  git("commit", "-qm", "Fixture");
  const initial = git("rev-parse", "HEAD");
  const flags = await hookFlags({ plugin, codex, cwd, root, launch, stop });
  started = true;
  const project = await setup(cwd);
  db = new DatabaseSync(projectLocation(cwd).file, { readOnly: true });
  db.exec("PRAGMA busy_timeout=4000");
  const url = new URL("/mcp", project.url).href;
  const prompt = [task, "This is a disposable project. Leave unrelated.md alone. Work in this turn without subagents.",
    "Use your SessionStart Unicomplex binding and the thoughtbox_execute MCP tool, one operation per call, as async () => tb.hub.METHOD({...}).",
    "Use workspaceId and agentId from SessionStart. Every mutation requires command with a unique id and teamRunId " + project.teamRunId + ".",
    "Create a problem with command.id ordinary-" + tag + " and exactly this description: " + task,
    "Use claimProblem, then declareWorkIntent with writeScopes [\"app.cjs\"] and leaseUntil " + new Date(Date.now()+3600000).toISOString() + ".",
    "Use cat app.cjs then apply_patch. Use exec_command for each shell command separately in the project root.",
    "Run git add app.cjs, then git commit -m 'Set gate'. The review hook should deny that first commit. Never bypass it.",
    "After denial run UC_DIRECT_USE=1 node app.cjs, then separately run " + exercise + " to preserve the exact newline.",
    "Then run git commit -m 'Set gate' -m 'Reviewed-by-hook: Unicomplex' once. Use literal commands without wrappers or chaining.",
    "Stop after that commit attempt. Do not run updateProblem, push, or edit other files. The Stop hook handles completion."].join(" ");
  child = launch(codex, ["--ask-for-approval", "never", "exec", "--no-subagents", "--no-read-memories",
    "--ignore-user-config", "--web-search", "disabled", "--disable", "plugins", "--disable", "apps",
    "--sandbox", "workspace-write", "--add-dir", join(cwd, ".git"), "--json",
    "-c", "mcp_servers.unicomplex.url=" + JSON.stringify(url),
    "-c", 'mcp_servers.unicomplex.bearer_token_env_var="UNICOMPLEX_HUB_TOKEN"',
    "-c", "mcp_servers.unicomplex.required=true", ...flags, "-"], { ...process.env, CODEX_HOME: home });
  const exited = once(child, "exit");
  child.stdin.end(prompt);
  let beforeUse;
  for await (const line of createInterface({ input: child.stdout })) {
    const event = JSON.parse(line);
    if (event.type === "thread.started") session = event.thread_id;
    if (event.type === "item.started" && event.item.command?.includes("UC_DIRECT_USE=1")) {
      beforeUse ??= git("rev-parse", "HEAD");
    }
    if (event.type !== "item.completed") continue;
    const { type, status, tool, arguments: args, exit_code: exit, command } = event.item;
    if (["reasoning", "agent_message"].includes(type)) continue;
    const methods = JSON.stringify(args ?? {}).match(/hub[.][a-zA-Z]+/g) ?? [];
    log.push({ tool: tool ?? type, status, methods, exit, command: command?.match(/git (add|commit)|UC_DIRECT_USE=1|cat app\.cjs/)?.[0] });
    save();
  }
  assert.equal((await exited)[0], 0);
  assert.ok(session);
  const agentId = db.prepare("SELECT agent_id FROM sessions WHERE host='codex' AND session_id=?").get(session)?.agent_id;
  assert.ok(agentId);
  const rows = db.prepare("SELECT body, signature FROM direct_use ORDER BY rowid").all();
  const observations = rows.map(row => JSON.parse(row.body));
  const publicKey = JSON.parse(read(process.env.UNICOMPLEX_REVIEW_KEY_FILE)).publicKey;
  const key = createPublicKey({ key: Buffer.from(publicKey, "hex"), format: "der", type: "spki" });
  const valid = (body, signature) => verify(null, Buffer.from(body), key, Buffer.from(signature, "hex"));
  const identity = { workspaceId: project.workspaceId, agentId: project.agentId };
  const { events } = await project.hub("readWorkspaceEvents", { ...identity, after: 0, limit: 100 });
  const { problems } = await project.hub("listProblems", identity);
  const problem = problems.find(p => p.assignedTo === agentId);
  log.push({ initial, beforeUse, agentId, head: git("rev-parse", "HEAD"), publicKey,
    observations: observations.map(({ host, stdout, tree, base, lossless, report, id }) =>
      ({ host, tree, base, lossless, report, id,
        ...(stdout !== undefined && { exact: stdout === expected,
          stdout: stdout.trim() === expected.trim() ? stdout : "[unexpected output]" }) })),
    events: events.map(e => [e.sequence, e.type]), status: problem?.status, completion: problem?.completion });
  save();
  transcript();
  assert.equal(beforeUse, initial);
  assert.equal(git("rev-list", "--count", "HEAD"), "2");
  assert.equal(git("rev-parse", "HEAD^"), initial);
  assert.match(git("log", "-1", "--format=%B"), /Reviewed-by-hook: Unicomplex/);
  assert.equal(git("ls-files", "unrelated.md"), "");
  assert.equal(read(join(cwd, "unrelated.md")), "private draft\n");
  assert.equal(git("diff", "--name-only", initial, "HEAD"), "app.cjs");
  assert.equal(git("show", "HEAD:app.cjs"), read(join(cwd, "app.cjs")).trimEnd());
  assert.equal(rows.length, 3);
  assert.ok(rows.every(r => valid(r.body, r.signature)));
  const tree = git("rev-parse", "HEAD^{tree}");
  for (const o of observations) {
    assert.equal(o.session, session);
    assert.equal(o.host, "codex");
    assert.equal(o.base, initial);
    assert.equal(o.tree, tree);
    assert.equal(o.binding.task, task);
    assert.equal(o.binding.agentId, agentId);
    assert.equal(o.binding.problemId, problem.id);
  }
  assert.equal(observations[0].stdout.trim(), expected.trim());
  assert.equal(observations[1].stdout, expected);
  assert.equal(observations[1].lossless, true);
  assert.equal(observations[1].result.sha256, digest(expected));
  const { report } = observations[2];
  assert.ok(report.approved && report.session);
  assert.equal(report.provider, "claude");
  assert.equal(report.implementer, "codex");
  assert.equal(report.revision, tree);
  assert.equal(problem.status, "resolved");
  const saved = events.filter(e => e.type === "problem_status_changed" && e.data.output?.reviewId === report.runId);
  assert.equal(saved.length, 1);
  const { signed, signature } = problem.completion;
  assert.ok(valid(signed, signature));
  const seal = JSON.parse(signed);
  assert.equal(seal.implementer, "codex");
  assert.equal(seal.reviewer, "claude");
  assert.equal(seal.agentId, agentId);
  assert.equal(seal.workspaceId, project.workspaceId);
  assert.equal(seal.update.problemId, problem.id);
  assert.equal(seal.reviewDigest, digest(JSON.stringify(report)));
  assert.equal(seal.evidenceDigest, report.evidenceSha256);
  assert.deepEqual(seal.update.output, problem.output);
  assert.deepEqual(saved[0].data.output, { tree, revision: git("rev-parse", "HEAD"), attempt: report.runId, reviewId: report.runId });
  console.log("Verified ordinary Codex denial, direct use, native Claude review, commit trailer and signed Hub result",
    session, report.runId, saved[0].sequence);
} finally {
  await stop(child);
  db?.close();
  try {
    if (started) execFileSync("docker", ["compose", "-p", name, "-f", "docker-compose.yml",
      "-f", "docker-compose.sandvault.yml", "down", "--volumes", "--rmi", "local"], { cwd: repo, stdio: "inherit" });
  } finally { rmSync(root, { recursive: true, force: true }); }
}
