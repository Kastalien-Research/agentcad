import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, realpathSync, readdirSync, readFileSync, rmSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";

for (const host of ["claude", "codex"])
  test(host + " leaves approved events without a handoff or Hub assignment", async (t) => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "uc6-")));
    const root = join(tmp, "source");
    const reader = join(tmp, "other");
    const home = join(tmp, "state");
    const memory = resolve(import.meta.dirname, "../memory");
    const approved = ["units error", "units still failing", "units match"].map(
      (label) => label + " " + randomUUID(),
    );
    const forbidden = "private-" + randomUUID();
    let server;
    let client;
    const env = { ...getDefaultEnvironment(), HOME: tmp, UNICOMPLEX_STATE_DIR: join(tmp, "private") };
    const git = (...args) =>
      execFileSync(
        "git",
        [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "commit.gpgsign=false",
          "-c",
          "user.email=test@example.invalid",
          "-c",
          "user.name=Test",
          ...args,
        ],
        { cwd: tmp, env, stdio: "pipe" },
      );
    git("init", "-q", root);
    git("-C", root, "commit", "--allow-empty", "-qm", "baseline");
    git("-C", root, "worktree", "add", "--detach", reader);
    const start = async () => {
      server = spawn(process.execPath, [join(memory, "main.mjs"), "serve", home], { env });
      const [ready] = await Promise.race([once(server.stdout, "data"), once(server, "exit")]);
      assert.equal(String(ready).trim(), "ready");
    };
    const stop = async () => {
      if (server && server.exitCode === null) {
        const exit = once(server, "exit");
        server.kill();
        await exit;
      }
      server = null;
    };
    t.after(async () => {
      if (client) await client.close();
      await stop();
      rmSync(tmp, { recursive: true, force: true });
    });
    execFileSync(
      process.execPath,
      [join(import.meta.dirname, "memory-observer-demo.mjs"), home, root, reader, host],
      { env, input: JSON.stringify(approved), stdio: "pipe" },
    );
    await start();
    const session_id = randomUUID();
    const observe = (name, params = {}) => {
      const child = spawn(process.execPath, [join(memory, "observe.mjs"), join(home, "observer")], {
        cwd: root,
        env,
      });
      let errors = "";
      child.stderr.on("data", (chunk) => {
        errors += chunk;
      });
      child.stdin.end(
        JSON.stringify({ cwd: root, hook_event_name: name, session_id, transcript_path: forbidden, ...params }),
      );
      return once(child, "exit").then(([code]) => {
        assert.equal(code, 0);
        assert.ok(!errors.includes("Observation unavailable"), name + " " + errors);
      });
    };
    await observe("SessionStart");
    for (const [index, line] of approved.entries()) {
      const ids = {
        tool_name: "Bash",
        tool_use_id: "call-" + index,
        turn_id: "work",
        tool_input: { command: forbidden },
      };
      await observe("PreToolUse", ids);
      const output = line + "\n" + forbidden;
      await observe("PostToolUse", { ...ids, tool_response: host === "claude" ? { stdout: output } : output });
    }
    await observe("PreToolUse", { tool_name: "Bash", tool_use_id: "unknown", turn_id: "other" });
    await stop();
    for (const file of readdirSync(home)) assert.equal(readFileSync(join(home, file)).includes(forbidden), false);
    await start();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(memory, "mcp.mjs"), join(home, "reader")],
      cwd: reader,
      env,
    });
    client = new Client({ name: "successor", version: "1" });
    await client.connect(transport);
    const call = async (name, params = {}) => {
      const result = await client.callTool({ name: "memory_" + name, arguments: { params } });
      assert.ok(!result.isError, JSON.stringify(result));
      return result.structuredContent;
    };
    const listing = await call("sessions");
    assert.equal(listing.items.length, 1);
    assert.equal(listing.items[0].coverage, "partial");
    assert.equal(listing.items[0].incomplete, 1);
    assert.equal(listing.items[0].unreported, 4);
    const hits = (await call("search", { terms: ["units"] })).items;
    assert.equal(hits.length, 3);
    const lines = [];
    for (const hit of hits) {
      const event = (await call("read", { ref: hit.ref, encoding: "text" })).items[0];
      assert.equal(event.fidelity, "approved_excerpt");
      assert.equal(event.proof, "host");
      lines.push(event.data);
    }
    assert.deepEqual(lines.sort(), approved.sort());
    const turns = await call("turns", { session: listing.items[0].session, verbatim: true });
    const startQuery = performance.now();
    const sql = await call("query", {
      sql: "SELECT ref,text FROM events WHERE kind=? ORDER BY ordinal LIMIT 12",
      bindings: ["returned"],
    }).finally(() =>
      t.diagnostic("Successor SQL round trip took " + Math.round(performance.now() - startQuery) + " ms"),
    );
    assert.equal(sql.stopReason, "complete");
    assert.deepEqual(sql.items.map((row) => row.text).sort(), approved);
    const denied = await client.callTool({
      name: "memory_query",
      arguments: { params: { sql: "SELECT * FROM sqlite_master" } },
    });
    assert.equal(denied.isError, true);
    assert.deepEqual(denied.structuredContent, { error: "QUERY_REJECTED", stopReason: "QUERY_REJECTED" });
    assert.equal(turns.items.flatMap((t) => t.events).length, 8);
    assert.equal(JSON.stringify(turns).includes(forbidden), false);
    assert.ok(!(await client.listTools()).tools.some((t) => t.name === "memory_capture"));
  });
