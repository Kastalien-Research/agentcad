// A real SandVault boundary trial. Run explicitly after provisioning. This
// does not generate an acceptance or stand in for signed native review.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exercise } from "./application.mjs";
import { requireManagedTrial } from "./managed-trial.mjs";
import { application, build, program, writeProject } from "./package-project.mjs";
import { trialPackages } from "./package-trial.mjs";

const ids = requireManagedTrial();
const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-packages-")));
const cwd = join(root, "source");
const state = join(root, "operator"), repository = join(root, "mirror.git");
const git = (...args) => execFileSync("/usr/bin/git", ["--no-replace-objects", ...args],
  { cwd, timeout: 10000, encoding: "utf8", env: { PATH: "/usr/bin:/bin",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
let trial;
try {
  mkdirSync(state, { mode: 0o700 });
  mkdirSync(cwd);
  const files = writeProject(cwd, "positive");
  git("init", "--template=", "-q");
  git("add", ...Object.keys(files));
  git("-c", "user.name=Trial", "-c", "user.email=trial@example.invalid", "commit", "-qm", "Source");
  git("clone", "--bare", "--quiet", "--no-local", "--template=", cwd, repository);
  const base = git("rev-parse", "HEAD");
  const policy = { clientUid: ids.clientUid, guestUid: ids.guestUid, verifierUid: ids.verifierUid,
    state, repository, base, applications: [application], build };
  writeFileSync(join(state, "policy.json"), JSON.stringify(policy), { flag: "wx", mode: 0o600 });
  trial = { state };
  const run = (configuration = policy) => exercise(configuration, { dir: cwd, tree: git("write-tree"), base,
    changed: git("diff", "--cached", "--name-only", base).split("\n").filter(Boolean) })[0];
  const positive = run();
  const retained = trialPackages(ids, trial);
  assert.equal(positive.stdout, "positive\n");
  assert.equal(positive.uid, ids.guestUid);
  assert.deepEqual(positive.environment, retained.environment);
  const access = retained.access();
  assert.throws(() => run({ ...policy, build: undefined }), { code: "BUILD_MISSING" });
  assert.throws(() => run({ ...policy, build: [...build.slice(0, -1), "missing.json"] }), { code: "BUILD_BASE" });
  for (const [name, text, code] of [
    ["package-lock.json", files["package-lock.json"] + "\n", "DEPENDENCY_CHANGE"],
    ["package.json", JSON.stringify({ ...JSON.parse(files["package.json"]), dependencies: {} }), "DEPENDENCY_CHANGE"],
    ["index.ts", "const n: number = 'invalid';", "BUILD_CANDIDATE"],
  ]) {
    writeFileSync(join(cwd, name), text);
    git("add", name);
    assert.throws(() => run(), error => error.code === code && (code !== "BUILD_CANDIDATE" ||
      /candidate.*Untrusted compiler diagnostic TS2322/.test(error.message)));
    retained.verify();
    writeFileSync(join(cwd, name), files[name]);
    git("add", name);
  }
  writeFileSync(join(cwd, "index.ts"), program("near miss"));
  git("add", "index.ts");
  // Simulate OS cleanup in this one disposable deployment. Reuse the
  // same policy in this process, then compare with a new policy instance.
  retained.remove();
  const negative = run();
  assert.equal(negative.stdout, "near miss\n");
  assert.equal(negative.uid, ids.guestUid);
  assert.deepEqual(negative.environment, retained.environment);
  assert.notEqual(positive.source, negative.source);
  for (const name of ["dist", "node_modules", "lifecycle-ran"]) assert.ok(!existsSync(join(cwd, name)));
  const restarted = run({ ...policy });
  assert.deepEqual(restarted, negative);
  trialPackages(ids, trial).verify();
  console.log(JSON.stringify({ access, environment: retained.environment, outputs: [positive.stdout, negative.stdout] }));
} finally {
  try { if (trial) trialPackages(ids, trial)?.remove(); }
  finally { rmSync(root, { recursive: true, force: true }); }
}
