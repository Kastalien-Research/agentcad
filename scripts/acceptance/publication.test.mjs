// Disposable real Git branches and installed hooks. No client, reviewer,
// GitHub write, accepted assignment or substitute service is created.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { destination } from "../../plugins/unicomplex-impact/accepted.mjs";
import { installGitChecks } from "../enforcement/install-git.mjs";
import { cleanBranch, githubRepository, readRemote } from "../enforcement/publication.mjs";

test("publication binds the real remote and refuses unapproved pushes, dirty trees and default branches", t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-remote-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "checkout"), remote = join(root, "remote.git");
  mkdirSync(cwd);
  const env = { PATH: "/usr/bin:/bin", HOME: root, UNICOMPLEX_STATE_DIR: join(root, "state"),
    UNICOMPLEX_SUPERVISOR: "diagnostic", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args) => execFileSync("/usr/bin/git", args, {
    cwd, env, encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  git("init", "--bare", "--template=", "-q", "-b", "main", remote);
  git("init", "--template=", "-q", "-b", "main");
  git("remote", "add", "origin", remote);
  const commit = text => {
    writeFileSync(join(cwd, "value.txt"), text);
    git("add", "value.txt");
    git("-c", "user.name=Trial", "-c", "user.email=trial@example.invalid", "commit", "-qm", text);
    return git("rev-parse", "HEAD");
  };
  const push = head => git("-c", "remote.origin.mirror=false", "push", "--no-follow-tags", "--recurse-submodules=no",
    "origin", head + ":" + git("symbolic-ref", "HEAD"));
  const base = commit("before");
  push(base);
  const initial = cleanBranch(cwd);
  assert.throws(() => readRemote(cwd, initial), /feature branch/);
  git("switch", "--detach", "-q", base);
  assert.throws(() => cleanBranch(cwd));
  git("switch", "-qc", "team/repair");
  const head = commit("after");
  const target = cleanBranch(cwd);
  assert.notEqual(target.targetId, initial.targetId);
  assert.deepEqual(readRemote(cwd, target), { base: "main", revision: undefined });
  writeFileSync(join(cwd, "dirty"), "untracked");
  assert.throws(() => cleanBranch(cwd), /pending changes/);
  rmSync(join(cwd, "dirty"));
  git("remote", "set-url", "--push", "origin", join(root, "other.git"));
  assert.throws(() => destination(cwd), /one matching/);
  git("remote", "set-url", "--push", "origin", remote);
  git("-c", "user.name=Trial", "-c", "user.email=trial@example.invalid", "tag", "-a", "do-not-publish", "-m", "tag", head);
  push(head);
  assert.deepEqual(readRemote(cwd, target), { base: "main", revision: head });
  assert.equal(git("ls-remote", "--tags", "origin"), "");
  assert.equal(git("--git-dir=" + remote, "rev-parse", "main"), base);
  const denied = commit("without-approval");
  assert.throws(() => installGitChecks(cwd, { verifyOnly: true }));
  installGitChecks(cwd);
  installGitChecks(cwd, { verifyOnly: true });
  assert.throws(() => push(denied), e => e.stderr.includes("Unicomplex Git hook held publication"));
  assert.equal(readRemote(cwd, cleanBranch(cwd)).revision, head);
  for (const url of ["git@github.com:example/target.git", "https://github.com/example/target"]) {
    assert.equal(githubRepository(url), "example/target");
  }
  for (const url of [remote, "https://github.com.example.org/owner/repo", "https://github.com/owner/repo?ref=main"]) {
    assert.throws(() => githubRepository(url));
  }
});
