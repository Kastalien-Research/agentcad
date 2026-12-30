// Local process and readback diagnostic. No signed approval or guest claim.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compareApplications } from "../enforcement/observer.mjs";

test("running an application twice can change a clock without changing its identity", t => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "uc-clock-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const entry = "display.cjs", args = [process.execPath, entry];
  const env = { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const run = (bin, ...argv) => execFileSync(bin, argv, { cwd, env, encoding: "utf8", timeout: 5000,
    stdio: ["ignore", "pipe", "pipe"] });
  writeFileSync(join(cwd, entry), 'console.log("label".repeat(500) + " time=" + Date.now());\n');
  run("/usr/bin/git", "init", "-q", "--template=");
  run("/usr/bin/git", "add", entry);
  const read = () => ({ entry, args, uid: process.getuid(), source: readFileSync(join(cwd, entry), "utf8"),
    tree: run("/usr/bin/git", "write-tree").trim(), stdout: run(...args) });
  const a = read(), b = read();
  assert.match(a.stdout, / time=\d+\n$/);
  assert.notEqual(a.stdout, b.stdout);
  const result = compareApplications([a], [b]);
  assert.deepEqual(result.previousApplications, [a]);
  assert.deepEqual(result.applications, [b]);
  const [delta] = result.differences;
  assert.equal(delta.entry, entry);
  assert.ok(delta.offset > 2500);
  assert.notEqual(delta.reviewed.text, delta.current.text);
  assert.ok(delta.reviewed.text.length < 200);
  assert.deepEqual(compareApplications([b], [b]).differences, []);
  writeFileSync(join(cwd, entry), 'console.log("");\n');
  assert.throws(() => compareApplications([a], [read()]), /identity/);
  run("/usr/bin/git", "add", entry);
  assert.notEqual(read().tree, a.tree);
  assert.throws(() => compareApplications([a], [read()]), /identity/);
  assert.throws(() => compareApplications([a], []), /set changed/);
  writeFileSync(join(cwd, entry), "process.exitCode = 1;\n");
  assert.throws(read);
});
