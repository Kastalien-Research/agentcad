import test from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, realpathSync, rmSync } from "node:fs";
import { enableProject } from "../plugins/unicomplex-impact/project.mjs";
import { hook, openWiki } from "../plugins/unicomplex-impact/wiki.mjs";

for (const host of ["codex", "claude"])
  test(host + " rechecks pending requests independently of collection", async (t) => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "uc6-")));
    const home = join(tmp, "svc");
    const root = join(tmp, "repo");
    process.env.UNICOMPLEX_STATE_DIR = join(tmp, "state");
    mkdirSync(join(root, ".claude"), { recursive: true });
    const session = "native-session";
    const run = (op, ...args) => {
      const result = execFileSync(
        process.execPath,
        [join(import.meta.dirname, "memory-wiki-demo.mjs"), op, home, ...args],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      return result ? JSON.parse(result) : undefined;
    };
    writeFileSync(
      join(root, ".claude/decision-wiki.json"),
      JSON.stringify({
        version: 1,
        modules: {
          core: { globs: ["src/**"] },
          invoice: { globs: ["src/invoice/**"] },
          ui: { globs: ["ui/*"] },
        },
      }),
    );
    enableProject(root);
    const wiki = openWiki(root);
    for (const module of ["*", "core", "invoice", "ui"]) {
      wiki.record({
        modules: [module],
        statement: module + " rule",
        rationale: module + " full rationale",
        reversal: module + " reversal",
      });
    }
    run("init", root);
    const service = spawn(process.execPath, [join(import.meta.dirname, "../memory/main.mjs"), "serve", home]);
    const done = once(service, "exit");
    t.after(async () => {
      if (service.exitCode === null) service.kill();
      await done;
      delete process.env.UNICOMPLEX_INBOX;
      delete process.env.UNICOMPLEX_STATE_DIR;
      rmSync(tmp, { recursive: true, force: true });
    });
    const ready = await Promise.race([once(service.stdout, "data"), done]);
    assert.equal(String(ready[0]).trim(), "ready");
    process.env.UNICOMPLEX_INBOX = join(home, "inbox");
    const input = { cwd: root, session_id: session, ...(host === "codex" ? { turn_id: "t" } : {}) };
    hook("session-start", input);
    run("bind", root, host, session, "invoice");
    const path = join(root, "src/invoice/a.js");
    mkdirSync(join(root, "src/invoice"), { recursive: true });
    writeFileSync(path, "old");
    const edit = (tool_use_id, target = path) =>
      hook("pre-tool-use", { ...input, tool_use_id, tool_name: "Edit", tool_input: { file_path: target } });
    const text = (output) =>
      output.hookSpecificOutput.additionalContext ?? output.hookSpecificOutput.permissionDecisionReason;
    function deliver(id, output) {
      for (const module of ["*", "core", "invoice"]) {
        assert.ok(text(output).includes(module + " full rationale"), text(output));
        assert.ok(text(output).includes(module + " reversal"));
      }
      if (host === "codex") hook("pre-model-request", input);
      else hook("post-tool-batch", { ...input, tool_calls: [{ tool_use_id: id, tool_response: text(output) }] });
    }
    deliver("one", edit("one"));
    assert.equal(edit("retry"), null);
    const first = run("send", "0");
    assert.equal(first.possible, true);
    const held = edit("two");
    assert.ok(text(held).includes(first.request));
    assert.equal(edit("sibling").hookSpecificOutput.permissionDecision, "deny");
    const second = run("send", "1");
    deliver("two", held);
    const refresh = edit("three");
    assert.ok(text(refresh).includes(second.request));
    assert.equal(readFileSync(path, "utf8"), "old");
    deliver("three", refresh);
    assert.equal(edit("retry2"), null);
    assert.equal(edit("again"), null);
    delete process.env.UNICOMPLEX_INBOX;
    assert.match(text(edit("missing-grant")), /scoped message check is unavailable/);
    process.env.UNICOMPLEX_INBOX = join(home, "inbox");
    assert.equal(run("inspect", first.exchange).messages[0].seenBy, null);
    const third = run("send", "2");
    run("ack", third.request);
    assert.equal(edit("already-seen"), null);
    hook("post-compact", input);
    deliver("compact", edit("compact"));
    service.kill();
    await done;
    assert.match(text(edit("offline")), /scoped message check is unavailable/);
  });
