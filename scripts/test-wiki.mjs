// Supplemental integration checks. Run the live clients for acceptance.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { attachProject, enableProject, projectLocation } from "../plugins/unicomplex-impact/project.mjs";
import { hook, openWiki } from "../plugins/unicomplex-impact/wiki.mjs";

const plugin = join(import.meta.dirname, "../plugins/unicomplex-impact");
const config = { version: 1, modules: {
  core: { globs: ["src/**"], gate: true }, api: { globs: ["src/api/**"] }, ui: { globs: ["ui/**"] },
} };
const entry = { modules: ["core"], statement: "Keep records ordered.", rationale: "The reader stops at the first gap.",
  reversal: "Revisit if the reader can skip gaps.", evidence: "A gap halted the reader.", alternatives: "Out of order." };
const session = { session_id: "example", turn_id: "turn", tool_use_id: "call", tool_name: "apply_patch",
  tool_input: { command: "*** Begin Patch\n*** Delete File: src/api/old.js\n*** End Patch" } };
const read = p => JSON.parse(readFileSync(p, "utf8"));

function fixture(t) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "unicomplex wiki-")));
  const root = join(tmp, "main");
  process.env.UNICOMPLEX_STATE_DIR = join(tmp, "unicomplex");
  mkdirSync(join(root, ".claude"), { recursive: true });
  writeFileSync(join(root, ".claude/decision-wiki.json"), JSON.stringify(config));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  return root;
}

async function client(t, cwd, host = "codex") {
  const codex = host === "codex";
  const path = join(plugin, codex ? "dist/codex-mcp.json" : ".mcp.json");
  const settings = read(path).mcpServers["unicomplex-wiki"];
  const transport = new StdioClientTransport({
    command: settings.command, args: settings.args.map(a => a.replace("${CLAUDE_PLUGIN_ROOT}", plugin)),
    cwd, env: { ...getDefaultEnvironment(), UNICOMPLEX_STATE_DIR: process.env.UNICOMPLEX_STATE_DIR },
  });
  const c = new Client({ name: "project-test", version: "1" });
  await c.connect(transport);
  t.after(() => c.close());
  return c;
}

async function call(c, name, args = {}) {
  const result = await c.callTool({ name, arguments: args });
  if (result.isError) throw new Error(result.content[0]?.text);
  return result.structuredContent;
}

test("a wiki alone or a Unicomplex enrollment alone cannot expose tools or create state", async t => {
  const cwd = fixture(t);
  const c = await client(t, cwd);
  assert.deepEqual((await c.listTools()).tools, []);
  assert.equal(hook("pre-tool-use", { ...session, cwd }), undefined);
  assert.equal(existsSync(join(cwd, ".claude/state")), false);
  const plain = join(cwd, "../plain");
  mkdirSync(plain);
  enableProject(plain);
  assert.deepEqual((await (await client(t, plain)).listTools()).tools, []);
  assert.equal(hook("pre-tool-use", { ...session, cwd: plain }), undefined);
});

test("a rename keeps the enrollment while a new checkout at the old path starts unbound", t => {
  const original = fixture(t);
  execFileSync("git", ["init", "-q", original]);
  enableProject(original);
  const before = projectLocation(original);
  const decision = openWiki(original).record(entry);
  const moved = join(original, "../renamed");
  renameSync(original, moved);
  enableProject(moved);
  const after = projectLocation(moved);
  assert.equal(after.id, before.id);
  assert.equal(after.file, before.file);
  assert.equal(openWiki(moved).decision(decision.id).sections.Statement, entry.statement);

  execFileSync("git", ["init", "-q", original]);
  assert.equal(projectLocation(original).file, undefined);
  enableProject(original);
  assert.notEqual(projectLocation(original).file, before.file);
  assert.throws(() => attachProject(original, before.file));
});

test("an existing project exposes its wiki before setup and keeps its UUID when moved after setup", async t => {
  const root = fixture(t);
  execFileSync("git", ["init", "-q", root]);
  enableProject(root);
  const before = projectLocation(root);
  const decision = openWiki(root).record(entry);
  // Recreate the on-disk layout that predates UUID markers.
  const key = createHash("sha256").update(before.root).digest("hex");
  const previous = join(before.state, key, "project.sqlite");
  renameSync(dirname(before.file), dirname(previous));
  rmSync(before.marker);

  const clientBeforeSetup = await client(t, root);
  const saved = await call(clientBeforeSetup, "read_decision", { id: decision.id });
  assert.equal(saved.sections.Rationale, entry.rationale);
  assert.equal(hook("pre-tool-use", { ...session, cwd: root }).hookSpecificOutput.permissionDecision, "deny");
  assert.equal(projectLocation(root).file, previous);
  assert.equal(existsSync(before.marker), false);
  assert.throws(() => enableProject(root, "http://127.0.0.1:1/"));
  assert.equal(existsSync(before.marker), false);

  enableProject(root);
  const moved = join(root, "../renamed");
  renameSync(root, moved);
  assert.equal(projectLocation(moved).id, before.id);
  assert.equal(projectLocation(moved).file, previous);
  const afterMove = await client(t, moved, "claude");
  assert.deepEqual(await call(afterMove, "read_decision", { id: decision.id }), saved);
  execFileSync("git", ["init", "-q", root]);
  assert.equal(projectLocation(root).file, undefined);
});

test("attaching a previous enrollment reuses its database in place", t => {
  const root = fixture(t);
  const existing = join(root, "../existing");
  mkdirSync(existing);
  enableProject(existing);
  const before = projectLocation(existing);
  process.env.UNICOMPLEX_STATE_DIR = join(root, "../another-state");
  attachProject(root, before.file);
  assert.equal(projectLocation(root).file, before.file);
  enableProject(root);
  assert.equal(projectLocation(root).id, before.id);
  assert.equal(projectLocation(root).file, before.file);
  assert.ok(openWiki(root));
});

test("two host transports share the saved ledger and guard stale edits to the introduction", async t => {
  const root = fixture(t);
  enableProject(root);
  const a = await client(t, root, "claude");
  const b = await client(t, root);
  assert.deepEqual((await call(a, "list_modules")).modules.map(m => m.module), Object.keys(config.modules));
  const first = await call(a, "record_decision", entry);
  const original = readFileSync(join(root, first.path), "utf8");
  const info = await call(b, "read_module", { module: "core" });
  assert.deepEqual(first.contractRefs, [info.contractRef]);
  const saved = await call(b, "read_decision", { id: first.id });
  assert.deepEqual(saved.sections, { Statement: entry.statement, Rationale: entry.rationale,
    Alternatives: entry.alternatives, Evidence: entry.evidence, "Reversal conditions": entry.reversal });
  const change = { module: "core", revision: info.revision, preamble: "Consumers rely on ordered delivery." };
  const intro = await call(a, "update_preamble", change);
  await assert.rejects(call(b, "update_preamble", { ...change, preamble: "Stale" }));
  const next = await call(b, "record_decision", { ...entry, modules: ["api"], statement: "Allow gaps.", supersedes: first.id });
  assert.deepEqual(next.contractRefs.sort(), ["decision-wiki:api", "decision-wiki:core"]);
  assert.equal(readFileSync(join(root, first.path), "utf8"), original);
  assert.equal((await call(a, "read_decision", { id: first.id })).supersededBy, next.id);
  const fresh = await call(a, "read_module", { module: "core" });
  assert.equal(fresh.preamble.trim(), change.preamble);
  assert.notEqual(fresh.revision, intro.revision);
  await assert.rejects(call(b, "record_decision", { ...entry, supersedes: first.id }));
  await assert.rejects(call(b, "record_decision", { ...entry, modules: ["constructor"] }));
  await assert.rejects(call(b, "read_module", { module: "../private" }));
  await assert.rejects(call(b, "record_decision", { ...entry, cwd: "/" }));
  assert.deepEqual(Object.keys(read(join(root, "decisions/.index.json"))), [first.id, next.id]);
});

test("Codex change waits for the right agent and turn, then resets on compaction", t => {
  const cwd = fixture(t);
  enableProject(cwd);
  const api = openWiki(cwd);
  api.record(entry);
  const input = { ...session, cwd, agent_id: "writer" };
  const fire = (event, overrides = {}) => hook(event, { ...input, ...overrides });
  const attempt = id => fire("pre-tool-use", { tool_use_id: id });
  const state = () => read(join(cwd, ".claude/state/decision-wiki/example.json"));
  fire("session-start");
  assert.equal(attempt("one").hookSpecificOutput.permissionDecision, "deny");
  fire("pre-model-request", { turn_id: "other" });
  fire("pre-model-request", { agent_id: "teammate" });
  assert.equal(attempt("two").hookSpecificOutput.permissionDecision, "deny");
  assert.deepEqual(state().touched, []);
  fire("pre-model-request");
  assert.deepEqual(state().surfaced, ["writer/core", "writer/api"]);
  assert.equal(attempt("three"), null);
  assert.deepEqual(state().touched, ["src/api/old.js"]);
  assert.equal(fire("stop").decision, "block");
  fire("post-compact");
  assert.equal(attempt("four").hookSpecificOutput.permissionDecision, "deny");
  assert.deepEqual(state().surfaced, []);
});

test("simultaneous replacements through two servers cannot fork one decision", async t => {
  const root = fixture(t);
  enableProject(root);
  const a = await client(t, root);
  const b = await client(t, root, "claude");
  const first = await call(a, "record_decision", entry);
  const results = await Promise.allSettled([a, b].map((c, i) =>
    call(c, "record_decision", { ...entry, statement: "Replacement " + i, supersedes: first.id })));
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  const successor = (await call(a, "read_decision", { id: first.id })).supersededBy;
  assert.equal((await call(b, "read_decision", { id: successor })).supersedes, first.id);
  assert.equal(Object.keys(read(join(root, "decisions/.index.json"))).length, 2);
});

test("an ignored wiki is shared by linked worktrees and code paths use the editing worktree", async t => {
  const main = fixture(t);
  const other = join(main, "../worktree");
  const git = (...args) => execFileSync("git", ["-C", main, "-c", "core.hooksPath=/dev/null",
    "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args],
    { stdio: "pipe" });
  git("init", "-q");
  writeFileSync(join(main, ".gitignore"), ".claude/\ndocs/wiki/\ndecisions/\n");
  mkdirSync(join(main, "src"));
  writeFileSync(join(main, "src/x.js"), "");
  git("add", ".");
  git("commit", "-qm", "Initial");
  git("worktree", "add", "--detach", other);
  enableProject(main);
  const a = await client(t, main);
  const b = await client(t, join(other, "src"));
  const saved = await call(b, "record_decision", entry);
  assert.equal((await call(a, "read_decision", { id: saved.id })).sections.Statement, entry.statement);
  assert.equal(existsSync(join(other, saved.path)), false);
  const input = { session_id: "writer", tool_use_id: "c", cwd: other,
    tool_name: "Edit", tool_input: { file_path: join(other, "src/x.js") } };
  const result = hook("pre-tool-use", input).hookSpecificOutput;
  assert.equal(result.permissionDecision, "deny");
  hook("post-tool-batch", { ...input, tool_calls: [{ tool_use_id: "c", tool_response: result.permissionDecisionReason }] });
  assert.equal(hook("pre-tool-use", { ...input, tool_use_id: "d" }), null);
  assert.deepEqual(read(join(main, ".claude/state/decision-wiki/writer.json")).touched, ["src/x.js"]);
});

test("unreadable or redirected wiki paths cannot grant a change", t => {
  const cwd = fixture(t);
  enableProject(cwd);
  symlinkSync(join(cwd, ".."), join(cwd, "decisions"), "dir");
  assert.equal(hook("pre-tool-use", { cwd, ...session }).hookSpecificOutput.permissionDecision, "deny");
  writeFileSync(join(cwd, ".claude/decision-wiki.json"), "{");
  assert.equal(hook("pre-tool-use", { cwd, ...session }).hookSpecificOutput.permissionDecision, "deny");
});

const execute = promisify(execFile);
const cli = join(import.meta.dirname, "../packages/decision-wiki/src/cli.ts");

for (const second of ["standalone", "bundled"]) {
  test(`standalone and ${second} writers serialize replacements and preserve independent appends`, async t => {
    const cwd = fixture(t);
    enableProject(cwd);
    const wiki = openWiki(cwd);
    const first = wiki.record(entry);
    const original = readFileSync(join(cwd, first.path));
    const write = (type, statement, supersedes) => {
      const args = type === "standalone"
        ? ["--experimental-strip-types", cli, "-C", cwd, "decide", "--module", "core", "--statement", statement,
          "--rationale", entry.rationale, "--reversal", entry.reversal, ...(supersedes ? ["--supersedes", supersedes] : [])]
        : ["--input-type=module", "-e", `import {openWiki} from ${JSON.stringify(join(plugin, "wiki.mjs"))};
          openWiki(process.cwd()).record(${JSON.stringify({...entry, statement, supersedes})});`];
      return execute(process.execPath, args, { cwd, timeout: 15000 });
    };
    const results = await Promise.allSettled([write("standalone", "Alpha", first.id), write(second, "Beta", first.id)]);
    const failed = results.filter(r => r.status === "rejected");
    assert.equal(failed.length, 1, JSON.stringify(results));
    assert.match(failed[0].reason.stderr, /already superseded|Concurrent ledger change/);
    const next = wiki.decision(first.id).supersededBy;
    assert.equal(wiki.decision(next).sections.Statement, results[0].status === "fulfilled" ? "Alpha" : "Beta");
    assert.deepEqual(readFileSync(join(cwd, first.path)), original);
    await Promise.all([write("standalone", "Independent A"), write(second, "Independent B")]);
    const ids = Object.keys(read(join(cwd, "decisions/.index.json")));
    assert.equal(ids.length, 4);
    assert.deepEqual(ids.slice(2).map(id => wiki.decision(id).sections.Statement).sort(), ["Independent A", "Independent B"]);
    await execute(process.execPath, ["--experimental-strip-types", cli, "-C", cwd, "lint"], {cwd});
  });
}

test("scoped requests reopen a complete overlapping read and survive another request and ack during delivery", t => {
  const cwd = fixture(t);
  enableProject(cwd);
  const live = (...args) => {
    const [op, ...rest] = args;
    return JSON.parse(execFileSync(process.execPath, ["--import", "tsx", join(import.meta.dirname, "memory-live.mjs"),
      op, cwd, ...rest], {encoding:"utf8", env:{...process.env, NODE_NO_WARNINGS:"1"}}));
  };
  live("init");
  live("bind", "codex", session.session_id);
  const wiki = openWiki(cwd);
  wiki.record(entry);
  wiki.record({...entry, modules:["api"], statement:"Check field size."});
  wiki.record({...entry, modules:["*"], statement:"Preserve compatibility."});
  const fire = (event, extra = {}) => hook(event, {...session, cwd, ...extra}, "codex");
  const attempt = tool_use_id => fire("pre-tool-use", {tool_use_id});
  const review = id => {
    const held = attempt(id).hookSpecificOutput;
    assert.equal(held.permissionDecision, "deny");
    for (const part of [entry.statement, entry.rationale, entry.reversal, "Check field size.", "Preserve compatibility."]) {
      assert.ok(held.additionalContext.includes(part), part);
    }
    return held.additionalContext;
  };
  fire("session-start");
  review("first");
  fire("pre-model-request");
  assert.equal(attempt("allowed"), null);
  const seen = live("post", "api", "Already handled.");
  live("ack", seen.request);
  assert.equal(attempt("seen"), null);
  const pending = live("post", "api", "Can clients decode this?");
  assert.match(review("reread"), /Can clients decode this/);
  live("ack", pending.request);
  assert.equal(attempt("sibling").hookSpecificOutput.permissionDecision, "deny");
  const later = live("post", "api", "Which clients?");
  fire("pre-model-request");
  assert.match(review("again"), /Which clients/);
  fire("pre-model-request");
  assert.equal(attempt("after"), null);
  assert.equal(attempt("repeat"), null);
  assert.equal(live("read", later.exchange).messages[0].ack, null);
  assert.equal(fire("pre-tool-use", {agent_id:"other"}).hookSpecificOutput.permissionDecision, "deny");
});


test("an isolated standalone package reads the pinned format and the old CLI reads decisions written after cutover", t => {
  const cwd = fixture(t);
  const standalone = join(cwd, "../standalone");
  const pinned = join(cwd, "../pinned");
  cpSync(realpathSync(join(import.meta.dirname, "../node_modules/decision-wiki")), pinned, {recursive:true});
  cpSync(dirname(dirname(cli)), standalone, {recursive:true});
  const run = (pkg, ...args) => execFileSync(process.execPath, ["--experimental-strip-types", join(pkg,"src/cli.ts"),
    "-C",cwd,...args], {cwd,encoding:"utf8",env:{PATH:process.env.PATH,HOME:dirname(cwd),NODE_NO_WARNINGS:"1"}});
  const record = (pkg,name,...args) => run(pkg,"decide","--module","core","--statement",name,
    "--rationale",entry.rationale,"--reversal",entry.reversal,...args);
  record(pinned,"Original");
  const prior = readFileSync(join(cwd,"decisions/D-0001.md"));
  assert.match(run(standalone,"lint"),/0 error/);
  record(standalone,"Successor","--supersedes","D-0001");
  const saved = ["decisions/D-0001.md","decisions/D-0002.md","decisions/.index.json",".claude/decision-wiki.json","docs/wiki/core.md"];
  const capture = () => saved.map(file => readFileSync(join(cwd,file)));
  const before = capture();
  assert.match(run(pinned,"lint"),/0 error/);
  assert.deepEqual(capture(), before);
  assert.deepEqual(before[0], prior);
  assert.equal(projectLocation(cwd).file, undefined);
});
