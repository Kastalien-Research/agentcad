// Disposable real Git branches and installed hooks. No client, reviewer,
// GitHub write, accepted assignment or substitute service is created.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { destination } from "../../plugins/unicomplex-impact/accepted.mjs";
import { outgoing } from "../../plugins/unicomplex-impact/outgoing.mjs";
import { installGitChecks } from "../enforcement/install-git.mjs";
import { cleanBranch, deliveryTarget, fastForward, githubRepository, readRemote } from "../enforcement/publication.mjs";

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
  assert.throws(() => deliveryTarget(cwd, "github"), /feature branch/);
  assert.equal(deliveryTarget(cwd, "local"), undefined);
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
  assert.throws(() => deliveryTarget(cwd, "local"), /feature branch/);
  git("switch", "--detach", "-q", base);
  assert.throws(() => cleanBranch(cwd));
  git("switch", "-qc", "team/repair");
  const head = commit("after");
  const target = cleanBranch(cwd);
  assert.deepEqual(outgoing(cwd, target, "0".repeat(40)), [head]);
  assert.throws(() => outgoing(cwd, target, base), /branch changed/);
  assert.notEqual(target.targetId, initial.targetId);
  assert.deepEqual(readRemote(cwd, target), { base: "main", revision: undefined });
  writeFileSync(join(cwd, "dirty"), "untracked");
  assert.deepEqual(cleanBranch(cwd), target);
  writeFileSync(join(cwd, "value.txt"), "tracked edit");
  assert.throws(() => cleanBranch(cwd), /pending changes/);
  writeFileSync(join(cwd, "value.txt"), "after");
  git("remote", "set-url", "--push", "origin", join(root, "other.git"));
  assert.throws(() => destination(cwd), /one matching/);
  git("remote", "set-url", "--push", "origin", remote);
  git("-c", "user.name=Trial", "-c", "user.email=trial@example.invalid", "tag", "-a", "do-not-publish", "-m", "tag", head);
  push(head);
  assert.deepEqual(readRemote(cwd, target), { base: "main", revision: head });
  assert.deepEqual(outgoing(cwd, target, head), []);
  assert.equal(git("ls-remote", "--tags", "origin"), "");
  assert.equal(git("--git-dir=" + remote, "rev-parse", "main"), base);
  const parent = commit("local-only");
  const denied = commit("without-approval");
  git("update-ref", "refs/remotes/origin/team/repair", parent);
  git("tag", "local-only", parent);
  assert.deepEqual(outgoing(cwd, cleanBranch(cwd), head), [denied, parent]);
  assert.throws(() => installGitChecks(cwd, { verifyOnly: true }));
  installGitChecks(cwd);
  installGitChecks(cwd, { verifyOnly: true });
  assert.throws(() => deliveryTarget(cwd, "github"), /github.com origin/);
  assert.equal(deliveryTarget(cwd, "local").targetId, target.targetId);
  assert.throws(() => push(denied), e => e.stderr.includes("Unicomplex Git hook held publication"));
  assert.equal(readRemote(cwd, cleanBranch(cwd)).revision, head);
  assert.deepEqual(outgoing(cwd, cleanBranch(cwd)), [denied, parent]);
  assert.equal(readFileSync(join(cwd, "dirty"), "utf8"), "untracked");
  for (const url of ["git@github.com:example/target.git", "https://github.com/example/target"]) {
    assert.equal(githubRepository(url), "example/target");
  }
  for (const url of [remote, "https://github.com.example.org/owner/repo", "https://github.com/owner/repo?ref=main"]) {
    assert.throws(() => githubRepository(url));
  }
});

test("applying a child preserves ignored and untracked paths and leaves unrelated work alone", t => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "uc-apply-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("/usr/bin/git", args, {
    cwd, encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/usr/bin:/bin", HOME: cwd, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
  const commit = message => {
    git("-c", "user.name=Trial", "-c", "user.email=trial@example.invalid", "commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "trial", "--template=");
  git("remote", "add", "origin", join(cwd, "separate.git"));
  writeFileSync(join(cwd, ".gitignore"), ".env\n.cache/\n");
  git("add", ".gitignore");
  const base = commit("base");
  git("switch", "-qc", "candidate");
  for (const file of [".env", ".cache", "notes.txt"]) writeFileSync(join(cwd, file), "accepted\n");
  git("add", "-f", "--", ".env", ".cache", "notes.txt");
  const head = commit("candidate");
  git("switch", "-q", "trial");
  const unrelated = join(cwd, "draft.md");
  writeFileSync(unrelated, "keep me\n");
  for (const [target, pattern] of [[".env", /\.env/], [".cache", /\.cache/], ["notes.txt", /notes\.txt/]]) {
    const path = join(cwd, target);
    const file = target === ".cache" ? join(path, "owner.txt") : path;
    if (path !== file) mkdirSync(path);
    writeFileSync(file, "private content\n");
    assert.equal(cleanBranch(cwd).head, base);
    assert.throws(() => fastForward(cwd, head), pattern);
    assert.equal(readFileSync(file, "utf8"), "private content\n");
    assert.equal(readFileSync(unrelated, "utf8"), "keep me\n");
    assert.equal(git("rev-parse", "HEAD"), base);
    rmSync(path, { recursive: true });
  }
  fastForward(cwd, head);
  assert.equal(cleanBranch(cwd).head, head);
  assert.equal(readFileSync(unrelated, "utf8"), "keep me\n");
  assert.equal(readFileSync(join(cwd, ".env"), "utf8"), "accepted\n");
});

test("unfetched main merge excludes published history and keeps each extra local commit visible", t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-unfetched-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "project"), remote = join(root, "origin.git");
  mkdirSync(cwd);
  const git = (...args) => execFileSync("/usr/bin/git", args, {
    cwd, encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Trial", GIT_AUTHOR_EMAIL: "trial@example.invalid",
      GIT_COMMITTER_NAME: "Trial", GIT_COMMITTER_EMAIL: "trial@example.invalid" },
  }).trim();
  const commit = message => {
    writeFileSync(join(cwd, "text"), message);
    git("add", "text");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main", "--template=");
  commit("one");
  commit("two");
  const base = commit("three");
  git("clone", "--bare", "--no-local", "--template=", "-q", cwd, remote);
  git("remote", "add", "origin", remote);
  git("switch", "-qc", "feature");
  const earlier = commit("local only"), head = commit("tip");
  const remoteGit = (...args) => git("-C", remote, ...args);
  const tree = remoteGit("rev-parse", "main^{tree}");
  const another = remoteGit("commit-tree", tree, "-p", base, "-m", "teammate");
  const merged = remoteGit("commit-tree", tree, "-p", base, "-p", another, "-m", "merge");
  remoteGit("update-ref", "refs/heads/main", merged, base);
  const unrelated = remoteGit("commit-tree", tree, "-p", base, "-m", "unrelated");
  remoteGit("update-ref", "refs/heads/other", unrelated);
  remoteGit("tag", "teammate", another);
  assert.throws(() => git("cat-file", "-e", merged));
  const refs = git("show-ref"), target = cleanBranch(cwd);
  const fetchHead = join(cwd, ".git", "FETCH_HEAD");
  assert.ok(!existsSync(fetchHead));
  assert.deepEqual(outgoing(cwd, target), [head, earlier]);
  assert.equal(git("cat-file", "-t", merged), "commit");
  assert.throws(() => git("cat-file", "-e", unrelated));
  assert.equal(git("show-ref"), refs);
  assert.ok(!existsSync(fetchHead));
  assert.deepEqual(cleanBranch(cwd), target);
  assert.equal(remoteGit("rev-parse", "main"), merged);
});
