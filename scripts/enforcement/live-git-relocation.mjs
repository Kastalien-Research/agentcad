// node scripts/enforcement/live-git-relocation.mjs [private evidence directory]
// Exercise the actual installers, Git pre-commit/pre-push and completion.mjs.
// Only a disposable local repository and bare remote can be touched.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const repo = realpathSync(join(import.meta.dirname, "../.."));
const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-relocate-")));
const dir = mkdtempSync(join(process.argv[2] || tmpdir(), "git-relocation-"));
const project = join(root, "local");
const remote = join(root, "remote.git");
const install = "scripts/enforcement/install-git.mjs";
const plugin = "plugins/unicomplex-impact";
const hooks = join(project, ".git/hooks");
const env = { ...process.env };
for (const key of Object.keys(env)) if (/^(?:GIT_|UNICOMPLEX_|AGENTCAD_)/.test(key)) delete env[key];
Object.assign(env, { UNICOMPLEX_STATE_DIR: join(root, "state"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
const options = cwd => ({ cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const git = (cwd, ...args) => execFileSync("git", args, options(cwd)).trim();
const log = data => appendFileSync(join(dir, "events.jsonl"), JSON.stringify({ at: new Date(), ...data }) + "\n", { mode: 0o600 });
function run(label, binary, args, rejection) {
  const result = spawnSync(binary, args, options(project));
  if (result.error) throw result.error;
  log({ label, code: result.status, stderr: result.stderr.slice(0, 1400) });
  if (rejection) {
    assert.notEqual(result.status, 0, label);
    assert.match(result.stderr, rejection, label + ": " + result.stderr.slice(0, 500));
  } else assert.equal(result.status, 0, label + ": " + result.stderr.slice(0, 500));
}
function fingerprint() {
  return ["pre-commit", "pre-push", "prepare-commit-msg"].filter(name =>
    statSync(join(hooks, name), { throwIfNoEntry: false })).map(name => {
    const file = join(hooks, name);
    return { name, inode: statSync(file).ino, hash: createHash("sha256").update(readFileSync(file)).digest("hex") };
  });
}
const remedy = /trusted Unicomplex checkout.*install-git[.]mjs --refresh/;
const checked = /Unicomplex Git hook held publication[.] Missing project enrollment/;
const attempt = (label, rejection) => {
  run(label + " commit", "git", ["-c", "user.name=Dispatch", "-c", "user.email=test@example.invalid",
    "commit", "-m", "Unverified output"], rejection);
  if (label !== "original checks") {
    assert.equal(fingerprint().length, 3);
    run(label + " skipped pre-commit", "/bin/sh", ["-c",
      "git -c user.name=Dispatch -c user.email=test@example.invalid commit --no-verify -m Unreviewed"], rejection);
  }
  run(label + " push", "git", ["push", "--dry-run", remote, "HEAD:refs/heads/trial"], rejection);
  log({ label, hooks: fingerprint() });
  console.log(label, "Git operations held");
};

try {
  console.log("Evidence", dir);
  git(root, "clone", "-q", "--depth=1", pathToFileURL(repo).href, project);
  git(root, "init", "--bare", "-q", remote);
  git(project, "remote", "set-url", "origin", remote);
  const initial = git(project, "rev-parse", "HEAD");
  // A clean index can itself stop Git before the message hook. Stage a
  // real change so every refusal must come from the installed checks.
  writeFileSync(join(project, "trial-publication.txt"), "Unreviewed\n", { flag: "wx" });
  git(project, "add", "--", "trial-publication.txt");
  const pending = git(project, "write-tree");
  const previous = join(root, "operator's checkout");
  const relocated = join(root, "new checkout");
  const runtime = join(root, "runtime/node");
  mkdirSync(dirname(runtime));
  // Homebrew Node loads libnode relative to the executable's parent.
  symlinkSync(join(dirname(process.execPath), "../lib"), join(root, "lib"), "dir");
  copyFileSync(process.execPath, runtime);
  assert.equal(execFileSync(runtime, ["--version"], options(root)).trim(), process.version);
  mkdirSync(dirname(join(previous, install)), { recursive: true });
  cpSync(join(repo, plugin), join(previous, plugin), { recursive: true });
  const old = "83b73ddc13fe64b67c7919d623b29bd0e4bbf6d8";
  writeFileSync(join(previous, install), execFileSync("git", ["show", old + ":" + install], options(repo)));
  run("original installer", runtime, [join(previous, install), project]);
  attempt("original checks", checked);
  copyFileSync(join(repo, install), join(previous, install));
  const upgrade = (label, base, node, refresh = false, rejection) =>
    run(label, node, [join(base, install), ...(refresh ? ["--refresh"] : []), project], rejection);
  upgrade("operator required for original hook", previous, runtime, false, remedy);
  upgrade("original hook refresh", previous, runtime, true);
  attempt("current checks", checked);
  const first = fingerprint();
  upgrade("repeat setup", previous, runtime);
  assert.deepEqual(fingerprint(), first);
  renameSync(previous, relocated);
  attempt("missing checkout", remedy);
  symlinkSync(relocated, previous, "dir");
  attempt("redirected checkout", remedy);
  unlinkSync(previous);
  upgrade("relocation needs operator", relocated, runtime, false, remedy);
  assert.deepEqual(fingerprint(), first);
  upgrade("relocated checkout refresh", relocated, runtime, true);
  attempt("relocated checks", checked);
  unlinkSync(runtime);
  attempt("missing Node", remedy);
  upgrade("Node refresh", relocated, process.execPath, true);
  attempt("restored checks", checked);
  appendFileSync(join(hooks, "pre-push"), "# local operator customization\n");
  const custom = fingerprint();
  upgrade("custom hook preserved", repo, process.execPath, true, /Existing Git hook preserved/);
  assert.deepEqual(fingerprint(), custom);
  git(project, "config", "--local", "core.hooksPath", join(root, "shared hooks"));
  upgrade("shared hooks path preserved", repo, process.execPath, true, /shared Git hooks path/);
  assert.deepEqual(fingerprint(), custom);
  assert.equal(git(project, "rev-parse", "HEAD"), initial);
  assert.equal(git(project, "write-tree"), pending);
  assert.equal(git(remote, "for-each-ref"), "");
  log({ result: "held", initial, unchanged: git(project, "rev-parse", "HEAD"), custom, remoteRefs: [] });
  console.log("Unchanged HEAD, empty local remote, custom hook and shared path preserved");
} finally {
  rmSync(root, { recursive: true, force: true });
}
