// Host entry point. An unenrolled project or a project without a wiki stays
// silent. A broken configured wiki must hold a proposed edit.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { projectLocation, supervisorActivity } from "./project.mjs";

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
    return openWiki(cwd)?.hook(event, { ...input, cwd });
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
    if (process.env.UNICOMPLEX_SUPERVISOR) {
      try { supervisorActivity(input.cwd || process.cwd(), event, input); }
      catch { /* Accounting must never interfere with decision delivery. */ }
    }
    if (output) console.log(JSON.stringify(output));
  } else {
    throw new Error("Expected serve or hook <event>.");
  }
}
