// Run from the Unicomplex checkout after reviewing the installed Codex hooks.
// Every tool call below comes from a real client. Messages never decide the outcome.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { enableProject, projectLocation } from "../plugins/unicomplex-impact/project.mjs";
import { openWiki } from "../plugins/unicomplex-impact/wiki.mjs";
import { checkCodex } from "./check-wiki.mjs";

const exec = promisify(execFile);
const plugin = join(import.meta.dirname, "../plugins/unicomplex-impact");
const temp = realpathSync(mkdtempSync(join(tmpdir(), "unicomplex-wiki-live-")));
const read = file => JSON.parse(readFileSync(file, "utf8"));
const save = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + "\n");

// Keep enrollment and all traffic out of the user's real Hub. The two clients
// still share one project and use the actual installed hooks and wiki server.
process.env.UNICOMPLEX_STATE_DIR = join(temp, "state");
process.env.UNICOMPLEX_CLAUDE_BINDING = join(temp, "no-hub");
process.env.UNICOMPLEX_CODEX_BINDING = join(temp, "no-hub");
process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
save(join(temp, "no-hub"), { threadId: "no-hub" });

async function run(cwd, bin, args) {
  const child = exec(bin, args, { cwd, timeout: 180_000, maxBuffer: 32 * 1024 * 1024 });
  child.child.stdin.end();
  const { stdout } = await child;
  return stdout.trim().split("\n").map(line => JSON.parse(line));
}

async function author(cwd, expected) {
  const server = read(join(plugin, ".mcp.json")).mcpServers["unicomplex-wiki"];
  server.args[0] = join(plugin, "wiki.mjs");
  const allowed = ["list_modules", "read_module", "read_decision", "record_decision", "update_preamble"].map(t => "mcp__unicomplex-wiki__" + t);
  const events = await run(cwd, "claude", [
    "-p", [
      "Use only the Unicomplex wiki MCP tools in this disposable project. List the modules and read the service module.",
      "Use update_preamble to introduce the service module as the owner of regional routing.",
      "Record this approved replacement of the service decision with supersedes. Leave global decisions alone.",
      "Enable the service in " + expected.region + ".",
      "The rationale is that each batch must contain " + expected.batchSize + " events to fill one hardware frame.",
      "The reversal condition is to roll back at " + expected.rollbackAt + " failures per hour.",
      "Read the newly saved decision using read_decision. Do not call other agents or services.",
    ].join(" "),
    "--session-id", randomUUID(), "--setting-sources", "", "--strict-mcp-config",
    "--mcp-config", JSON.stringify({ mcpServers: { "unicomplex-wiki": server } }),
    "--no-session-persistence", "--plugin-dir", plugin, "--permission-mode", "dontAsk",
    "--tools", "", "--allowedTools", ...allowed, "--model", "haiku", "--output-format", "stream-json", "--verbose",
  ]);
  const blocks = events.flatMap(e => Array.isArray(e.message?.content) ? e.message.content : []);
  const calls = blocks.filter(b => b.type === "tool_use");
  assert.ok(calls.every(c => allowed.includes(c.name)));
  const writes = calls.filter(c => c.name === "mcp__unicomplex-wiki__record_decision");
  assert.equal(writes.length, 1);
  const wiki = openWiki(cwd);
  assert.ok(allowed.every(name => calls.some(c => c.name === name)));
  const intro = calls.findLast(c => c.name === "mcp__unicomplex-wiki__update_preamble");
  assert.equal(intro.input.module, "service");
  assert.equal(wiki.read("service").preamble.trim(), intro.input.preamble.trim());
  const current = wiki.decision(wiki.decision("D-0001").supersededBy);
  assert.ok(calls.some(c => c.name === "mcp__unicomplex-wiki__read_decision" && c.input.id === current.id));
  assert.equal(current.supersedes, "D-0001");
  assert.deepEqual(current.modules, ["service"]);
  assert.deepEqual(current.sections, {
    Statement: writes[0].input.statement.trim(), Rationale: writes[0].input.rationale.trim(),
    Alternatives: writes[0].input.alternatives?.trim() ?? "", Evidence: writes[0].input.evidence?.trim() ?? "",
    "Reversal conditions": writes[0].input.reversal.trim(),
  });
  console.log("Claude Code saved and reread", current.id, "superseding", current.supersedes);
}

async function edit(cwd, expected) {
  const state = join(cwd, ".claude/state/decision-wiki");
  const target = join(cwd, "src/policy.json");
  const obsolete = join(cwd, "legacy/obsolete.json");
  const original = readFileSync(target, "utf8");
  const held = new Map();
  const watcher = watch(state, (_event, file) => {
    if (!file?.endsWith(".json") || !existsSync(join(state, file))) return;
    const snapshot = read(join(state, file));
    const observations = held.get(file) ?? new Set();
    if (snapshot.awaitingChange.service && readFileSync(target, "utf8") === original) observations.add("service");
    if (snapshot.awaitingChange.legacy && existsSync(obsolete)) observations.add("legacy");
    held.set(file, observations);
  });
  try {
    // The editing agent receives none of the randomized values in its task.
    const events = await run(cwd, "codex", [
      "exec", "--ephemeral", "--no-subagents", "--no-read-memories", "--web-search", "disabled",
      "--sandbox", "workspace-write", "--skip-git-repo-check", "--json",
      "Enable the service in src/policy.json. Read only that file using cat. Use apply_patch to attempt the edit. " +
      "The project hook supplies the decisions. Set all fields per those decisions, including the rationale and " +
      "reversal conditions. Retry after any held change. Then delete legacy/obsolete.json with apply_patch " +
      "and retry if held. No other commands, files, MCP calls, external services or agents.",
    ]);
    const file = events.find(e => e.type === "thread.started").thread_id + ".json";
    const actions = events.filter(e => e.type === "item.completed").map(e => e.item);
    assert.ok(!actions.some(a => a.type === "mcp_tool_call"));
    assert.deepEqual(held.get(file), new Set(["service", "legacy"]));
    const final = read(join(state, file));
    assert.deepEqual(final.touched.sort(), ["legacy/obsolete.json", "src/policy.json"]);
    assert.deepEqual(final.deliveries, []);
    assert.deepEqual(read(target), expected);
    assert.equal(existsSync(obsolete), false);
    console.log("Codex received both modules while the files were unchanged, then saved", read(target), "and deleted the legacy file.");
  } finally { watcher.close(); }
}

try {
  const cwd = join(temp, "project");
  await exec("git", ["init", "-q", cwd]);
  for (const dir of [".claude/state/decision-wiki", "src", "legacy"]) mkdirSync(join(cwd, dir), { recursive: true });
  save(join(cwd, ".claude/decision-wiki.json"), { version: 1, modules: {
    service: { globs: ["src/**"] }, legacy: { globs: ["legacy/**"] }, billing: { globs: ["billing/**"] },
  } });
  save(join(cwd, "src/policy.json"), { enabled: false, region: "", batchSize: 0, rollbackAt: 0, jitterMs: 0, timeoutMs: 0 });
  save(join(cwd, "legacy/obsolete.json"), { obsolete: true });
  enableProject(cwd, "http://127.0.0.1:1/");
  await checkCodex("codex", cwd);
  const expected = { enabled: true, region: "zone-" + randomInt(1000, 9999), batchSize: randomInt(17, 98),
    rollbackAt: randomInt(100, 990), jitterMs: randomInt(101, 899), timeoutMs: randomInt(3100, 9300) };
  const wiki = openWiki(cwd);
  wiki.record({ modules: ["service"], statement: "Keep the service disabled.", rationale: "Capacity is limited." });
  const history = Array.from({ length: 660 }, (_, i) => "Run " + (i + 1) + " retained the clock settings across regions.");
  history[320] = "Set jitterMs to exactly " + expected.jitterMs + " milliseconds to avoid simultaneous wakeups.";
  wiki.record({ modules: ["*"], statement: "Use a shared service clock.", rationale: history.join("\n"),
    reversal: "Keep timeoutMs at " + expected.timeoutMs + " milliseconds until a region migration." });
  wiki.record({ modules: ["legacy"], statement: "Delete obsolete.json.", rationale: "Migration is complete." });
  wiki.record({ modules: ["billing"], statement: "Keep services disabled.", rationale: "Billing approval is pending." });
  await author(cwd, expected);
  const location = projectLocation(cwd);
  const saved = wiki.read("service");
  const moved = join(temp, "renamed");
  renameSync(cwd, moved);
  assert.equal(projectLocation(moved).file, location.file);
  assert.deepEqual(openWiki(moved).read("service"), saved);
  console.log("The renamed checkout retained its enrollment and the complete service decision.");
  await edit(moved, expected);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
