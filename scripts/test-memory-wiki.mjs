import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { enableProject } from "../plugins/unicomplex-impact/project.mjs";
import { hook, openWiki } from "../plugins/unicomplex-impact/wiki.mjs";
import { issue } from "../src/memory/authority.ts";
import { command } from "../src/memory/control.ts";
import { reviewScope } from "../src/memory/wiki.ts";
import { projectLocation } from "../plugins/unicomplex-impact/project.mjs";

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "pm-wiki-"));
  const cwd = join(root, "project");
  const home = join(root, "service");
  const previous = process.env.UNICOMPLEX_STATE_DIR;
  process.env.UNICOMPLEX_STATE_DIR = join(root, "state");
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    if (previous) process.env.UNICOMPLEX_STATE_DIR = previous;
    else delete process.env.UNICOMPLEX_STATE_DIR;
  });
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  mkdirSync(join(cwd, "src"), { recursive: true });
  execFileSync("git", ["init", "-q", cwd]);
  writeFileSync(
    join(cwd, ".claude", "decision-wiki.json"),
    JSON.stringify({
      version: 1,
      modules: {
        all: { globs: ["src/**"] },
        billing: { globs: ["src/invoice.ts"] },
        other: { globs: ["other/**"] },
      },
    }),
  );
  const file = join(cwd, "src/invoice.ts");
  writeFileSync(file, "before");
  enableProject(cwd, "http://127.0.0.1:1");
  const wiki = openWiki(cwd);
  for (const module of ["*", "all", "billing"])
    wiki.record({
      modules: [module],
      statement: "Rule " + module,
      rationale: "Why " + module,
      reversal: "Undo if " + module,
    });
  function step(action, ...args) {
    return JSON.parse(
      execFileSync(process.execPath, ["--import", "tsx", "scripts/memory-live.mjs", action, home, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
  }
  return { root, cwd, home, wiki, step, file };
}
for (const host of ["claude", "codex"])
  test(host + " reads unanswered messages once per delivery and retains outstanding requests", (t) => {
    const { cwd, file, wiki, step } = setup(t);
    const input = {
      cwd,
      session_id: "native",
      tool_name: "Bash",
      tool_input: { command: "rm src/invoice.ts" },
      ...(host === "codex" ? { turn_id: "turn" } : {}),
    };
    const fire = (event, overrides = {}) => hook(event, { ...input, ...overrides }, host);
    const pre = (id) => fire("pre-tool-use", { tool_use_id: id })?.hookSpecificOutput;
    function receive(id, r) {
      assert.equal(r.permissionDecision, "deny");
      const text = r.additionalContext || r.permissionDecisionReason;
      for (const m of ["*", "all", "billing"])
        assert.ok(text.includes("Why " + m) && text.includes("Undo if " + m), text);
      assert.equal(readFileSync(file, "utf8"), "before");
      if (host === "codex") fire("pre-model-request");
      else fire("post-tool-batch", { tool_calls: [{ tool_use_id: id, tool_response: text }] });
      return text;
    }
    fire("session-start");
    step("bind", cwd, host, "native", "billing");
    receive("first", pre("first"));
    assert.equal(pre("ok"), undefined);
    const posted = step("post", "Question A");
    const a = pre("a");
    assert.equal(pre("parallel").permissionDecision, "deny");
    assert.equal(fire("pre-tool-use", { tool_use_id: "other", tool_input: { command: "rm logo" } }), null);
    assert.equal(
      fire("pre-tool-use", { tool_use_id: "child", agent_id: "child" }).hookSpecificOutput.permissionDecision,
      "deny",
    );
    assert.ok(receive("a", a).includes("Question A"));
    assert.equal(pre("after"), undefined);
    assert.equal(step("read").messages[0].ack, null);
    assert.equal(pre("repeat"), undefined);
    step("ack");
    step("post", "Already answered");
    step("ack");
    assert.equal(pre("skip"), undefined);
    const b = step("post", "First during hold");
    const held = pre("held");
    step("ack", b.exchange, b.id);
    assert.equal(pre("still-held").permissionDecision, "deny");
    step("post", "Second during hold");
    receive("held", held);
    const fresh = pre("fresh");
    assert.ok(receive("fresh", fresh).includes("Second during hold"));
    wiki.record({
      modules: ["billing"],
      statement: "New",
      rationale: "Why billing changed",
      reversal: "Undo if billing",
      supersedes: "D-0003",
    });
    assert.ok(receive("replacement", pre("replacement")).includes("Why billing changed"));
    assert.equal(pre("passed"), undefined);
    fire(host === "codex" ? "post-compact" : "session-start", { source: "compact" });
    receive("reset", pre("reset"));
    assert.equal(pre("last"), undefined);
    assert.equal(step("read", posted.exchange).messages.length, 2);
  });

test("a reverse question guards the producer's assignment in the original task channel", (t) => {
  const { cwd, home, step } = setup(t);
  step("bind", cwd, "claude", "consumer", "billing");
  const { exchange, id } = step("post", "Review units");
  const { a, b } = JSON.parse(readFileSync(join(home, "fixture.json")));
  command(home, a, "assign", {
    task: "writer",
    owner: "producer",
    expected: 0,
    modules: ["other"],
    lease: Date.now() + 60000,
  });
  issue(home, {
    actor: "producer",
    tree: cwd,
    host: "codex",
    nativeSession: "writer",
    sourceEpoch: "v1",
    task: "writer",
    snapshot: "s",
    environment: "test",
    validator: "v",
    toolVersion: "1",
    destination: "client",
    roles: ["coordinate"],
    audiences: ["owner"],
    expires: Date.now() + 60000,
  });
  const feed = reviewScope(projectLocation(cwd), "codex", { session_id: "writer" });
  const { message } = command(home, b, "reply", {
    exchange,
    reply: id,
    message: "Round before tax?",
    question: true,
  });
  assert.deepEqual(feed.pending(["billing"]), []);
  const [pending] = feed.pending(["other"]);
  assert.equal(pending.request, message);
  assert.equal(pending.channel, "dependent");
  command(home, a, "reply", { exchange, reply: message, message: "Yes" });
  assert.deepEqual(feed.pending(["other"]), []);
});

test("a damaged index never silently permits an edit or replaces the old hashes", (t) => {
  const { cwd, wiki } = setup(t);
  const index = join(cwd, "decisions/.index.json");
  writeFileSync(index, '{"D-0001":');
  const denied = hook(
    "pre-tool-use",
    {
      cwd,
      session_id: "bad",
      tool_use_id: "edit",
      tool_name: "Bash",
      tool_input: { command: "rm src/invoice.ts" },
    },
    "claude",
  );
  assert.equal(denied.hookSpecificOutput.permissionDecision, "deny");
  assert.throws(() => wiki.record({ modules: ["billing"], statement: "bad", rationale: "test" }), /index/);
  assert.equal(readFileSync(index, "utf8"), '{"D-0001":');
});

for (const [a, b] of [
  ["cli", "cli"],
  ["plugin", "plugin"],
  ["plugin", "cli"],
])
  test("contested replacement " + a + " / " + b, async (t) => {
    const { cwd, wiki } = setup(t);
    const before = readFileSync(join(cwd, "decisions/D-0001.md"));
    function write(mode, name, replace) {
      const entry = {
        modules: ["billing"],
        statement: name,
        rationale: "reason",
        reversal: "undo",
        ...(replace ? { supersedes: "D-0001" } : {}),
      };
      const script =
        "import {openWiki} from " +
        JSON.stringify(new URL("../plugins/unicomplex-impact/wiki.mjs", import.meta.url).href) +
        ";openWiki(process.cwd()).record(" +
        JSON.stringify(entry) +
        ")";
      const args =
        mode === "cli"
          ? [
              resolve("packages/decision-wiki/src/cli.ts"),
              "decide",
              "--module",
              "billing",
              "--statement",
              name,
              "--rationale",
              "reason",
              "--reversal",
              "undo",
              ...(replace ? ["--supersedes", "D-0001"] : []),
            ]
          : ["--input-type=module", "-e", script];
      return new Promise((resolve) =>
        spawn(process.execPath, args, { cwd, stdio: "ignore" }).once("close", resolve),
      );
    }
    const outcomes = await Promise.all([write(a, "first", true), write(b, "second", true)]);
    assert.equal(outcomes.filter((x) => x === 0).length, 1);
    assert.deepEqual(before, readFileSync(join(cwd, "decisions/D-0001.md")));
    assert.equal(wiki.decision("D-0001").supersededBy, "D-0004");
    assert.equal(wiki.decision("D-0004").sections.Statement, ["first", "second"][outcomes.indexOf(0)]);
    const writers = [write(a, "append1", false), write(b, "append2", false)];
    for (let i = 0; i < 25; i++) wiki.read("billing");
    assert.deepEqual(await Promise.all(writers), [0, 0]);
    assert.equal(readdirSync(join(cwd, "decisions")).filter((f) => /^D-/.test(f)).length, 6);
    assert.equal(Object.keys(JSON.parse(readFileSync(join(cwd, "decisions/.index.json")))).length, 6);
  });
