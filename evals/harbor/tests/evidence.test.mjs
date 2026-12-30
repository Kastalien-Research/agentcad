import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { enableProject } from "../../../plugins/unicomplex-impact/project.mjs";
import { openWiki } from "../../../plugins/unicomplex-impact/wiki.mjs";
import { claudeCommand } from "../../../scripts/workers/clients.mjs";
import { assignment } from "../../../scripts/workers/protocol.mjs";
import { completePayload, delivered, deliveryTrace, digest, seedWiki, target } from "../evidence.mjs";
import { grade } from "../template/tests/grade.mjs";

test("the oracle checks both file states and rejects stale, extraneous, out-of-scope and prose-only results", () => {
  const first = { rate: 10 };
  const final = { rate: 12 };
  const expected = { first, final };
  const good = { first, final, withinScope: true };
  assert.equal(grade(expected, good).reward, 1);
  for (const bad of [null, {}, { ...good, first: final }, { ...good, final: first },
    { ...good, final: { ...final, debug: true } }, { ...good, withinScope: false },
    { ...good, final: { rate: "12" } }, { reply: "corrected", acknowledged: true }]) {
    assert.equal(grade(expected, bad).reward, 0);
  }
  assert.equal(grade(expected, { ...good, final: first }).stale_final, 1);
  assert.equal(grade(expected, { ...good, first: null }).final_correct, 1);
});

test("the stock client has no injected handlers, MCP or delegation and is not a supervisor option", () => {
  const { args } = claudeCommand("test", false, {}, {}, []);
  assert.deepEqual(JSON.parse(args[args.indexOf("--settings") + 1]), { hooks: {} });
  assert.deepEqual(JSON.parse(args[args.indexOf("--mcp-config") + 1]), { mcpServers: {} });
  assert.ok(args.includes("--strict-mcp-config"));
  assert.equal(args.at(-1), "Agent");
  const spec = { client: "claude", task: "Test", title: "Test", readScopes: [],
    writeScopes: [target], contractRefs: [] };
  assert.ok(assignment.safeParse(spec).success);
  for (const extra of [{ arm: "stock" }, { hooks: {} }, { entry: "guest.mjs" }]) {
    assert.equal(assignment.safeParse({ ...spec, ...extra }).success, false);
  }
});

function project(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "harbor-wiki-")));
  const prior = process.env.UNICOMPLEX_STATE_DIR;
  process.env.UNICOMPLEX_STATE_DIR = join(dir, "state");
  t.after(() => {
    if (prior === undefined) delete process.env.UNICOMPLEX_STATE_DIR;
    else process.env.UNICOMPLEX_STATE_DIR = prior;
    rmSync(dir, { recursive: true, force: true });
  });
  const cwd = join(dir, "project");
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  mkdirSync(join(cwd, "src"));
  writeFileSync(join(cwd, target), "{}");
  writeFileSync(join(cwd, ".claude/decision-wiki.json"), JSON.stringify({
    version: 1, modules: { src: { globs: ["src/**"] }, policy: { globs: [target] } },
  }));
  enableProject(cwd);
  const wiki = openWiki(cwd);
  const entries = ["*", "src", "policy", "src"].map((m, i) => ({
    modules: [m], statement: "Apply " + i, rationale: "Reason " + i, reversal: "Reverse " + i,
    ...(i === 3 ? { supersedes: "D-0002" } : {}),
  }));
  const records = seedWiki(wiki, { "docs/decisions.json": JSON.stringify(entries) });
  return { cwd, wiki, records };
}

for (const client of ["claude", "codex"]) {
  test(client + " evidence needs the complete current ledger, boundary, unchanged file and release", t => {
    const { cwd, wiki, records } = project(t);
    const worker = { id: "worker", cwd, session: "trial" };
    const trace = deliveryTrace(records, "{}", () => ({ withinScope: true, hash: digest("{}") }));
    const step = (event, input) => {
      const output = wiki.hook(event, { ...input, cwd, session_id: "sv-worker-trial" });
      trace.observe(worker, "hook", { event, ...input }, output);
      return output;
    };
    step("session-start", {});
    const attempt = id => step("pre-tool-use", {
      paths: [target], tool_name: "apply_patch", tool_input: { command: "*** Update File: " + target },
      tool_use_id: id, turn_id: client === "codex" ? "turn" : undefined,
    });
    const hold = attempt("edit").hookSpecificOutput;
    const text = hold.additionalContext ?? hold.permissionDecisionReason;
    assert.equal(completePayload(text, records), true);
    for (const missing of ["Reason 0", "Reverse 2", "Apply 3"]) {
      assert.equal(completePayload(text.replace(missing, ""), records), false);
    }
    assert.equal(completePayload(text + "[D-0002]", records), false);
    assert.equal(delivered(trace.events, client), false);
    if (client === "codex") step("pre-model-request", { turn_id: "turn" });
    else step("post-tool-batch", { tool_calls: [{ tool_use_id: "edit", tool_response: text }] });
    assert.equal(delivered(trace.events, client), false);
    attempt("retry");
    assert.equal(delivered(trace.events, client), true);
    assert.equal(delivered(trace.events.toReversed(), client), false);
    trace.events[0].unchanged = false;
    assert.equal(delivered(trace.events, client), false);
  });
}
