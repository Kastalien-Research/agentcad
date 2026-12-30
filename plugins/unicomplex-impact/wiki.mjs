// Impact and publication holds apply independently of wiki configuration.
// Unenrolled projects remain silent.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { hookActor, projectLocation, supervisorActivity } from "./project.mjs";
import { actionFor, hold, pendingHold, requiresCompletion } from "./guard.mjs";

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

export async function hostHook(host, event, input) {
  if (!["stop", "pre-tool-use"].includes(event)) return hook(event, input);
  try {
    const cwd = realpathSync(input.cwd || process.cwd());
    const project = projectLocation(cwd);
    const binding = host === "codex" ? process.env.UNICOMPLEX_CODEX_BINDING : process.env.UNICOMPLEX_CLAUDE_BINDING;
    if (!project.file && !binding) return;
    if (!["claude", "codex"].includes(host)) throw new Error("Missing hook host. Reinstall the current Unicomplex plugin.");
    const action = actionFor(event, input);
    const actor = action && hookActor(host, cwd, input.session_id);
    if (actor) {
      const rows = await actor.pending();
      const reason = pendingHold(rows);
      if (reason) {
        // Never let accounting hide the IDs or suppress the block.
        try { actor.recordHold(action, rows); } catch { /* Best effort. */ }
        return hold(event, reason);
      }
    }
    // Preserve exact wiki output and receipt semantics. An impact hold
    // cannot count as a successful decision delivery or an attempted edit.
    const wiki = hook(event, input);
    if (!actor || !requiresCompletion(action, wiki)) return wiki;
    const { completionHold } = await import("./completion.mjs");
    const reason = await completionHold({ host, cwd, input, action, actor });
    return reason ? hold(event, reason) : wiki;
  } catch (error) {
    return hold(event, "Unicomplex could not check this action. " + error.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, event, host] = process.argv.slice(2);
  if (command === "serve") {
    const { serve } = require("./dist/wiki-server.cjs");
    await serve(() => openWiki(process.cwd()));
  } else if (command === "hook") {
    const input = JSON.parse(readFileSync(0, "utf8"));
    const output = await hostHook(host, event, input);
    if (process.env.UNICOMPLEX_SUPERVISOR) {
      try { supervisorActivity(input.cwd || process.cwd(), event, input); }
      catch { /* Accounting must never interfere with decision delivery. */ }
    }
    if (output) console.log(JSON.stringify(output));
  } else {
    throw new Error("Expected serve or hook <event>.");
  }
}
