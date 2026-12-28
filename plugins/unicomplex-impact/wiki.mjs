// Host entry point. An unenrolled project or a project without a wiki stays
// silent. A broken configured wiki must hold a proposed edit.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { projectLocation } from "./project.mjs";

const require = createRequire(import.meta.url);
const config = ".claude/decision-wiki.json";

export function openWiki(cwd) {
  const project = projectLocation(cwd);
  if (!project.file || !existsSync(project.file)) return;
  // A tracked wiki follows its branch. An ignored, project-local wiki lives
  // in the main checkout. Always resolve code paths in the agent's worktree.
  const source = existsSync(join(project.worktree, config)) ? project.worktree : project.root;
  if (!existsSync(join(source, config))) return;
  const { open } = require("./dist/wiki-engine.cjs");
  return open(project, source);
}

export function hook(event, input) {
  try {
    const cwd = realpathSync(input.cwd || process.cwd());
    const wiki = openWiki(cwd);
    if (!wiki) return;
    const profile = process.env.UNICOMPLEX_COORDINATION;
    if (!profile) return wiki.hook(event, { ...input, cwd });
    const { worktree, id } = projectLocation(cwd);
    // Rotating the grant at the same profile path must never transfer a receipt.
    const context = createHash("sha256").update(JSON.stringify(
      [id, worktree, profile, input.session_id, input.agent_id ?? ""],
    )).update(readFileSync(profile)).digest("hex");
    const pending = modules => {
      try {
        const raw = execFileSync(process.execPath, [join(import.meta.dirname, "memory-client.mjs")], {
          input: JSON.stringify({ cwd: worktree, params: {
            session: input.session_id, child: input.agent_id || undefined, modules,
          } }),
          encoding: "utf8", timeout: 3500, stdio: ["pipe", "pipe", "ignore"],
        });
        const items = JSON.parse(raw);
        if (!Array.isArray(items) || !items.every(r => Number.isSafeInteger(r.position)
            && r.position > 0 && Array.isArray(r.modules))) throw new Error();
        return items;
      } catch {
        throw new Error("The scoped message check is unavailable. Retry the held change.");
      }
    };
    return wiki.hook(event, { ...input, cwd }, { context, pending });
  } catch (error) {
    if (event !== "pre-tool-use") throw error;
    return { hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: "Unicomplex could not deliver the project decisions. " + error.message,
    } };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, event] = process.argv.slice(2);
  if (command === "serve") {
    const { serve } = require("./dist/wiki-server.cjs");
    await serve(() => openWiki(process.cwd()));
  } else if (command === "hook") {
    const input = JSON.parse(readFileSync(0, "utf8"));
    const output = hook(event, input);
    if (output) console.log(JSON.stringify(output));
  } else {
    throw new Error("Expected serve or hook <event>.");
  }
}
