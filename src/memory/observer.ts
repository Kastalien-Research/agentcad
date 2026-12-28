import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { authenticate, enabled, openAuthority } from "./authority.js";
import { execute } from "./broker.js";
import { expect, id, mac, schema, uid } from "./kernel.js";

const events = {
  SessionStart: "session_start",
  SessionEnd: "close",
  PreToolUse: "proposal",
  PostToolUse: "host_result",
  PostToolUseFailure: "tool_error",
  PostCompact: "reset",
  Stop: "turn_stop",
} as const;

// CLI 0.180.0 and Claude Code 2.1.358 callback census. Never read transcript,
// arguments, result bodies, the last assistant message, or wiki denial text.
// A post callback witnesses the host result boundary, not a verified effect.
export function observe(home: string, token: string, input: Record<string, unknown>) {
  const db = openAuthority(home);
  try {
    const ctx = authenticate(db, home, token, Date.now());
    const a = ctx.access;
    expect(["claude", "codex"].includes(a.host) && a.roles.includes("observe"), "UNAUTHENTICATED");
    const cwd = realpathSync(String(input.cwd));
    expect(cwd === a.tree || cwd.startsWith(a.tree + sep), "UNAUTHENTICATED");
    expect(a.nativeSession === input.session_id && a.child === (input.agent_id ?? "parent"), "UNAUTHENTICATED");
    const event = String(input.hook_event_name);
    expect(Object.hasOwn(events, event), "UNSUPPORTED");
    const kind = events[event as keyof typeof events];
    const toolEvent = event.includes("ToolUse");
    const opaque = (x: unknown) => mac(ctx.project.key, [a.host, a.nativeSession, a.child, x]);
    const knownTools = new Set([
      "Read",
      "Edit",
      "Write",
      "Bash",
      "apply_patch",
      "exec_command",
      "MultiEdit",
      "NotebookEdit",
    ]);
    const tool = toolEvent && knownTools.has(String(input.tool_name)) ? String(input.tool_name) : undefined;
    const identifier = (value: unknown) => (id.safeParse(value).success ? String(value) : opaque(value ?? uid()));
    const call = toolEvent ? identifier(input.tool_use_id) : undefined;
    const turn = input.turn_id ?? input.prompt_id;
    const nativeKey = call
      ? opaque([event, call])
      : event === "SessionStart" && input.source === "startup"
        ? "start"
        : uid();
    // Reading is weak evidence of dependence, never an agent citation. Only
    // explicitly registered public resources can signal the operational route.
    if (
      event === "PostToolUse" &&
      tool === "Read" &&
      a.task &&
      enabled(ctx, "coordination") &&
      a.roles.includes("coordinate")
    ) {
      const rawFile = (input.tool_input as { file_path?: unknown })?.file_path;
      const resource =
        typeof rawFile === "string" && a.resources.find((r) => resolve(a.tree, r.path) === resolve(cwd, rawFile));
      if (resource) {
        execute(home, token, {
          schema,
          op: "reference",
          requestId: opaque([nativeKey, "opened"]),
          params: {
            task: a.task,
            family: resource.family,
            edition: resource.edition,
            property: "document",
            basis: "opened",
          },
        });
      }
    }
    if (!enabled(ctx, "capture")) return;
    const params = {
      kind:
        event === "SessionStart" && ["compact", "clear"].includes(String(input.source))
          ? "reset"
          : event === "SessionStart" && input.source === "resume"
            ? "resume"
            : kind,
      nativeKey,
      adapter: a.host === "claude" ? "claude-2.1.358-metadata-v1" : "codex-0.180.0-metadata-v1",
      ...(turn ? { turn: identifier(turn) } : {}),
      ...(call ? { tool, action: call, call } : {}),
    };
    return execute(home, token, { schema, op: "capture", requestId: nativeKey, params });
  } finally {
    db.close();
  }
}
