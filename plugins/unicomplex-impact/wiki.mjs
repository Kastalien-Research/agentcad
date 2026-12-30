// Impact and publication holds apply independently of wiki configuration.
// Unenrolled projects remain silent.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { callbackHost, explicitBinding, hookActor, managedHost, projectLocation, supervisorActivity } from "./project.mjs";
import { offer } from "./notices.mjs";
import { protectedTarget } from "./managed-targets.mjs";
import { actionFor, awaitingSender, hold, pendingHold, privateAccess, protectsHooks, readTool, requiresCompletion } from "./guard.mjs";

const require = createRequire(import.meta.url);
const config = ".claude/decision-wiki.json";
const covered = /^(?:Edit|Write|MultiEdit|NotebookEdit|apply_patch|Bash|Read|Grep|Glob|.*__(?:create_pull_request|merge_pull_request|push_files|create_or_update_file|delete_file|create_commit|write_file|edit_file|move_file|apply_patch|replace_file_content|create_file))$/;
const coordination = /^(?:mcp__)?(?:unicomplex_supervisor__(?:launch_worker|worker_status|worker_activity|resume_worker|stop_worker|review_worker|finish_worker|worker_inbox|worker_read_impact|worker_reply|managed_outcome|propose_checks|rank_outcome|nominate_outcome|accept_outcome|bind_accepted|apply_accepted|publish_accepted)|unicomplex__thoughtbox_(?:execute|search))$/;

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
    const route = managedHost(project, host ?? process.env.UNICOMPLEX_SUPERVISOR_CLIENT, input);
    if (route === "paused") {
      if (event === "stop") return;
      return hold(event, "The owner paused managed supervision. Use a personal terminal for recovery.");
    }
    if (route === "outside") {
      if (event === "stop") return;
      return hold(event, "Managed Unicomplex checkout. Use the supervisor to delegate work to SandVault.");
    }
    if (event === "pre-tool-use" && route === "orchestrator") {
      if (!coordination.test(input.tool_name)) {
        return hold(event, "Host tools are limited to Unicomplex coordination. Delegate this work to a SandVault worker.");
      }
      if (!/__(launch_worker|resume_worker|review_worker|finish_worker|accept_outcome|bind_accepted|apply_accepted|publish_accepted)$/.test(input.tool_name)) return;
    } else if (event === "pre-tool-use") {
      const target = protectedTarget(project, { ...input, cwd });
      if (target === "managed") return hold(event, "This target belongs to a managed Unicomplex project. Delegate work through its SandVault supervisor.");
      if (target === "private") return hold(event, "Unicomplex protects the private verification key, direct-use evidence and enrollment. Use the Hub and review tools.");
      if (!covered.test(input.tool_name)) return;
    }
    if (!project.file && !explicitBinding("codex") && !explicitBinding("claude")) return;
    if (event === "pre-tool-use" && privateAccess(input, project)) {
      return hold(event, "Unicomplex protects the private verification key, direct-use evidence and enrollment. Use the Hub and review tools.");
    }
    // Do not send a read through the wiki's edit or delivery state machine.
    if (event === "pre-tool-use" && readTool(input)) return;
    if (event === "pre-tool-use" && protectsHooks(input)) {
      return hold(event, "Unicomplex protects Claude Code and Codex hooks, settings and plugin files. This agent cannot modify or disable them.");
    }
    const action = actionFor(event, input);
    if (!action) return hook(event, input);
    host ??= callbackHost(cwd, input);
    if (!["claude", "codex"].includes(host)) throw new Error("Unrecognized session. Check Unicomplex enrollment.");
    const actor = hookActor(host, cwd, input.session_id);
    if (actor) {
      const inbox = await actor.inbox();
      const rows = inbox.impacts;
      // A recipient can pause after responding. Stop must not attest
      // completion while sender clearance is still outstanding.
      const waiting = event === "stop" && awaitingSender(rows);
      const blocking = waiting ? undefined : pendingHold(rows);
      let advisory;
      try {
        advisory = await offer(actor.hub, { workspaceId: actor.workspaceId, agentId: actor.agentId },
          actor.teamRunId, inbox);
      } catch (error) {
        if (!blocking && event !== "stop") throw error;
      }
      const reason = [blocking, advisory].filter(Boolean).join("\n");
      if (reason) {
        // Never let accounting hide the IDs or suppress the block.
        try { actor.recordHold(action, rows); } catch { /* Best effort. */ }
        return hold(event, reason);
      }
      if (waiting) return hook(event, input);
    }
    if (route === "orchestrator") return event === "stop" ? hook(event, input) : undefined;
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
