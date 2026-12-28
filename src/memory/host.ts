import { createRequire } from "node:module";
import { existsSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { z } from "zod";
import { access, check, key, tag } from "./trust.js";
import { type EventInput } from "./events.js";
import { hostObservation } from "./history.js";

const hook = z.object({
  cwd: z.string(),
  session_id: key,
  agent_id: key.optional(),
  turn_id: key.optional(),
  hook_event_name: z.enum([
    "SessionStart",
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "PostCompact",
    "Stop",
    "SessionEnd",
  ]),
  tool_use_id: key.optional(),
  parent_tool_use_id: key.optional(),
  tool_name: z.string().max(200).optional(),
  source: key.optional(),
  tool_input: z.record(z.unknown()).optional(),
});
/** Observer input is not a transcript. No arbitrary tool arguments, commands,
 * system prompts, hook denial text, returned wiki content or environment values. */
export function observeHook(profile: string, raw: unknown, nonce: string) {
  const p = hook.parse(raw);
  return access(profile, (ctx) => {
    const { grant } = ctx;
    ctx.require("capture");
    check(ctx.policy.features.includes("host") && grant.destination === "host", "UNSUPPORTED");
    const cwd = relative(grant.worktree, realpathSync(p.cwd));
    check(
      cwd !== ".." &&
        !cwd.startsWith("../") &&
        p.session_id === grant.session &&
        (p.agent_id ?? "") === (grant.child ?? ""),
      "FENCED"
    );
    const call = p.tool_use_id;
    const native = tag(
      ctx.secret,
      "hook",
      grant.host,
      grant.session,
      grant.child,
      p.hook_event_name,
      call ?? key.parse(nonce)
    );
    const step =
      p.tool_name && ["Bash", "apply_patch", "Write", "Edit", "NotebookEdit", "MultiEdit"].includes(p.tool_name)
        ? p.tool_name
        : undefined;
    const event: EventInput = {
      native,
      kind: "observation",
      turn: p.turn_id,
      action: call,
      call,
      parentCall: p.parent_tool_use_id,
      step,
    };
    switch (p.hook_event_name) {
      case "SessionStart":
        event.kind = p.source === "resume" ? "resumed" : "opened";
        break;
      case "PostCompact":
        event.kind = "compacted";
        break;
      case "Stop":
        event.kind = "stopped";
        break;
      case "SessionEnd":
        event.kind = "closed";
        break;
      case "PreToolUse": {
        check(call);
        event.kind = "proposal";
        // Only the separate cooperating host path can attach declarations.
        if (
          ctx.policy.features.includes("bodies") &&
          grant.classes.includes("structured") &&
          ctx.policy.classes.includes("structured")
        ) {
          const root = JSON.parse(String(ctx.db.one("SELECT root FROM settings")?.root)).tree;
          if ([grant.worktree, root].some((dir) => existsSync(join(dir, ".claude/decision-wiki.json")))) {
            const { resolveHookTargets } = createRequire(import.meta.url)(
              "../../plugins/unicomplex-impact/dist/wiki-engine.cjs"
            );
            const targets = resolveHookTargets({ worktree: grant.worktree, root }, p);
            if (targets.length) event.targets = targets;
          }
        }
        break;
      }
      case "PostToolUse":
      case "PostToolUseFailure":
        check(call);
        // A host return can lack output altogether. Only an independent
        // executor submits an actual result or a typed measurement.
        event.kind = p.hook_event_name === "PostToolUse" ? "returned" : "failure";
        break;
    }
    return hostObservation(ctx, event, native);
  });
}
