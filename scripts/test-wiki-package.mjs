import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const source = resolve(import.meta.dirname, "../packages/decision-wiki");
const pinned = resolve(import.meta.dirname, "../node_modules/decision-wiki");

test("Node 24 standalone tarball preserves the pinned CLI, independent ledger, module and reversal content", t => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "uc-engine-")));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  // Pack without executing installation scripts or contacting a registry.
  const output = execFileSync("npm", ["pack", "--ignore-scripts", "--offline", "--json", "--pack-destination", temp],
    { cwd: source, encoding: "utf8", env: { ...process.env, npm_config_cache: join(temp, "npm-cache") } });
  const [{ filename }] = JSON.parse(output);
  execFileSync("tar", ["-xzf", filename], { cwd: temp });
  const extracted = join(temp, "package");
  const project = join(temp, "checkout");
  mkdirSync(join(project, ".claude"), { recursive: true });
  writeFileSync(join(project, ".claude/decision-wiki.json"), JSON.stringify(
    { version: 1, modules: { service: { globs: ["src/**"], gate: true } } }));
  for (const file of ["LICENSE", "decisions/D-0010.md", "hooks/hooks.json", ".claude-plugin/plugin.json"]) {
    assert.deepEqual(readFileSync(join(extracted, file)), readFileSync(join(pinned, file)));
  }
  assert.ok(!existsSync(join(temp, "node_modules")));
  assert.deepEqual(readdirSync(project), [".claude"]);
  const cmd = (root, args, input = {}) => execFileSync(process.execPath,
    [join(root, "src/cli.ts"), "-C", project, ...args],
    { cwd: temp, input: JSON.stringify(input), encoding: "utf8" });
  cmd(extracted, ["decide", "--module", "service", "--statement", "Unique obligation",
                  "--rationale", "Because both agents need it.", "--reversal", "Revisit after review."]);
  const ledger = join(project, "decisions/D-0001.md");
  const before = readFileSync(ledger);
  const outputs = [];
  // Node refuses TS stripping within node_modules. Exercise the exact
  // upstream source independently of either installed plugin.
  const reference = join(temp, "upstream");
  cpSync(join(pinned, "src"), join(reference, "src"), { recursive: true });
  cpSync(join(pinned, "package.json"), join(reference, "package.json"));
  for (const [idx, root] of [extracted, reference].entries()) {
    const input = { session_id: "read-" + idx, cwd: project, tool_name: "Edit",
      tool_input: { file_path: "src/main.ts" }, tool_use_id: "held" };
    const held = JSON.parse(cmd(root, ["hook", "pre-tool-use"], input)).hookSpecificOutput;
    assert.equal(held.permissionDecision, "deny");
    assert.ok(held.permissionDecisionReason.includes("Revisit after review."));
    outputs.push(held.permissionDecisionReason);
    cmd(root, ["hook", "post-tool-batch"], { ...input, tool_calls: [
      { tool_use_id: "held", tool_response: held.permissionDecisionReason },
    ] });
    assert.equal(cmd(root, ["hook", "pre-tool-use"], { ...input, tool_use_id: "retry" }), "");
    assert.deepEqual(readFileSync(ledger), before);
  }
  assert.equal(outputs[0], outputs[1]);
});
