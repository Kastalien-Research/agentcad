import { realpathSync } from "node:fs";
import type { Session } from "./authority.js";
import type { Mapper } from "./evidence.js";
import { capture } from "./intake.js";
import { type Data, hash, id, oneOf, random, requireThat } from "./kernel.js";

// Field census: Codex 0.180.0 and Claude Code 2.1.358 in disposable
// profiles. Only consume fields in this list. A callback is not an executor.
export function observe(s: Session, host: string, value: Data, mapper?: Mapper) {
  const p = s.principal;
  requireThat(p.role === "host" && p.host === oneOf(host, "claude codex")
    && p.native === value.session_id && p.child === (value.agent_id ?? "")
    && realpathSync(value.cwd) === p.tree, "UNAUTHENTICATED");
  const phases: Record<string, string> = {
    SessionStart: value.source === "resume" ? "resumed" : "opened",
    PreToolUse: "proposal", PostToolUse: "returned", PostToolUseFailure: "error",
    PermissionDenied: "denied", SessionEnd: "closed", Stop: "stop", PostCompact: "reset",
  };
  const kind = phases[id(value.hook_event_name)];
  requireThat(kind, "UNSUPPORTED");
  const call = value.tool_use_id;
  const entry: Data = { kind, nonce: call ? hash(kind + "/" + id(call)) : random() };
  if (call) {
    entry.action = call;
    entry.call = call;
  }
  if (value.turn_id) entry.turn = id(value.turn_id);
  if (kind === "proposal") {
    const tool = id(value.tool_name);
    const targets = mapper ? value.targets : undefined;
    // The hook cannot declare what grounded an action on the agent's behalf.
    // The trusted launcher has already resolved paths and discarded arguments.
    entry.fields = { tool, targets: targets ?? [] };
  }
  return capture(s, [entry], mapper)[0];
}
