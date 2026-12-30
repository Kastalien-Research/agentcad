// Create a deterministic, host-owned, synthetic Git history with no remotes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export function fixture(cwd, files, allowed) {
  const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null",
    "-c", "commit.gpgSign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@unicomplex.invalid", ...args],
    { cwd, encoding: "utf8", env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" } }).trim();
  git("init", "-q", "-b", "fixture");
  for (const [path, contents] of Object.entries(files)) {
    assert.ok(allowed(path), "Invalid fixture path");
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), contents, { flag: "wx" });
  }
  git("add", "--", ...Object.keys(files));
  git("commit", "-qm", "Fixture");
  return git("rev-parse", "HEAD");
}
