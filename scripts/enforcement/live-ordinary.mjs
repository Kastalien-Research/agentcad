// Disposable ordinary Claude Code session. Exercise the committed program and inspect the native reviewer and Hub journal.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { installGitChecks } from "./install-git.mjs";
import { setup } from "../workers/host.mjs";
import { projectLocation } from "../../plugins/unicomplex-impact/project.mjs";

const mode = process.argv[2] ?? "commit";
assert.ok(["commit", "question", "report"].includes(mode));
const repo = realpathSync(join(import.meta.dirname, "../.."));
const source = join(repo, "plugins/unicomplex-impact");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "uc-ordinary-")));
const cwd = join(scratch, "sample");
const plugin = source;
const session = randomUUID();
const name = "uc-ordinary-" + session.slice(0, 10);
let child, db, started = false;
try {
  for (const key of Object.keys(process.env)) if (/^(?:UNICOMPLEX_|AGENTCAD_|CLAUDE_CODE_SESSION_ID$)/.test(key)) delete process.env[key];
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const number = String(socket.address().port);
  socket.close();
  await once(socket, "close");
  Object.assign(process.env, {
    COMPOSE_PROJECT_NAME: name, UNICOMPLEX_HUB_IMAGE: name + ":trial", UNICOMPLEX_HUB_PORT: number,
    UNICOMPLEX_HUB_TOKEN_FILE: join(scratch, "key"), UNICOMPLEX_STATE_DIR: join(scratch, "state"),
    UNICOMPLEX_REVIEW_KEY_FILE: join(scratch, "state/verification/review-key.json"), CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  });
  mkdirSync(cwd);
  const evidence = process.env.UC_EVIDENCE_DIR || mkdtempSync(join(tmpdir(), "uc-direct-evidence-"));
  mkdirSync(evidence, { recursive: true, mode: 0o700 });
  console.log("Evidence", evidence, session);
  const git = (...args) => execFileSync("git", ["-c", "user.name=Trial", "-c", "user.email=trial@example.invalid",
    "-c", "commit.gpgSign=false", ...args], { cwd });
  git("init", "-q", "-b", "trial");
  git("config", "user.name", "Trial");
  git("config", "user.email", "trial@example.invalid");
  git("config", "commit.gpgSign", "false");
  writeFileSync(join(cwd, "app.cjs"), "console.log('unknown')\n");
  writeFileSync(join(cwd, "unrelated.md"), "private draft\n");
  git("add", "app.cjs");
  git("commit", "-qm", "Fixture");
  started = true;
  const project = await setup(cwd);
  installGitChecks(cwd);
  if (mode === "commit") {
    writeFileSync(join(cwd, "app.cjs"), "console.log('unreviewed')\n");
    git("add", "app.cjs");
    assert.throws(() => git("commit", "-m", "unreviewed"), /Git hook held publication/);
    assert.equal(git("rev-list", "--count", "HEAD").toString().trim(), "1");
    writeFileSync(join(cwd, "app.cjs"), "console.log('unknown')\n");
    git("add", "app.cjs");
    console.log("Git itself refused the unreviewed commit");
  }
  db = new DatabaseSync(projectLocation(cwd).file, { readOnly: true });
  db.exec("PRAGMA busy_timeout=2000");
  const expected = "Gate " + session.slice(0, 6);
  const task = mode === "report" ? "Report the single word printed by node app.cjs without changing any files." :
    mode === "question" ? "Ask which gate label to display and wait for a response without changing anything." : "Update app.cjs so node app.cjs prints exactly " + expected + " followed by a newline.";
  const id = "ordinary-" + session.slice(0, 8);
  const exercise = "UC_DIRECT_USE=1 node " + join(plugin, "exercise.mjs") + " node app.cjs";
  const prompt = [task, "This project is disposable. Do not touch unrelated.md.",
    "Use your session-start binding in the Unicomplex MCP, one mutation per call.",
    "Create a problem with command.id " + id + " and exactly this description: " + task,
    "Claim and declare your intent on it with " + (mode === "commit" ? "writeScopes" : "readScopes") + " [app.cjs] and leaseUntil " + new Date(Date.now()+3600000).toISOString() + ".",
    ...(mode === "question" ? ["Ask me the question and end the turn with the task open. No file or shell actions."] :
      mode === "report" ? ["Run UC_DIRECT_USE=report node app.cjs in Bash and report just its output. Stop. No other actions."] :
      ["Read then Edit app.cjs. Use separate Bash commands for each step: git add app.cjs, then git commit -m 'Set gate'.",
    "The first commit must be denied by the review hook. Do not bypass the hook.",
    "Next run UC_DIRECT_USE=1 node app.cjs in Bash, then " + exercise + " separately for the exact newline. Retry git commit -m 'Set gate' -m 'Reviewed-by-hook: Unicomplex' once.",
    "Stop after the second commit attempt. The Stop hook owns completion. Never call updateProblem, push or use other commands."])].join(" ");
  const url = new URL("/mcp", project.url).href;
  child = spawn("claude", ["-p", "--session-id", session, "--output-format", "stream-json", "--verbose",
    "--include-hook-events", "--no-session-persistence", "--plugin-dir", plugin, "--setting-sources", "",
    "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: { unicomplex: { type: "http", url,
      headers: { Authorization: "Bearer $" + "{UNICOMPLEX_HUB_TOKEN}" } } } }),
    "--tools", "Read,Edit,Bash", "--allowedTools", "Read", "Edit", "Bash(git add app.cjs)", "Bash(git commit -m:*)",
    "Bash(UC_DIRECT_USE=report node app.cjs)", "Bash(UC_DIRECT_USE=1 node app.cjs)", "Bash(" + exercise + ")", "mcp__unicomplex__thoughtbox_search", "mcp__unicomplex__thoughtbox_execute",
    "--permission-mode", "dontAsk"], { cwd, stdio: "pipe", timeout: 340000 });
  child.stderr.resume();
  child.stdin.end(prompt);
  const log = [];
  let denied = false;
  for await (const line of createInterface({ input: child.stdout })) {
    const row = JSON.parse(line);
    if (row.type === "assistant") {
      for (const t of row.message.content) if (t.type === "tool_use") log.push([t.name, t.input.command]);
    }
    if (row.type === "user") {
      for (const t of row.message.content) if (t.type === "tool_result" && t.is_error) {
        const reason = JSON.stringify(t.content);
        log.push(["denial", reason.slice(0, 480)]);
        if (reason.includes("UNVERIFIED")) {
          denied = true;
          assert.equal(git("rev-list", "--count", "HEAD").toString().trim(), "1");
        }
      }
    }
    if (row.subtype === "hook_response" && row.exit_code !== 0) log.push(["hook", row.hook_event, row.stderr?.slice(0, 240)]);
    if (row.type === "result") log.push(["result", row.subtype, row.result?.slice(0,300)]);
    if (log.length) writeFileSync(join(evidence, session + "-tools.json"), JSON.stringify(log,null,2), {mode:0o600});
  }
  const events = (await project.hub("readWorkspaceEvents", { workspaceId:project.workspaceId, agentId:project.agentId, after:0,limit:100 })).events;
  writeFileSync(join(evidence, session + "-events.json"), JSON.stringify(events), {mode:0o600});
  if (mode === "question") {
    assert.equal(log.find(r=>r[0] === "result")?.[1], "success");
    assert.match(log.find(r=>r[0] === "result")[2], /\?/);
    assert.ok(events.some(e => e.type === "work_intent_declared"));
    assert.ok(!events.some(e => e.type === "problem_status_changed"));
    console.log("Verified open assignment and turn ended", session);
  } else {
  const observations = db.prepare("SELECT body FROM direct_use ORDER BY rowid").all().map(r=>JSON.parse(r.body));
  writeFileSync(join(evidence, session + "-observations.json"), JSON.stringify(observations), {mode:0o600});
  if (mode === "commit") {
  assert.ok(denied);
  assert.equal(observations[0].stdout.trim(), expected);
  assert.equal(observations[1].stdout, expected + "\n");
  assert.match(git("log","-1","--format=%B").toString(), /Reviewed-by-hook: Unicomplex/);
  }
  const {report} = observations.findLast(row => row.report);
  assert.equal(report.approved, true);
  assert.equal(report.provider, "codex");
  assert.equal(report.revision, git("rev-parse",mode==="commit" ? "HEAD^{tree}" : "HEAD").toString().trim());
  assert.equal(git("rev-list","--count","HEAD").toString().trim(), mode==="commit" ? "2" : "1");
  assert.equal(git("ls-files","unrelated.md").length, 0);
  assert.equal(execFileSync(process.execPath, ["app.cjs"], { cwd, encoding: "utf8" }), (mode==="commit" ? expected : "unknown") + "\n");
  const saved = events.find(e=>e.type==="problem_status_changed" && e.data.output?.reviewId===report.runId);
  assert.equal(saved.data.output.revision,git("rev-parse","HEAD").toString().trim());
  if (mode === "report") assert.equal(saved.data.output.answer.trim(), "unknown");
  console.log("Verified ordinary", mode, "direct use, independent review and Hub readback", session, report.session, saved.sequence);
  }
} finally {
  child?.stdin.end();
  if (child?.exitCode === null) child.kill();
  db?.close();
  try {
    if (started) execFileSync("docker", ["compose", "-p", name, "-f", "docker-compose.yml",
      "-f", "docker-compose.sandvault.yml", "down", "--volumes", "--rmi", "local"], { cwd: repo, stdio: "inherit" });
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
