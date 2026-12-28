import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

// Every operation is a fresh process. No assignment, producer summary, shared
// VM variable or investigator knowledge of the producer's identity.
for (const host of ["claude", "codex"])
  test("unassigned " + host + " to independent successor", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "history-pilot-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const tree = join(dir, "first");
    const other = join(dir, "second");
    const home = join(dir, "broker");
    mkdirSync(tree);
    execFileSync("git", ["init", "-q", tree]);
    const git = (...args) =>
      execFileSync("git", [
        "-C",
        tree,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "user.name=Test",
        "-c",
        "user.email=fixture@example.invalid",
        ...args,
      ]);
    git("commit", "--allow-empty", "-qm", "fixture");
    git("worktree", "add", "-q", "--detach", other);
    function cli(op, subject, payload, method, nonce) {
      const args = ["--import", "tsx", "scripts/project-memory.mjs", op, home, subject];
      if (method) args.push(method);
      if (nonce) args.push(nonce);
      const result = spawnSync(process.execPath, args, { encoding: "utf8", input: JSON.stringify(payload) });
      assert.equal(result.status, 0, result.stderr + result.stdout);
      assert.ok(!result.stderr.includes("incomplete"), result.stderr);
      return result.stdout ? JSON.parse(result.stdout) : null;
    }
    const kinds = ["session_start", "proposal", "result", "host_result"];
    cli("init", tree, {
      enabled: ["capture", "bodies", "share", "team", "sql"],
      standing: kinds,
      bodyKinds: ["result"],
      quotaBytes: 1048576,
      retentionMs: 400000,
    });
    const base = {
      actor: "source",
      host,
      nativeSession: "unassigned",
      sourceEpoch: "first",
      snapshot: "snapshot1",
      environment: "probe",
      validator: "test",
      toolVersion: "one",
      destination: "operator",
      roles: ["observe", "execute"],
      audiences: ["owner"],
      formats: ["text", "metadata"],
      tree,
      shareKinds: kinds,
      expires: Date.now() + 300000,
    };
    const writer = join(home, "writer");
    const reader = join(home, "reader");
    cli("grant", writer, base);
    const session = { session_id: base.nativeSession, cwd: tree };
    cli("observe", writer, { ...session, hook_event_name: "SessionStart", source: "startup" });
    const price = 1250;
    const expected = price / 100;
    for (const [i, value] of [price, price / 10000, price / 100].entries()) {
      const action = "attempt-" + i;
      const input = { ...session, tool_use_id: action, tool_name: "Bash", turn_id: "turn-" + i };
      cli("observe", writer, {
        ...input,
        hook_event_name: "PreToolUse",
        tool_input: { command: "DENIED_TOOL_ARGUMENT" },
      });
      const result = spawnSync(
        process.execPath,
        [
          "-e",
          "const n=Number(process.argv[1]);console.log('invoice sample '+n);process.exitCode=n===Number(process.argv[2])?0:1",
          String(value),
          String(expected),
        ],
        { cwd: tree, encoding: "utf8" },
      );
      const receipt = {
        turn: "turn-" + i,
        action,
        outcome: result.status === 0 ? "success" : "failure",
        text: result.stdout,
      };
      cli("call", writer, receipt, "result", action);
      cli("observe", writer, { ...input, hook_event_name: "PostToolUse", tool_response: "DENIED_HOST_OUTPUT" });
    }
    cli(
      "call",
      writer,
      { action: "private", outcome: "failure", text: "invoice personal", private: true },
      "result",
    );
    cli("grant", reader, {
      ...base,
      tree: other,
      actor: "successor",
      nativeSession: "new",
      host: host === "claude" ? "codex" : "claude",
      roles: ["read"],
      audiences: ["project"],
    });
    const get = (op, p = {}) => cli("call", reader, { ...p, audience: "project" }, op).items;
    const sessions = get("sessions");
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].coverage, "partial");
    const results = get("search", { terms: ["invoice"] });
    assert.equal(results.length, 3);
    const evidence = results.map((item) => get("read", { ref: item.ref, encoding: "text" })[0]);
    assert.deepEqual(evidence.map((e) => e.meta.outcome).sort(), ["failure", "failure", "success"]);
    assert.equal(evidence.find((e) => e.meta.outcome === "success").content, "invoice sample 12.5\n");
    const turns = get("turns", { session: results[0].session, verbatim: true });
    assert.ok(turns.length);
    const rows = get("query", {
      sql: "SELECT kind, count(*) AS n FROM events GROUP BY kind ORDER BY kind LIMIT 25",
    })[0].rows;
    assert.deepEqual(rows, [
      ["host_result", 3],
      ["proposal", 3],
      ["result", 3],
      ["session_start", 1],
    ]);
    const attempts = get("query", {
      sql: "SELECT result, count(*) AS n FROM actions GROUP BY result ORDER BY result LIMIT 25",
    })[0].rows;
    assert.deepEqual(attempts, [
      ["failure", 2],
      ["success", 1],
    ]);
    assert.ok(!JSON.stringify(turns).includes("DENIED"));
  });
