// Supplemental code diagnostic. Only known sources created here are run.
// No credentials, worker, signer, vault, Hub or candidate checkout is used.
// This cannot admit work or replace a managed acceptance trial.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync,
  writeFileSync, chmodSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { revision } from "../acceptance/files.mjs";
import { explainExit } from "./application.mjs";
import { packageDigest } from "./dependencies.mjs";
import { approvedInputs, checkChangedDependencies, dependencyInputs, installBase, requireInputs } from "./install.mjs";
import { application, build, program, writeProject } from "./package-project.mjs";
import { exportTree } from "./snapshot.mjs";

const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-check-packages-")));
const cwd = join(root, "test");
const env = { PATH: "/opt/homebrew/bin:/usr/bin:/bin", HOME: root, TMPDIR: root, GOMAXPROCS: "1",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (...args) => execFileSync("/usr/bin/git", args, { cwd, env, timeout: 10000 });
const command = ([binary, ...args]) => spawnSync(binary, args, { cwd, env, encoding: "utf8",
  timeout: 30000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"] });

try {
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
    outputs: ["works", "wrong", "fixed"], lifecycle: false, permissionDrift: true, changedBytes: true, externalLink: true }));
} finally { rmSync(root, { recursive: true, force: true }); }
