// Exercise real integration assertions against disposable source copies.
// A load error, missing dependency or unrelated failure never kills a mutant.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "../..");
const root = mkdtempSync(join(tmpdir(), "uc-gate-mutants-"));
function run(name, success) {
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap",
    "--test-name-pattern=" + name, "scripts/acceptance/managed.test.mjs"],
  { cwd: root, timeout: 60000, encoding: "utf8" });
  assert.equal(result.status, success ? 0 : 1, result.stdout + result.stderr);
  assert.ok(result.stdout.includes((success ? "\nok " : "\nnot ok ") + "1 - " + name), result.stdout);
  if (!success) assert.match(result.stdout, /ERR_ASSERTION/);
}
try {
  for (const dir of ["node_modules", "plugins", "packages"]) symlinkSync(join(repo, dir), join(root, dir), "dir");
  cpSync(join(repo, "scripts"), join(root, "scripts"), { recursive: true });
  for (const [gate, file, before, after, name] of [
    ["G1", "workers/manager.mjs", "if (!w.writeScopes.length || gate.ready(w))", "if (true)", "I05 omitted host source"],
    ["G2", "acceptance/policy.mjs", 'if (state === "ELIGIBLE") eligible.push(c)', "eligible.push(c)", "I06 rank only"],
  ]) {
    const path = join(root, "scripts", file);
    const source = readFileSync(path, "utf8");
    assert.equal(source.split(before).length, 2);
    run(name, true);
    writeFileSync(path, source.replace(before, after));
    run(name, false);
    writeFileSync(path, source);
    console.log(gate, name, "baseline passed, disabled gate failed the assertion");
  }
} finally { rmSync(root, { recursive: true, force: true }); }
