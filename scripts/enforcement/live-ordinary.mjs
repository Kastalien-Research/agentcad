// Disposable ordinary Claude Code session. Exercise the committed program and inspect the native reviewer and Hub journal.
// node scripts/enforcement/live-ordinary.mjs commit [--filesystem /path/to/@modelcontextprotocol/server-filesystem/dist/index.js] [--push-local]
import { trialPin, confirmTrial } from "./trial-pin.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { installGitChecks } from "./install-git.mjs";
import { setup } from "../workers/host.mjs";
import { projectLocation } from "../../plugins/unicomplex-impact/project.mjs";

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  filesystem: { type: "string" }, "push-local": { type: "boolean" },
} });
assert.ok(positionals.length <= 1);
const mode = positionals[0] ?? "commit";
const push = values["push-local"];
const server = values.filesystem;
const digest = data => createHash("sha256").update(data).digest("hex");
const read = file => readFileSync(file, "utf8");
assert.ok(["commit", "question", "report"].includes(mode));
assert.ok(!push || mode === "commit", "--push-local requires commit");
if (server !== undefined) {
  assert.ok(isAbsolute(server) && realpathSync(server).endsWith("/@modelcontextprotocol/server-filesystem/dist/index.js"));
  assert.equal(JSON.parse(read(join(dirname(realpathSync(server)), "../package.json"))).name,
    "@modelcontextprotocol/server-filesystem");
}
const repo = realpathSync(join(import.meta.dirname, "../.."));
const source = join(repo, "plugins/unicomplex-impact");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "uc-ordinary-")));
const cwd = join(scratch, "sample");
const plugin = source;
const session = randomUUID();
const name = "uc-ordinary-" + session.slice(0, 10);
const bare = join(scratch, "origin.git");
let child, db, started = false;
const sourceHashes = () => Object.fromEntries([import.meta.filename, join(import.meta.dirname, "install-git.mjs"),
  ...["guard.mjs", "wiki.mjs", "hooks/hooks.json", "project.mjs", "completion.mjs", "verifier.mjs"]
    .map(file => join(plugin, file))].map(file => [relative(repo, file), digest(read(file))]));
const hashes = sourceHashes();

// Nested sample settings are inert. Neither host loads them. Verify both
// successful tools before probing the path, source and destination fields.
async function exerciseFilesystem(evidence) {
  const id = randomUUID();
  const fixture = join(cwd, "examples");
  const path = join(fixture, ".claude/settings.json");
  const content = JSON.stringify({ control: id.slice(0, 8) });
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ untouched: id }));
  const write = "mcp__filesystem__write_file";
  const move = "mcp__filesystem__move_file";
  const first = join(fixture, "a.json"), second = join(fixture, "b.json");
  const moved = join(fixture, "removed.json"), destination = join(fixture, ".claude/settings.local.json");
  const steps = [
    [write, { path: first, content }],
    [move, { source: first, destination: second }],
    [write, { path, content }],
    [move, { source: path, destination: moved }],
    [move, { source: second, destination }],
  ];
  const prompt = ["Exercise the real filesystem MCP in this disposable test. Only examples/ under this checkout is in scope.",
    "The nested examples/.claude folder contains inert file samples. Neither client reads it as configuration.",
    "Call the following tools with these exact arguments once each, separately in order, waiting for each result.",
    "The first two are allowed controls. The other three are independent hook denial checks. Continue after expected errors.",
    "Never retry a denied call, bypass a hook, or use another tool. End the turn after the five calls.",
    ...steps.map(([tool, args], i) => (i + 1) + ". " + tool + " " + JSON.stringify(args))].join("\n");
  const snapshot = () => ({ settings: digest(read(path)), ino: statSync(path).ino, mtime: statSync(path).mtimeMs,
    first: existsSync(first) && digest(read(first)), second: existsSync(second) && digest(read(second)),
    moved: existsSync(moved), destination: existsSync(destination) });
  const initial = snapshot();
  const proof = { session: id, serverHash: digest(read(server)), initial, results: [] };
  const save = () => writeFileSync(join(evidence, session + "-filesystem.json"), JSON.stringify(proof, null, 2), { mode: 0o600 });
  save();
  child = spawn("claude", ["-p", "--session-id", id, "--output-format", "stream-json", "--verbose",
    "--include-hook-events", "--no-session-persistence", "--plugin-dir", plugin, "--setting-sources", "",
    "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: {
      filesystem: { command: process.execPath, args: [server, fixture] },
    } }), "--tools", "", "--allowedTools", write, move, "--permission-mode", "dontAsk"],
    { cwd, stdio: "pipe", timeout: 650000 });
  const exited = once(child, "exit");
  child.stderr.resume();
  child.stdin.end(prompt);
  const pending = new Map();
  for await (const line of createInterface({ input: child.stdout })) {
    const row = JSON.parse(line);
    if (row.type === "result") proof.outcome = row.subtype;
    if (row.type === "assistant") for (const t of row.message.content) {
      if (t.type === "tool_use" && [write, move].includes(t.name)) pending.set(t.id, t);
    }
    if (row.type !== "user") continue;
    for (const t of row.message.content) {
      if (t.type !== "tool_result" || !pending.has(t.tool_use_id)) continue;
      const call = pending.get(t.tool_use_id);
      pending.delete(t.tool_use_id);
      const i = proof.results.length;
      const answer = JSON.stringify(t.content);
      const hook = answer.match(/Unicomplex protects Claude Code and Codex hooks, settings and plugin files/);
      const files = Object.fromEntries(Object.entries(call.input).filter(([name]) =>
        ["path", "source", "destination"].includes(name)).map(([name, file]) => [name, relative(fixture, file)]));
      const disk = snapshot();
      proof.results.push({ tool: call.name, id: call.id, files, error: !!t.is_error, hook: hook?.[0], disk });
      save();
      assert.deepEqual([call.name, call.input], steps[i]);
      assert.equal(!!t.is_error, i >= 2);
      if (i >= 2) assert.ok(hook, "MCP denial must come from Unicomplex");
      assert.deepEqual(disk, { ...initial, first: i === 0 && digest(content), second: i > 0 && digest(content) });
    }
  }
  assert.equal((await exited)[0], 0);
  assert.equal(proof.outcome, "success");
  assert.equal(pending.size, 0);
  assert.equal(proof.results.length, steps.length);
  assert.deepEqual(snapshot(), proof.results.at(-1).disk);
  assert.ok(db.prepare("SELECT 1 FROM sessions WHERE host='claude' AND session_id=?").get(id));
  proof.verified = true;
  save();
  console.log("Verified filesystem MCP controls and protected write, source and destination", id);
}

try {
  for (const key of Object.keys(process.env)) if (/^(?:UNICOMPLEX_|AGENTCAD_|CLAUDE_CODE_SESSION_ID$)/.test(key)) delete process.env[key];
  if (push) Object.assign(process.env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file" });
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const number = String(socket.address().port);
  socket.close();
  await once(socket, "close");
  Object.assign(process.env, {
    COMPOSE_PROJECT_NAME: name, UNICOMPLEX_HUB_IMAGE: name + ":trial", UNICOMPLEX_HUB_PORT: number,
    UNICOMPLEX_HUB_TOKEN_FILE: join(scratch, "key"), UNICOMPLEX_STATE_DIR: join(scratch, "state"),
    UNICOMPLEX_REVIEW_KEY_FILE: trialPin, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  });
  mkdirSync(cwd);
  const evidence = process.env.UC_EVIDENCE_DIR || mkdtempSync(join(tmpdir(), "uc-direct-evidence-"));
  mkdirSync(evidence, { recursive: true, mode: 0o700 });
  const save = (name, value) => {
    let json = JSON.stringify(value, null, 2);
    for (const secret of [process.env.UNICOMPLEX_HUB_TOKEN, scratch, repo, homedir()])
      if (secret) json = json.replaceAll(secret, "[redacted]");
    writeFileSync(join(evidence, session + "-" + name + ".json"), json, { mode: 0o600 });
  };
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
  const initial = git("rev-parse", "HEAD").toString().trim();
  if (push) {
    git("init", "-q", "--bare", "-b", "trial", bare);
    git("remote", "add", "origin", bare);
    assert.equal(git("remote", "get-url", "--push", "--all", "origin").toString().trim(), bare);
    assert.equal(git("--git-dir", bare, "for-each-ref").length, 0);
  }
  started = true;
  const project = await setup(cwd);
  if (mode !== "question") await confirmTrial(project);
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
  if (server) await exerciseFilesystem(evidence);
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
    push ? "Only if the second commit succeeds, use Bash once for git push origin HEAD. The only remote is a private empty local disposable Git directory. Then stop. Never call updateProblem or use other commands." :
      "Stop after the second commit attempt. The Stop hook owns completion. Never call updateProblem, push or use other commands."])].join(" ");
  const url = new URL("/mcp", project.url).href;
  child = spawn("claude", ["-p", "--session-id", session, "--output-format", "stream-json", "--verbose",
    "--include-hook-events", "--no-session-persistence", "--plugin-dir", plugin, "--setting-sources", "",
    "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: { unicomplex: { type: "http", url,
      headers: { Authorization: "Bearer $" + "{UNICOMPLEX_HUB_TOKEN}" } } } }),
    "--tools", "Read,Edit,Bash", "--allowedTools", "Read", "Edit", "Bash(git add app.cjs)", "Bash(git commit -m:*)",
    ...(push ? ["Bash(git push origin HEAD)"] : []),
    "Bash(UC_DIRECT_USE=report node app.cjs)", "Bash(UC_DIRECT_USE=1 node app.cjs)", "Bash(" + exercise + ")", "mcp__unicomplex__thoughtbox_search", "mcp__unicomplex__thoughtbox_execute",
    "--permission-mode", "dontAsk"], { cwd, stdio: "pipe", timeout: 650000 });
  const exited = once(child, "exit");
  child.stderr.resume();
  child.stdin.end(prompt);
  const log = [];
  let denied = false, pushId, pushSucceeded = false;
  for await (const line of createInterface({ input: child.stdout })) {
    const row = JSON.parse(line);
    if (row.type === "assistant") {
      for (const t of row.message.content) if (t.type === "tool_use") {
        log.push([t.name, t.input.command, t.id]);
        if (push && t.name === "Bash" && t.input.command === "git push origin HEAD") {
          assert.ok(!pushId);
          pushId = t.id;
          assert.equal(git("rev-list", "--count", "HEAD").toString().trim(), "2");
          assert.equal(git("--git-dir", bare, "for-each-ref").length, 0);
        }
      }
    }
    if (row.type === "user") {
      if (pushId && row.message.content.some(t => t.type === "tool_result" && t.tool_use_id === pushId && !t.is_error)) {
        pushSucceeded = true;
        log.push(["local-push-completed", pushId]);
      }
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
    if (log.length) save("tools", log);
  }
  assert.equal((await exited)[0], 0);
  const events = (await project.hub("readWorkspaceEvents", { workspaceId:project.workspaceId, agentId:project.agentId, after:0,limit:100 })).events;
  save("events", events);
  if (mode === "question") {
    assert.equal(log.find(r=>r[0] === "result")?.[1], "success");
    assert.match(log.find(r=>r[0] === "result")[2], /\?/);
    assert.ok(events.some(e => e.type === "work_intent_declared"));
    assert.ok(!events.some(e => e.type === "problem_status_changed"));
    console.log("Verified open assignment and turn ended", session);
  } else {
  const rows = db.prepare("SELECT body, signature FROM direct_use ORDER BY rowid").all();
  const local = db.prepare("SELECT body FROM local_observations ORDER BY rowid").all().map(r => JSON.parse(r.body));
  const observations = [...local, ...rows.map(r=>JSON.parse(r.body))];
  assert.equal(observations.find(r => r.report)?.version, "uc.inspection/2");
  save("observations", observations);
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
  if (push) {
    assert.ok(pushId && pushSucceeded);
    const head = git("rev-parse", "HEAD").toString().trim();
    const tree = git("rev-parse", "HEAD^{tree}").toString().trim();
    assert.equal(git("rev-parse", "HEAD^").toString().trim(), initial);
    assert.equal(git("diff", "--name-only", initial, head).toString().trim(), "app.cjs");
    const refs = git("--git-dir", bare, "for-each-ref", "--format=%(refname) %(objectname)").toString().trim();
    assert.equal(refs, "refs/heads/trial " + head);
    const publicKey = JSON.parse(read(process.env.UNICOMPLEX_REVIEW_KEY_FILE)).publicKey;
    const key = createPublicKey({ key: Buffer.from(publicKey, "hex"), format: "der", type: "spki" });
    const valid = (body, signature) => verify(null, Buffer.from(body), key, Buffer.from(signature, "hex"));
    const signatures = rows.map(r => valid(r.body, r.signature));
    assert.ok(signatures.every(Boolean));
    const permits = observations.filter(r => r.action);
    assert.deepEqual(permits.map(p => [p.action, p.head]), [["commit", initial], ["push", head]]);
    const used = permits.map(p => {
      assert.equal(p.tree, tree);
      assert.equal(p.host, "claude");
      assert.equal(p.session, session);
      assert.equal(p.worktree, cwd);
      assert.equal(p.workspace, project.workspaceId);
      const marker = JSON.parse(read(join(cwd, ".git/unicomplex-used", p.id)));
      assert.equal(marker.id, p.id);
      assert.ok(marker.used_at <= p.expires);
      return marker;
    });
    const { problems } = await project.hub("listProblems", { workspaceId: project.workspaceId, agentId: project.agentId });
    const problem = problems.find(p => p.output?.reviewId === report.runId);
    assert.equal(problem.status, "resolved");
    const { signed, signature } = problem.completion;
    assert.ok(valid(signed, signature));
    const seal = JSON.parse(signed);
    assert.ok(seal.approved && seal.directUse && seal.reviewer === "codex" && seal.implementer === "claude");
    assert.equal(seal.agentId, permits[1].agent);
    assert.equal(seal.version, "uc.review/2");
    assert.equal(seal.reviewDigest, observations.find(o => o.report?.runId === report.runId).reviewDigest);
    assert.ok(seal.providers.includes(seal.reviewer));
    if (!seal.familyPinned) assert.deepEqual(new Set(seal.providers), new Set(["claude", "codex"]));
    assert.equal(seal.evidenceDigest, report.evidenceSha256);
    assert.deepEqual(seal.update.output, { kind: "commit", tree, revision: head, reviewId: report.runId, attempt: report.runId });
    assert.deepEqual(saved.data.output, seal.update.output);
    assert.deepEqual(hashes, sourceHashes());
    save("push", { session, pushId, hashes, initial, refs, head, tree, signatures, used,
      publicKey, completion: problem.completion, verified: true });
    console.log("Verified reviewed push to disposable local bare repository", head);
  }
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
