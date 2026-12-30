// Install only at explicit project setup. Never replace someone else's
// hooks, redirect a configured shared hooks path or modify a global profile.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
export function installGitChecks(cwd) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  let common;
  try { common = git("rev-parse", "--path-format=absolute", "--git-common-dir"); }
  catch { return; } // Non-Git project.
  const dir = join(realpathSync(common), "hooks");
  if (git("rev-parse", "--path-format=absolute", "--git-path", "hooks") !== dir) {
    throw new Error("This project uses a shared Git hooks path. Keep that path and chain the Unicomplex Git checks explicitly.");
  }
  const entry = realpathSync(join(import.meta.dirname, "../../plugins/unicomplex-impact/completion.mjs"));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (realpathSync(dir) !== dir) throw new Error("Unexpected linked hooks directory.");
  const writes = [];
  for (const event of ["pre-commit", "pre-push"]) {
    const file = join(dir, event);
    const body = "#!/bin/sh\n# Unicomplex reviewed publication\nexec " + quote(process.execPath) + " " +
      quote(entry) + " " + event + ' "$@"\n';
    if (existsSync(file)) {
      if (!lstatSync(file).isFile() || readFileSync(file, "utf8") !== body || !(lstatSync(file).mode & 0o100)) {
        throw new Error("Existing Git hook preserved. Chain the reviewed publication check in " + file);
      }
    } else writes.push({ file, body });
  }
  for (const { file, body } of writes) writeFileSync(file, body, { flag: "wx", mode: 0o700 });
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) installGitChecks(process.argv[2]);
