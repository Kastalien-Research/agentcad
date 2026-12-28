// Trusted launcher for an existing Unicomplex project. Never initialize from a
// hook. The client supplies neither its own principal nor its own project path.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { projectLocation } from "../plugins/unicomplex-impact/project.mjs";
import { openWiki } from "../plugins/unicomplex-impact/wiki.mjs";

const program = join(import.meta.dirname, "../src/memory/cli.py");
export const request = (op, params = {}, requestId = randomUUID()) =>
  ({ schema: "uc.memory/1", op, params, requestId });

export function invoke(cwd, credential, message, init = false) {
  const { file, root, worktree, id, previous } = projectLocation(cwd);
  if (!file || !id || previous || !init && !credential) throw new Error("UNAUTHENTICATED");
  const project = { file: realpathSync(file), root, worktree, id };
  const parsed = typeof message === "string" ? JSON.parse(message) : message;
  if (["capture", "propose", "curate", "topics", "suggest", "assemble", "validateOffer", "recordExposure"].includes(parsed.op)) {
    const wiki = openWiki(cwd);
    project.wiki = !!wiki;
    if (wiki) {
      const targets = parsed.params?.targets ?? [];
      if (!Array.isArray(targets) || targets.length > 64) throw new Error("INVALID");
      project.mapping = {
        modules: wiki.list().map(({module, globs}) => ({module, globs})),
        targets: targets.map(path => ({ path, modules: wiki.modulesForPath(path) })),
      };
    }
  }
  const envelope = JSON.stringify({ project, credential });
  const body = typeof message === "string" ? message : JSON.stringify(message);
  const input = envelope.slice(0, -1) + ',"request":' + body + "}";
  if (Buffer.byteLength(input) > 12 * 1024 * 1024) throw new Error("LIMIT");
  const result = spawnSync("python3", ["-I", "-B", program, ...(init ? ["init"] : [])], {
    input, encoding: "utf8", timeout: 5000, maxBuffer: 12 * 1024 * 1024,
    env: { PATH: process.env.PATH },
  });
  if (!result.stdout) throw new Error("UNAVAILABLE");
  const value = JSON.parse(result.stdout);
  if (result.status !== 0) throw new Error(value.error ?? "UNAVAILABLE");
  return value;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, cwd = "."] = process.argv.slice(2);
  try {
    if (!["init", "call"].includes(mode)) throw new Error("INVALID");
    const value = invoke(cwd, process.env.UC_MEMORY_KEY, readFileSync(0, "utf8"), mode === "init");
    process.stdout.write(JSON.stringify(value) + "\n");
  } catch (error) {
    const code = /^[A-Z_]+$/.test(error.message) ? error.message : "UNAVAILABLE";
    process.stdout.write(JSON.stringify({ error: code }) + "\n");
    process.exitCode = 1;
  }
}
