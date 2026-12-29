import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { enableProject } from "../plugins/unicomplex-impact/project.mjs";
import { hook, openWiki } from "../plugins/unicomplex-impact/wiki.mjs";

const root = join(import.meta.dirname, "..");
const cli = join(root, "packages/decision-wiki/src/cli.ts");
const bundle = join(root, "plugins/unicomplex-impact/wiki.mjs");
const exec = promisify(execFile);
const entry = { modules: ["api"], statement: "Preserve units.", rationale: "This importer sees cents.",
  reversal: "Revisit on a decimal contract.", evidence: "Fixture.", alternatives: "Reject." };

function project(t) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "uc-scoped-")));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  process.env.UNICOMPLEX_STATE_DIR = join(tmp, "state");
  const cwd = join(tmp, "tree");
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  execFileSync("git", ["init", "-q", cwd]);
  writeFileSync(join(cwd, ".claude/decision-wiki.json"), JSON.stringify({ version: 1,
    modules: { api: { globs: ["api/**"] }, other: { globs: ["other/**"] } } }));
  enableProject(cwd);
  return { tmp, cwd, api: openWiki(cwd) };
}

test("pinned records, standalone append, shared plugin lock and pinned readback", async t => {
  const { tmp, cwd, api } = project(t);
  const original = join(tmp, "pinned");
  cpSync(realpathSync(join(root, "node_modules/decision-wiki")), original, { recursive: true });
  const pinned = join(original, "src/cli.ts");
  const decide = (path, name, prior) => [path, "-C", cwd, "decide", "--module", "api",
    "--statement", name, "--rationale", entry.rationale, "--reversal", entry.reversal,
    ...(prior ? ["--supersedes", prior] : [])];
  const write = (client, name, prior) => {
    const args = client === "cli" ? decide(cli, name, prior)
      : ["--input-type=module", "-e",
        "import {openWiki} from " + JSON.stringify(bundle) + ";openWiki(process.cwd()).record(" +
          JSON.stringify({ ...entry, statement: name, supersedes: prior }) + ")"];
    return exec(process.execPath, args, { cwd, timeout: 15000 });
  };
  execFileSync(process.execPath, decide(pinned, entry.statement), { cwd });
  let old = "D-0001";
  for (const [a, b] of [["cli", "cli"], ["bundle", "bundle"], ["cli", "bundle"]]) {
    const path = join(cwd, "decisions", old + ".md");
    const bytes = readFileSync(path);
    const results = await Promise.allSettled([write(a, "left", old), write(b, "right", old)]);
    const winners = results.flatMap((r, i) => r.status === "fulfilled" ? [i] : []);
    assert.equal(winners.length, 1, JSON.stringify(results));
    assert.deepEqual(readFileSync(path), bytes);
    const next = api.decision(old).supersededBy;
    assert.equal(api.decision(next).supersedes, old);
    assert.equal(api.decision(next).sections.Statement, ["left", "right"][winners[0]]);
    old = next;
  }
  await Promise.all([write("cli", "free-a"), write("bundle", "free-b")]);
  assert.equal(Object.keys(JSON.parse(readFileSync(join(cwd, "decisions/.index.json")))).length, 6);
  for (const reader of [pinned, cli]) execFileSync(process.execPath, [reader, "-C", cwd, "lint"], { cwd });
});

test("new requests hold concurrent edits through current wiki and request redelivery without acknowledging", t => {
  const { tmp, cwd, api } = project(t);
  const contact = (op, ...args) => JSON.parse(execFileSync(process.execPath,
    ["--import", "tsx", "scripts/check-contact.mjs", op, cwd, join(tmp, "registry"), ...args], { cwd: root }));
  const first = api.record(entry);
  api.record({ ...entry, modules: ["*"], rationale: "Global rationale." });
  api.record({ ...entry, modules: ["other"], rationale: "Unrelated rationale." });
  contact("init", "codex", "api");
  const input = { cwd, session_id: "session", turn_id: "turn", tool_name: "apply_patch" };
  let count = 0;
  function attempt(scope = "api") {
    return hook("pre-tool-use", { ...input, tool_use_id: "attempt" + ++count,
      tool_input: { command: "*** Begin Patch\n*** Delete File: " + scope + "/file\n*** End Patch" } }, "codex");
  }
  function receipt() { hook("pre-model-request", input, "codex"); }
  hook("session-start", input, "codex");
  assert.match(JSON.stringify(attempt()), /Scoped channel check unavailable/);
  contact("bind", "session");
  for (const scope of ["api", "other"]) {
    assert.equal(attempt(scope).hookSpecificOutput.permissionDecision, "deny");
    receipt();
    assert.equal(attempt(scope), null);
  }
  const seen = contact("ask", "api", "Review and acknowledge.");
  contact("ack", seen.exchange, seen.request);
  assert.equal(attempt(), null);
  const pending = contact("ask", "api", "Inspect amounts.");
  assert.equal(attempt("other"), null);
  const hold = attempt();
  for (const field of [entry.rationale, entry.reversal, "Global rationale.", pending.request]) {
    assert.ok(JSON.stringify(hold).includes(field), JSON.stringify(hold));
  }
  assert.equal(attempt().hookSpecificOutput.permissionDecision, "deny");
  const newer = contact("ask", "api", "Check the new revision.");
  api.record({ ...entry, statement: "Use decimal edition.", supersedes: first.id });
  receipt();
  const second = JSON.stringify(attempt());
  assert.ok(second.includes("Use decimal edition.") && second.includes(newer.request), second);
  receipt();
  assert.equal(attempt(), null);
  assert.equal(attempt(), null);
  assert.equal(contact("inbox").filter(r => r.status === "pending").length, 2);
  const closing = contact("ask", "api", "Review another change.");
  assert.equal(attempt().hookSpecificOutput.permissionDecision, "deny");
  contact("ack", closing.exchange, closing.request);
  assert.equal(attempt().hookSpecificOutput.permissionDecision, "deny");
  receipt();
  assert.equal(attempt(), null);
  hook("post-compact", input, "codex");
  assert.equal(attempt().hookSpecificOutput.permissionDecision, "deny");
});
