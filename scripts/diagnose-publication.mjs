// Local Git diagnostic only. No network, project checkout or review service.
// This exercises the history walk. It does not test a managed deployment.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergedReviews, onMainHistory } from "./enforcement/snapshot.mjs";

const dir = mkdtempSync(join(tmpdir(), "uc-publication-"));
function git(...args) {
  return execFileSync("/usr/bin/git", args, {
    cwd: dir, timeout: 5000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Diagnostic", GIT_AUTHOR_EMAIL: "local@example.invalid",
      GIT_COMMITTER_NAME: "Diagnostic", GIT_COMMITTER_EMAIL: "local@example.invalid" },
  }).trim();
}
function commit(file) {
  writeFileSync(join(dir, file), file);
  git("add", file);
  git("commit", "-qm", file);
  return git("rev-parse", "HEAD");
}
const review = name => "refs/unicomplex/reviews/" + name;
try {
  git("init", "-q", "--template=", "-b", "main");
  const base = commit("start");
  git("switch", "-qc", "work");
  const merged = commit("work");
  git("switch", "-q", "main");
  const missing = commit("no-review-ref");
  git("merge", "--no-ff", "-qm", "Trial merge", "work");
  const main = git("rev-parse", "HEAD");
  git("switch", "-qc", "unmerged");
  const unpublished = commit("other");
  git("tag", "-a", "-m", "trial", "tagged", base);
  const tag = git("rev-parse", "tagged");
  for (const name of [base, merged, unpublished, tag]) git("update-ref", review(name), name);
  git("update-ref", review("a".repeat(40)), missing);
  assert.equal(onMainHistory(dir, unpublished, main), false);
  assert.equal(onMainHistory(dir, missing, main), true);
  assert.deepEqual(mergedReviews(dir, main).sort(), [base, merged].sort());
  assert.throws(() => mergedReviews(dir, "b".repeat(40)));
  console.log("Git retained the merged commits. Unmerged, missing, misnamed and tag references stayed out.");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
