// Setup calls this before dependencies are installed. Resolve relative paths
// here, before the supervisor switches to the enrolled project directory.
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import { pathToFileURL } from "node:url";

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

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const bin = findHostCodex();
  if (!bin && process.env.CODEX_BIN) {
    console.error("CODEX_BIN does not identify an executable:", process.env.CODEX_BIN);
    process.exitCode = 1;
  } else if (bin) console.log(bin);
}
