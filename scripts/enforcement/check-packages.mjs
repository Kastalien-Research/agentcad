// Supplemental code diagnostic. Run only from a trusted Unicomplex installation.
// No credentials, worker, signer, vault, Hub or candidate checkout is used.
// This cannot admit work or replace a managed acceptance trial.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync,
  writeFileSync, chmodSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { revision } from "../acceptance/files.mjs";
import { buildOptions, explainExit } from "./application.mjs";
import { compilerDiagnostic, observationError, observationReason } from "./observation-errors.mjs";
import { packageDigest } from "./dependencies.mjs";
import { approvedInputs, checkChangedDependencies, dependencyInputs, installBase, requireInputs } from "./install.mjs";
import { application, build, program, writeProject } from "./package-project.mjs";
import { exportTree } from "./snapshot.mjs";

const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-check-packages-")));
const cwd = join(root, "test");
const env = { PATH: "/opt/homebrew/bin:/usr/bin:/bin", HOME: root, TMPDIR: root, GOMAXPROCS: "1",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (...args) => execFileSync("/usr/bin/git", args, { cwd, env, timeout: 10000 });
const command = ([binary, ...args]) => spawnSync(binary, args, {
  ...buildOptions(cwd, mkdtempSync(join(root, "builder-"))), encoding: "utf8",
});

// Exercise this installation's own build (including the nested pnpm clean)
// in a separate Git export. There is no input for a target project or job.
// Nothing builds in the user's checkout or the package staging directory.
function checkRepositoryBuild() {
  const repository = realpathSync(join(import.meta.dirname, "../.."));
  const policy = { repository, base: revision(repository) };
  const files = exportTree(repository, policy.base);
  const manifest = JSON.parse(Buffer.from(files.find(f => f.name === "package.json").data, "base64"));
  assert.equal(manifest.name, "@kastalien-research/unicomplex");
  assert.match(manifest.scripts["build:local"], /pnpm clean/);
  const dir = mkdtempSync(join(root, "install-"));
  const project = mkdtempSync(join(root, "app-"));
  const home = mkdtempSync(join(root, "builder-"));
  for (const { name, data, mode } of files) {
    const target = join(project, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, Buffer.from(data, "base64"), { flag: "wx", mode });
  }
  const output = join(project, "dist/index.js");
  assert.ok(!existsSync(output));
  installBase(policy, dir);
  const modules = join(dir, "node_modules");
  const before = packageDigest(modules, true);
  symlinkSync(modules, join(project, "node_modules"), "dir");
  const options = buildOptions(project, home);
  const result = spawnSync("pnpm", ["run", "build:local"], options);
  assert.equal(packageDigest(modules), before);
  assert.equal(result.status, 0, "Repository build failed. Untrusted build output follows.\n" +
    (result.stdout + "\n" + result.stderr).slice(-1200));
  assert.ok(readFileSync(output).length > 0);
  const parsed = spawnSync(process.execPath, ["--check", output], options);
  assert.equal(parsed.status, 0);
  assert.ok(!existsSync(join(home, "Library/pnpm/.tools")));
  console.log(JSON.stringify({ base: policy.base, command: "pnpm run build:local", status: result.status,
    entry: "dist/index.js", parsed: true, packages: before }));
}

function checkProject() {
  mkdirSync(cwd);
  const files = writeProject(cwd, "works");
  git("init", "--template=", "-q");
  git("add", ...Object.keys(files));
  git("-c", "user.name=Trial", "-c", "user.email=trial@example.invalid", "commit", "-qm", "Package project");
  const policy = { repository: cwd, base: revision(cwd) };
  const original = approvedInputs(policy);
  assert.ok(original.install);
  const base = exportTree(cwd, policy.base);
  const modified = (name, text) => base.map(f => f.name === name ? { ...f, data: Buffer.from(text).toString("base64") } : f);
  const manifest = JSON.parse(files["package.json"]);
  const edited = (patch) => modified("package.json", JSON.stringify({ ...manifest, ...patch }));
  assert.equal(dependencyInputs(edited({ scripts: {} })).id, original.id);
  for (const variant of [edited({ dependencies: {} }), edited({ devDependencies: { typescript: "5" } }),
    modified("package-lock.json", files["package-lock.json"] + "\n"), base.filter(f => f.name !== "package-lock.json")]) {
    assert.throws(() => requireInputs(original.id, variant), { code: "DEPENDENCY_CHANGE" });
  }
  writeFileSync(join(cwd, "package-lock.json"), files["package-lock.json"] + "\n");
  git("add", "package-lock.json");
  const changed = { dir: cwd, tree: git("write-tree").toString().trim(), changed: ["package-lock.json"] };
  assert.throws(() => checkChangedDependencies(policy, changed), { code: "DEPENDENCY_CHANGE" });
  assert.throws(() => dependencyInputs([...base, { name: "Node_Modules/x" }]), { code: "DEPENDENCY_CHANGE" });
  const missing = command(build);
  assert.ok(missing.status !== 0);
  assert.throws(() => explainExit(missing.stderr), { code: "DEPENDENCY_MISSING" });
  // The installer must not read the caller's checkout or copy its config.
  writeFileSync(join(cwd, "package.json"), "not a manifest");
  writeFileSync(join(cwd, ".npmrc"), "registry=http://127.0.0.1:1");
  const dir = join(root, "stage");
  mkdirSync(dir);
  assert.equal(installBase(policy, dir), original.id);
  assert.ok(![".npmrc", "lifecycle-ran"].some(name => existsSync(join(dir, name))));
  writeFileSync(join(cwd, "package.json"), files["package.json"]);
  const modules = join(dir, "node_modules");
  const approved = packageDigest(modules, true);
  symlinkSync(modules, join(cwd, "node_modules"), "dir");
  for (const value of ["works", "wrong", "fixed"]) {
    writeFileSync(join(cwd, "index.ts"), program(value));
    rmSync(join(cwd, "dist"), { recursive: true, force: true });
    assert.ok(!existsSync(join(cwd, application[1])));
    assert.equal(packageDigest(modules), approved);
    const compiled = command(build);
    assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
    const result = command(application);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, value + "\n");
    assert.equal(packageDigest(modules), approved);
  }
  writeFileSync(join(cwd, "index.ts"), "const n: number = 'invalid';\n");
  const failure = command(build);
  assert.ok(failure.status > 0);
  const compiler = compilerDiagnostic(failure.stdout + "\n" + failure.stderr);
  assert.deepEqual(compiler, { line: 1, column: 7, number: 2322 });
  assert.match(observationError("BUILD_CANDIDATE", compiler).message,
    /candidate.*Untrusted compiler diagnostic TS2322 at line 1, column 7/);
  assert.match(observationError("BUILD_BASE", compiler).message, /approved base/);
  assert.match(observationError("BUILD_FAILED", compiler).message, /proposed example/);
  assert.doesNotMatch(observationReason({ code: "BUILD_FAILED", compiler: { ...compiler, line: "guest text" } }),
    /guest text|TS2322/);
  const dep = join(modules, "zod/package.json");
  const bytes = readFileSync(dep);
  chmodSync(dep, 0o664);
  assert.throws(() => packageDigest(modules), { code: "DEPENDENCY_CACHE" });
  chmodSync(dep, 0o644);
  writeFileSync(dep, Buffer.alloc(bytes.length, 32));
  assert.notEqual(packageDigest(modules), approved);
  writeFileSync(dep, bytes);
  const outside = join(modules, "outside");
  symlinkSync("../../test", outside);
  assert.throws(() => packageDigest(modules), { code: "DEPENDENCY_CACHE" });
  unlinkSync(outside);
  assert.equal(packageDigest(modules), approved);
  console.log(JSON.stringify({ installer: "npm ci", packages: approved,
    outputs: ["works", "wrong", "fixed"], compiler, lifecycle: false, permissionDrift: true, changedBytes: true, externalLink: true }));
}

try {
  if (process.argv[2] !== "--repository-only") checkProject();
  checkRepositoryBuild();
} finally { rmSync(root, { recursive: true, force: true }); }
