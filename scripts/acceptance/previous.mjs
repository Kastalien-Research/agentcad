// A real earlier release for the isolated upgrade trial. Only import
// files from this exact Git commit, never from a caller-supplied path.
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const previousCommit = "99239f68d27d423d3d784598cae8bef01994d0f3";

export async function previousInstallation(root) {
  const cwd = join(import.meta.dirname, "../..");
  const dir = join(root, "previous");
  mkdirSync(dir, { mode: 0o700 });
  const env = { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_NO_LAZY_FETCH: "1" };
  const archive = execFileSync("/usr/bin/git", ["--no-replace-objects", "archive", "--format=tar",
    previousCommit, "--", "scripts", "plugins/unicomplex-impact"], { cwd, env, timeout: 10000,
    stdio: ["ignore", "pipe", "pipe"], maxBuffer: 4 * 1024 * 1024 });
  execFileSync("/usr/bin/tar", ["-xf", "-", "-C", dir], { input: archive, env, timeout: 10000 });
  symlinkSync(join(cwd, "node_modules"), join(dir, "node_modules"), "dir");
  const load = file => import(pathToFileURL(join(dir, "scripts", file)).href);
  const { runner } = await load("acceptance/runner.mjs");
  const { manager } = await load("workers/manager.mjs");
  const { installGitChecks } = await load("enforcement/install-git.mjs");
  return { runner, manager, installGitChecks };
}
