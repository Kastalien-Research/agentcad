#!/usr/bin/env node
// Run a locally selected, trusted check on four Git snapshots. No network,
// Hub client, patch-supplied command, worktree registration or source writes.
// The check runs as the local user. Disposable directories are NOT a sandbox.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const limits = { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 };
const gitEnv = {
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0",
};

function git(cwd, args, env = gitEnv, allowConflict = false) {
  const result = spawnSync("git", args, { ...limits, cwd, env });
  if (result.error || (result.status !== 0 && !(allowConflict && result.status === 1))) {
    throw new Error("git " + args[0] + " failed");
  }
  return { text: result.stdout.trimEnd(), conflict: result.status === 1 };
}

function pin(cwd, ref) {
  if (!ref || /[\0\r\n]/.test(ref)) throw new Error("Invalid revision");
  return git(cwd, ["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"]).text;
}

function runCheck(driver, origin, cwd, timeout, home) {
  // Exit codes cannot distinguish a broken import from a failed assertion.
  // Only an explicit verdict from a normally completed check counts.
  const r = spawnSync(process.execPath, [driver, origin], {
    ...limits, cwd, timeout, maxBuffer: 64 * 1024,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, TMPDIR: home, TEMP: home, TMP: home },
  });
  if (r.error?.code === "ETIMEDOUT") return "timeout";
  if (r.error || r.status !== 0) return "error";
  const result = r.stdout.trim();
  return result === "pass" || result === "fail" ? result : "invalid";
}

function classify(runs) {
  for (const pair of Object.values(runs)) {
    if (pair.some(v => v !== "pass" && v !== "fail")) return "check-error";
    if (pair[0] !== pair[1]) return "inconsistent";
  }
  if (runs.base[0] === "fail") return "baseline-failed";
  if (runs.left[0] === "fail" || runs.right[0] === "fail") return "individual-failed";
  return runs.combined[0] === "fail" ? "combination-failed" : "no-failure-observed";
}

export function checkCombination({ cwd = process.cwd(), left, right, check, timeout = 30_000 }) {
  const report = { version: 1, outcome: "inconclusive", runs: {} };
  let scratch;
  try {
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 300_000) throw new Error("Invalid timeout");
    const root = git(cwd, ["rev-parse", "--show-toplevel"]).text;
    const temp = realpathSync(tmpdir());
    if (temp === root || temp.startsWith(root + sep)) throw new Error("Choose a temporary directory outside the checkout");
    const first = pin(cwd, left);
    const second = pin(cwd, right);
    const bases = git(cwd, ["merge-base", "--all", first, second]).text.split("\n");
    if (bases.length !== 1 || !bases[0]) throw new Error("Expected a unique merge base");
    const base = bases[0];
    if (base === first || base === second) throw new Error("Expected two divergent commits");
    const source = readFileSync(check);
    report.commits = { base, left: first, right: second };
    report.checkSha256 = digest(source);
    const objects = git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]).text;
    const format = git(cwd, ["rev-parse", "--show-object-format"]).text;
    scratch = mkdtempSync(join(temp, "unicomplex-check-"));
    const repo = join(scratch, "merge");
    git(scratch, ["init", "--quiet", "--template=", "--object-format=" + format, repo]);
    // Read the existing objects. All new trees and indexes go to scratch.
    const env = { ...gitEnv, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects) };
    const merge = git(repo, ["merge-tree", "--write-tree", "--name-only", "-z", "--no-messages", first, second], env, true);
    const [combined, ...paths] = merge.text.split("\0");
    if (merge.conflict) {
      report.outcome = "merge-conflict";
      report.conflicts = paths.filter(Boolean);
    } else {
      const trees = {};
      for (const [key, id] of Object.entries(report.commits)) {
        trees[key] = git(repo, ["rev-parse", id + "^{tree}"], env).text;
      }
      trees.combined = combined;
      report.trees = trees;
      for (const tree of Object.values(trees)) {
        if (git(repo, ["ls-tree", "--name-only", tree, "--", ".gitmodules"], env).text) {
          throw new Error("Submodule checkouts are unsupported");
        }
      }
      const order = Object.keys(trees);
      for (const key of order) report.runs[key] = [];
      // Reverse order on the second pass to expose order-dependent checks.
      for (const pass of [order, [...order].reverse()]) {
        for (const key of pass) {
          const home = mkdtempSync(join(scratch, "run-"));
          try {
            const snapshot = join(home, "snapshot");
            mkdirSync(snapshot);
            const driver = join(home, "check.mjs");
            writeFileSync(driver, source, { mode: 0o600 });
            git(repo, ["read-tree", trees[key]], env);
            git(repo, ["checkout-index", "--all", "--prefix=" + snapshot + "/"], env);
            report.runs[key].push(runCheck(driver, resolve(check), snapshot, timeout, home));
          } finally {
            rmSync(home, { recursive: true, force: true });
          }
        }
      }
      report.outcome = classify(report.runs);
    }
    // Re-read both named tips and the independent check before presenting
    // evidence. Loss of a branch or change of the oracle invalidates it.
    try {
      if (pin(cwd, left) !== first || pin(cwd, right) !== second || digest(readFileSync(check)) !== report.checkSha256) {
        report.outcome = "stale";
      }
    } catch {
      report.outcome = "stale";
    }
  } catch (error) {
    report.outcome = "inconclusive";
    report.reason = error.code ?? error.message;
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
  return report;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [left, right, flag, check, ...extra] = process.argv.slice(2);
  if (flag !== "--check" || !check || extra.length) {
    console.error("Usage: node scripts/check-combination.mjs LEFT RIGHT --check trusted-check.mjs");
    process.exitCode = 2;
  } else {
    const result = checkCombination({ left, right, check });
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.outcome === "no-failure-observed" ? 0
      : ["combination-failed", "individual-failed", "baseline-failed", "merge-conflict"].includes(result.outcome) ? 1 : 2;
  }
}
