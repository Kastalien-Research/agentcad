// Cross-process recovery with two disposable worktrees. No installed hooks,
// Hub, model provider or private files are needed. Every call restarts Node.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const root = realpathSync(mkdtempSync(join(tmpdir(), "memory-successor-")));
const [a, b] = process.argv[2] === "claude" ? ["claude", "codex"] : ["codex", "claude"];
const first = join(root, "worker"),
  second = join(root, "successor");
const owner = join(root, "owner.json"),
  writer = join(root, "worker.json"),
  reader = join(root, "reader.json");
const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", NODE_NO_WARNINGS: "1" };
const run = (args, input = {}) => {
  const r = spawnSync(process.execPath, ["--import", "tsx", "src/memory/cli.ts", ...args], {
    encoding: "utf8",
    env,
    input: JSON.stringify(input),
  });
  assert.equal(r.status, 0, r.stderr + " " + r.stdout);
  return r.stdout ? JSON.parse(r.stdout) : null;
};
const call = (file, op, params) => run(["call", file, op], params).items;
const get = (op, params = {}) => call(reader, op, { audience: "project", ...params });
try {
  mkdirSync(join(first, ".claude"), { recursive: true });
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-C",
        first,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { env, stdio: "pipe" },
    );
  git("init", "-q");
  writeFileSync(
    join(first, ".claude/decision-wiki.json"),
    JSON.stringify({
      version: 1,
      modules: {
        invoice: { globs: ["worker.mjs"] },
        billing: { globs: ["*.mjs"] },
      },
    }),
  );
  const file = join(first, "worker.mjs");
  writeFileSync(file, "console.log(1250)");
  git("add", ".");
  git("commit", "-qm", "Fixture");
  git("worktree", "add", "--detach", second);
  run(["init", owner, join(root, "store"), first], {
    features: ["capture", "text", "share", "team", "query"],
  });
  const expires = Date.now() + 120000;
  run(["grant", owner, writer], {
    principal: "original",
    host: a,
    native: "original",
    tree: first,
    roles: ["observer", "executor"],
    expires,
    mapper: true,
    shareKinds: ["start", "proposal", "returned", "test_result"],
    bodyKinds: ["test_result", "output"],
    snapshot: "checkout-v1",
  });
  const observer = (input) => run(["observe", writer], { session_id: "original", cwd: first, ...input });
  observer({ hook_event_name: "SessionStart" });
  observer({
    hook_event_name: "PreToolUse",
    turn_id: "t0",
    tool_use_id: "pending",
    tool_name: "Bash",
    tool_input: { command: "NOT IN ARCHIVE" },
  });
  call(writer, "capture", { kind: "output", body: "private witness" });
  const observed = [];
  for (const [i, factor] of [1, 10, 100].entries()) {
    const action = "try-" + i;
    const turn = "turn-" + i;
    const proposal = call(writer, "capture", {
      kind: "proposal",
      turn,
      action,
      tool: "test",
      targets: ["worker.mjs"],
      grounding: {
        status: "cited",
        sources: [{ resource: "currency", revision: "c2", property: "amount cents", target: "worker.mjs" }],
      },
    });
    assert.equal(proposal[0].grounding, "cited");
    writeFileSync(file, "console.log(1250/" + factor + ")");
    const result = execFileSync(process.execPath, [file], { env, encoding: "utf8", cwd: first }).trim();
    const status = result === "12.5" ? "success" : "failure";
    const body = "invoice check c2 " + status + " observed " + result;
    observed.push(body);
    call(writer, "capture", { kind: "test_result", turn, action, result: status, body });
  }
  // No assignment, close receipt, user-facing summary, or explicit publication.
  run(["grant", owner, reader], {
    principal: "new-worker",
    host: b,
    native: "new",
    tree: second,
    roles: ["team"],
    expires,
  });
  const sessions = get("sessions");
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].coverage, "partial");
  assert.equal(sessions[0].unresolved.length, 1);
  const hits = get("search", { terms: ["invoice"] });
  assert.equal(hits.length, 3);
  assert.equal(get("search", { terms: ["private"] }).length, 0);
  const turns = get("turns", { session: sessions[0].session_ref, content: true });
  assert.equal(turns.length, 5);
  const sql = get("query", {
    sql: "SELECT e.ref,e.ordinal FROM events AS e JOIN sessions AS s ON s.session_ref=e.session_ref WHERE e.kind=? ORDER BY e.ordinal LIMIT 20",
    bindings: ["test_result"],
  });
  const evidence = sql.map((row) => get("read", { ref: row.ref, encoding: "text" })[0].data);
  assert.deepEqual(evidence, observed);
  const sources = get("sources", { resource: "currency" });
  assert.equal(sources.length, 6);
  assert.equal(get("sources", { module: "invoice" }).length, 3);
  console.log(
    JSON.stringify(
      {
        producer: a,
        successor: b,
        sessions: sessions.length,
        coverage: sessions[0].coverage,
        missing: sessions[0].unresolved.length,
        turns: turns.length,
        evidence,
        reverseLinks: sources.length,
        privateHits: 0,
      },
      null,
      2,
    ),
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
