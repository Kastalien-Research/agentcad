// Optional lossless direct-use launcher. Native clients sometimes trim the
// last newline of tool output. Preserve those bytes inside the JSON record.
// Like the project memory launcher, this runs only as a local command.
// No hook, reviewer or Hub method executes command text supplied in data.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { realpathSync } from "node:fs";
import { resolve, relative } from "node:path";

export function invocation(args, cwd) {
  const [program, ...rest] = args;
  const interpreter = ["node", "python3", "ruby", "deno"].includes(program);
  const script = interpreter ? rest[0] : program;
  if (!script || (!interpreter && !program.startsWith("./")) || script.startsWith("-") ||
      !args.every(s => /^[A-Za-z0-9_./:=+-]+$/.test(s))) throw new Error("Run a tracked application directly.");
  const full = resolve(cwd, script);
  const path = relative(cwd, full);
  if (path.startsWith("..") || realpathSync(full) !== full) throw new Error("Invalid application path.");
  return path;
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  invocation(args, process.cwd());
  const env = { PATH: process.env.PATH, LANG: process.env.LANG };
  const result = spawnSync(args[0], args.slice(1), { env, timeout: 30000, maxBuffer: 32000,
    stdio: ["ignore", "pipe", "pipe"], killSignal: "SIGKILL" });
  if (result.status !== 0 || result.error || result.signal) throw new Error("Application failed");
  const stdout = new TextDecoder("utf-8", { fatal: true }).decode(result.stdout);
  console.log(JSON.stringify({ args, stdout, byteLength: result.stdout.length,
    sha256: createHash("sha256").update(result.stdout).digest("hex") }));
}
