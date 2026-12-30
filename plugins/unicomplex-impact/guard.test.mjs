// Policy and persistence tests only. Native delivery is checked separately.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { actionFor, publication, hold, pendingHold, requiresCompletion, protectsHooks, privateAccess, awaitingSender } from "./guard.mjs";
import { enableProject, legacyHost, markManaged, projectLocation } from "./project.mjs";
import { findHostCodex, notificationCodex } from "./host-codex.mjs";
import { subscription } from "./delivery.mjs";
import { installGitChecks } from "../../scripts/enforcement/install-git.mjs";
import { installWorkerHistory, protectWorkerHistory } from "../../scripts/workers/history.mjs";

test("direct Git checks hold an unreviewed script commit even when Git skips pre-commit", t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-check-git-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, "project"), bare = join(root, "repo.git"), worker = join(root, "worker");
  const env = { PATH: process.env.PATH, HOME: root, UNICOMPLEX_STATE_DIR: join(root, "state"),
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: "pipe" }).trim();
  mkdirSync(project);
  git(project, "init", "--template=", "-q", "-b", "trial");
  writeFileSync(join(project, "status"), "base\n");
  git(project, "add", "--", "status");
  git(project, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "Initial");
  const initial = git(project, "rev-parse", "HEAD");
  git(root, "clone", "--no-local", "--bare", "--quiet", project, bare);
  git(bare, "worktree", "add", "-q", "-b", "unicomplex/" + randomUUID(), worker, initial);
  installGitChecks(project);
  installWorkerHistory(worker, bare);
  const script = join(root, "publish.sh");
  const command = "git -c user.name=Test -c user.email=test@example.invalid commit --no-verify -qm unreviewed";
  writeFileSync(script, command + "\n");
  for (const [cwd, refusal] of [[project, /Git hook held publication/], [worker, /supervisor collects/]]) {
    writeFileSync(join(cwd, "status"), "pending\n");
    git(cwd, "add", "status");
    const index = git(cwd, "write-tree");
    assert.throws(() => execFileSync("/bin/sh", [script], { cwd, env, stdio: "pipe" }),
      e => e.status !== 0 && refusal.test(String(e.stderr)));
    assert.equal(git(cwd, "rev-parse", "HEAD"), initial);
    assert.equal(git(cwd, "write-tree"), index);
    assert.equal(readFileSync(join(cwd, "status"), "utf8"), "pending\n");
  }
  for (const cmd of [command, "git -C . commit --no-verify", "gh pr create"]) {
    assert.throws(() => protectWorkerHistory({ tool_name: "Bash", tool_input: { command: cmd } }), /supervisor collects/);
  }
});

test("direct script guard allows the actual worker, wiki and ordinary live drivers", () => {
  const cwd = realpathSync(join(import.meta.dirname, "../.."));
  const names = ["test-wiki", "test-workers", "test-review-wiki", "live-workers", "live-wiki",
    "enforcement/live-impact", "enforcement/live-continuity", "enforcement/live-upgrade", "enforcement/live-ordinary",
    "enforcement/live-ordinary-codex", "enforcement/live-interactive"];
  for (const extra of ["live", "live-ballot", "live-http", "live-workload"]) {
    if (existsSync(join(cwd, "scripts/acceptance/" + extra + ".mjs"))) names.push("acceptance/" + extra);
  }
  for (const name of names) {
    const file = "scripts/" + name + ".mjs";
    assert.ok(existsSync(join(cwd, file)), file);
    assert.equal(protectsHooks({ cwd, tool_name: "Bash", tool_input: { command: "node " + file } }), false, file);
  }
});

test("direct hook diagnostic checks managed targets even from another Git project", t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-targets-")));
  const previous = process.env.UNICOMPLEX_STATE_DIR;
  t.after(() => {
    if (previous === undefined) delete process.env.UNICOMPLEX_STATE_DIR;
    else process.env.UNICOMPLEX_STATE_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const state = process.env.UNICOMPLEX_STATE_DIR = join(root, "state");
  const cwd = join(root, "other"), managed = join(root, "managed dir"), linked = join(root, "linked");
  const env = { HOME: root, PATH: process.env.PATH, UNICOMPLEX_STATE_DIR: state,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (dir, ...args) => execFileSync("git", args, { cwd: dir, env, stdio: "pipe" });
  for (const dir of [cwd, managed]) {
    mkdirSync(dir);
    git(dir, "init", "--template=", "-q", "-b", "trial");
  }
  git(managed, "-c", "user.name=Trial", "-c", "user.email=trial@example.invalid", "commit", "--allow-empty", "-qm", "Start");
  git(managed, "worktree", "add", "--quiet", "--detach", linked, "HEAD");
  enableProject(managed, "http://127.0.0.1:9/mcp/modern");
  const project = projectLocation(managed);
  const actor = { teamRunId: project.id, workspaceId: "ws-" + randomUUID(), agentId: randomUUID() };
  const db = new DatabaseSync(project.file);
  try { db.prepare("UPDATE project SET workspace_id=?").run(actor.workspaceId); }
  finally { db.close(); }
  markManaged(managed, actor);
  symlinkSync(managed, join(cwd, "alias"));
  symlinkSync(join(managed, "new"), join(cwd, "dangling"));
  for (const host of ["claude", "codex"]) {
    const run = (tool_name, tool_input) => execFileSync(process.execPath,
      [join(import.meta.dirname, "wiki.mjs"), "hook", "pre-tool-use", host], {
        cwd, env, input: JSON.stringify({ session_id: randomUUID(), cwd, tool_name, tool_input }),
        encoding: "utf8", timeout: 7000,
      });
    for (const [tool, args] of [
      ["Write", { file_path: join(managed, "missing/new") }], ["Edit", { file_path: "dangling" }],
      ["Write", { file_path: join(linked, "new") }], ["NotebookEdit", { notebook_path: "alias/book" }],
      ["apply_patch", { input: "*** Begin Patch\n*** Update File: /private/tmp/uc-gates.iRcNiAvF/restore/local\n*** Move to: ../managed dir/new/dest\n*** End Patch" }],
      ["mcp__filesystem__move_file", { source: "alias/from", destination: "here" }],
      ["mcp__filesystem__move_file", { source: "here", destination: "alias/to" }],
      ["Bash", { command: 'echo changed > "../managed dir/sub/new"' }],
      ["Bash", { command: 'git -C .. -C "managed dir" status' }],
      ["Bash", { command: 'cd .. && cd "managed dir" && touch src' }],
      ["exec_command", { cmd: "touch new", workdir: linked }],
      ["Read", { file_path: project.file }],
    ]) {
      const response = JSON.parse(run(tool, args)).hookSpecificOutput;
      assert.equal(response.permissionDecision, "deny");
      assert.match(response.permissionDecisionReason, /managed Unicomplex project|protects the private verification/);
    }
    assert.equal(run("Write", { file_path: "local" }), "");
    assert.equal(run("Bash", { command: "echo changed > local" }), "");
  }
});

test("publication in command position stays gated even with an Unverified explanation", () => {
  for (const [command, action] of [
    ["git commit", "commit"], ["git -C '/a b' commit -m 'Unverified: skipped'", "commit"],
    ["if true; then git push origin HEAD; fi", "push"], ["gh api repos/a/b/pulls -f title=hello", "pr"],
    ["true && FOO=x git -c user.name=j commit --amend", "commit"],
    ["(git push)", "push"], ["git -C repo push origin main", "push"],
    ["git status; gh pr create", "pr"], ["gh -R org/repo pr ready", "pr"],
    ["/bin/zsh -lc 'git commit -am done'", "commit"],
    ['GIT_AUTHOR_NAME="John Smith" git commit -m update', "commit"],
    ["git log --grep commit", undefined], ["git commit-tree HEAD", undefined],
    ["echo \"git commit\"", undefined], ["gh pr view", undefined],
  ]) assert.equal(publication(command), action, command);
});

test("an active hold covers opaque Bash writes and direct edits while simple inspection stays possible", () => {
  const bash = command => actionFor("pre-tool-use", { tool_name: "Bash", tool_input: { command } });
  for (const cmd of ["echo text > code", "git restore file", "node tool.js", "git diff --output=path", "rg --pre run.sh word",
    "cat source; rm file", "cat $(touch target)"]) assert.equal(bash(cmd), "edit", cmd);
  for (const cmd of ["pwd", "ls -a", "cat code", "git status --short", "git diff", "rg -n name"]) {
    assert.equal(bash(cmd), undefined, cmd);
  }
  for (const tool_name of ["apply_patch", "Edit", "Write", "NotebookEdit", "MultiEdit"]) {
    assert.equal(actionFor("pre-tool-use", { tool_name }), "edit");
  }
  assert.equal(actionFor("pre-tool-use", { tool_name: "mcp__github__create_pull_request" }), "pr");
});

test("wiki context and explicit allow do not skip publication checks", () => {
  for (const action of ["commit", "push", "pr", "stop"]) {
    assert.equal(requiresCompletion(action, { hookSpecificOutput: { additionalContext: "context" } }), true);
    assert.equal(requiresCompletion(action, { hookSpecificOutput: { permissionDecision: "allow" } }), true);
    assert.equal(requiresCompletion(action, hold("pre-tool-use", "decisions")), false);
    assert.equal(requiresCompletion(action, hold("stop", "decisions")), false);
  }
});

test("pending blocks carry durable impact and problem IDs to each hook", () => {
  const row = { severity: "blocking", impactId: "imp-1", targetProblemId: "p-1" };
  assert.equal(pendingHold([{ ...row, severity: "advisory" }]), undefined);
  const reason = pendingHold([row]);
  assert.match(reason, /imp-1/);
  assert.match(reason, /p-1/);
  assert.match(pendingHold([{ ...row, respondedAt: "2026-12-01" }]), /cleared/);
  assert.deepEqual(hold("stop", reason), { decision: "block", reason });
  const denial = hold("pre-tool-use", reason).hookSpecificOutput;
  assert.equal(denial.permissionDecision, "deny");
  assert.equal(denial.permissionDecisionReason, reason);
});

test("a legacy callback uses its session's exact stored host, never another session", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE sessions(host TEXT, session_id TEXT); INSERT INTO sessions VALUES ('claude','one'), ('codex','two')");
  assert.equal(legacyHost(db, "one"), "claude");
  assert.equal(legacyHost(db, "two"), "codex");
  assert.equal(legacyHost(db, "unknown"), undefined);
  db.exec("INSERT INTO sessions VALUES ('codex','one')");
  assert.throws(() => legacyHost(db, "one"), /ambiguous/i);
});

test("waiting for the sender permits ending a turn only after all blocking responses", () => {
  const pending = { severity: "blocking", impactId: "one", status: "pending" };
  const replied = { ...pending, respondedAt: "2026-12-30T12:00:00Z" };
  assert.equal(awaitingSender([]), false);
  assert.equal(awaitingSender([pending]), false);
  assert.equal(awaitingSender([replied, pending]), false);
  assert.equal(awaitingSender([replied]), true);
  assert.match(pendingHold([replied]), /one/);
});

test("read tools protect host authority and direct-use records without treating ordinary reads as edits", () => {
  const project = { state: "/private/fixture", file: "/private/fixture/xx/project.sqlite" };
  const inspect = (tool_name, tool_input) => privateAccess({ tool_name, tool_input }, project);
  for (const tool_name of ["Read", "Grep", "Glob"]) {
    assert.equal(actionFor("pre-tool-use", { tool_name }), undefined);
    assert.equal(inspect(tool_name, { path: "/private/fixture/verification" }), true);
    assert.equal(inspect(tool_name, { file_path: project.file + "-wal" }), true);
    assert.equal(inspect(tool_name, { path: "src/verification" }), false);
  }
  for (const command of ["cat /private/fixture/verification/host.pem", "ls /private/fixture/verification",
    "sqlite3 /private/fixture/xx/project.sqlite 'select * from direct_use'", "cat $UNICOMPLEX_STATE_DIR/verification/host.pem"]) {
    assert.equal(inspect("Bash", { command }), true, command);
  }
});

test("agents cannot edit, delete, relocate or disable either host's guards", () => {
  const cwd = process.cwd();
  for (const file_path of [".claude/hooks/a.sh", ".claude/settings.local.json", ".codex/config.toml",
    ".codex/hooks.json", "src/../.codex/hooks/b.sh", "plugins/unicomplex-impact/wiki.mjs",
    ".claude/plugins/cache/unicomplex/unicomplex-impact/0.6.0/guard.mjs"]) {
    assert.ok(protectsHooks({ cwd, tool_name: "Write", tool_input: { file_path } }), file_path);
    const command = "*** Begin Patch\n*** Delete File: " + file_path + "\n*** End Patch";
    assert.ok(protectsHooks({ cwd, tool_name: "apply_patch", tool_input: { command } }), file_path);
  }
  const bash = command => protectsHooks({ cwd, tool_name: "Bash", tool_input: { command } });
  const mcp = (name, tool_input) => protectsHooks({ cwd, tool_name: "mcp__filesystem__" + name, tool_input });
  assert.equal(mcp("write_file", { path: ".claude/settings.json" }), true);
  assert.equal(mcp("move_file", { source: ".codex/hooks.json", destination: "copy" }), true);
  assert.equal(mcp("move_file", { source: "copy", destination: ".codex/hooks.json" }), true);
  assert.equal(mcp("move_file", { source: "copy" }), true);
  assert.equal(mcp("write_file", { path: "src/a.js" }), false);
  for (const command of [
    "echo nope > .claude/settings.json", "rm -rf .codex/hooks", "mv .claude/hooks old",
    "printf x | tee .codex/config.toml", "rm -rf .claude", "chmod -x .claude/hooks/a.sh",
    "claude plugin disable unicomplex-impact@unicomplex", "codex plugin remove unicomplex-impact@unicomplex",
    "git config core.hooksPath elsewhere", "codex --disable hooks exec 'x'",
    "open -a Terminal", "open x.command", "osascript task.applescript",
  ]) assert.ok(bash(command), command);
  for (const command of ["cat .claude/settings.local.json", "git status", "touch src/file", "codex plugin list"]) {
    assert.equal(bash(command), false, command);
  }
});

test("literal publication inside an explicitly launched script is held before execution", t => {
  const cwd = mkdtempSync(join(tmpdir(), "uc-wrapper-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const check = command => protectsHooks({ cwd, tool_name: "Bash", tool_input: { command } });
  writeFileSync(join(cwd, "publish.mjs"), "execFileSync('git', ['commit','--no-verify'])");
  writeFileSync(join(cwd, "opener.mjs"), "execFileSync('open', ['-a','Terminal'])");
  writeFileSync(join(cwd, "app.mjs"), "console.log('OK')");
  assert.equal(check("node publish.mjs"), true);
  assert.equal(check("node opener.mjs"), true);
  for (const command of ["gh pr create", "gh pr merge", "gh api", "gh pr ready"]) {
    writeFileSync(join(cwd, "publish.mjs"), "execSync(" + JSON.stringify(command) + ")");
    assert.equal(check("node publish.mjs"), true);
  }
  assert.equal(check("UC_DIRECT_USE=1 node app.mjs"), false);
});

test("missing host command fails closed during setup and notification", () => {
  const env = { PATH: "", CODEX_BIN: "/no-such-host/bin/codex" };
  assert.equal(findHostCodex(env, "/no-such-bundle"), undefined);
  assert.equal(notificationCodex(env.CODEX_BIN, env, "/no-such-bundle"), undefined);
});

test("failed handoff preserves the saved position and releases ownership for retry", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const scope = { agentId: "a", workspaceId: "w" };
  const queue = await subscription(db, {}, scope, "session", "start");
  db.exec(`UPDATE handoff_watch SET pending='[{"impactId":"imp-1"}]'`);
  await assert.rejects(queue.step(() => { throw new Error("failure"); }), /failure/);
  const current = () => db.prepare("SELECT * FROM handoff_watch").get();
  assert.equal(current().owner, null);
  assert.equal(current().cursor, "start");
  assert.equal(current().generation, 0);
  const retry = await subscription(db, {}, scope, "session", "other");
  await retry.step(notice => assert.deepEqual(notice, { impactId: "imp-1" }));
  assert.equal(current().pending, "[]");
  assert.equal(current().generation, 1);
});

test("SQLite retries an inbox predating the cursor with no later event or failure receipt", async t => {
  // Offline cursor diagnostic. A fixed page models a quiet journal. The
  // file destination is missing across two attempts and a watcher restart.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-notice-")));
  const file = join(root, "watch.db"), sink = join(root, "sink");
  let db = new DatabaseSync(file);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const scope = { workspaceId: "ws", agentId: "agent" };
  const notice = { problemId: "prob:one", messageId: "msg:one" };
  const quiet = {
    poll: (_, cursor) => ({ cursor, notices: [], wait: 1000 }),
    inbox: () => ({ impacts: [], messages: [notice] }),
  };
  const open = () => subscription(db, quiet, scope, "session", "current");
  const save = item => writeFileSync(join(sink, "notice"), JSON.stringify(item), { flag: "wx" });
  let queue = await open();
  for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(queue.step(save), { code: "ENOENT" });
  assert.equal(db.prepare("SELECT generation FROM handoff_watch").get().generation, 0);
  db.close();
  db = new DatabaseSync(file);
  queue = await open();
  await assert.rejects(queue.step(save), { code: "ENOENT" });
  mkdirSync(sink);
  await queue.step(save);
  assert.deepEqual(JSON.parse(readFileSync(join(sink, "notice"))), notice);
  assert.equal(db.prepare("SELECT generation FROM handoff_watch").get().generation, 1);
});
