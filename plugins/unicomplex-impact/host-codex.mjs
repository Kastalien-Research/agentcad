// Setup calls this before dependencies are installed. Resolve relative paths
// here, before the supervisor switches to the enrolled project directory.
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, resolve } from "node:path";

const bundledCodex = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";

export function findHostCodex(env = process.env, bundle = bundledCodex) {
  const command = env.CODEX_BIN || "codex";
  const candidates = command.includes("/") ? [resolve(command)]
    : (env.PATH ?? "/usr/bin:/bin").split(delimiter).map(dir => resolve(dir, command));
  if (command === "codex") candidates.push(bundle);
  return candidates.find(file => {
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch { return false; }
  });
}

// A long-running watcher can outlive the host installation. Recheck each
// candidate at queue time, never resolving an empty PATH element in a project.
export function notificationCodex(saved, env = process.env, bundle = bundledCodex) {
  const PATH = (env.PATH ?? "/usr/bin:/bin").split(delimiter).filter(isAbsolute).join(delimiter);
  for (const candidate of [env.CODEX_BIN, saved, "codex"]) {
    if (!candidate || (candidate.includes("/") && !isAbsolute(candidate))) continue;
    const bin = findHostCodex({ CODEX_BIN: candidate, PATH: PATH || "/usr/bin:/bin" }, bundle);
    if (bin) return bin;
  }
}
