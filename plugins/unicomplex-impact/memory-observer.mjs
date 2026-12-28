// Optional independent hook. Never returns permission decisions, hook context,
// model-facing request bytes or executable tool arguments.
import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { connect } from "./memory-client.mjs";
import { projectLocation } from "./project.mjs";

const categories = new Map([
  ["Read", "read"], ["Edit", "edit"], ["Write", "edit"], ["MultiEdit", "edit"],
  ["NotebookEdit", "edit"], ["apply_patch", "edit"], ["Bash", "shell"], ["shell", "shell"],
  ["Grep", "search"], ["Glob", "search"],
]);
const events = new Set(["SessionStart", "PreToolUse", "PostToolUse", "PostToolUseFailure",
  "PostToolBatch", "PreModelRequest", "PostCompact", "Stop", "SessionEnd"]);
const sha = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

export function observation(host, input) {
  if (!["claude", "codex"].includes(host) || !events.has(input.hook_event_name) || !input.session_id) {
    throw new Error("UNSUPPORTED");
  }
  const shared = { host, session: input.session_id, event: input.hook_event_name };
  if (input.agent_id) shared.child = input.agent_id;
  if (input.turn_id) shared.turn = sha("turn", input.turn_id);
  else if (host === "claude" && input.prompt_id) shared.prompt = sha("prompt", input.prompt_id);
  if (shared.event === "SessionStart") shared.source = input.session_start_kind ?? input.source ?? "unknown";
  const calls = shared.event === "PostToolBatch" && Array.isArray(input.tool_calls) ? input.tool_calls : [input];
  if (calls.length > 64) throw new Error("LIMIT");
  return calls.map(call => {
    const params = { ...shared, category: categories.get(call.tool_name) ?? "other" };
    if (call.tool_use_id) params.call = sha("call", call.tool_use_id);
    if (host === "codex" && call.parent_tool_use_id) params.parent = sha("call", call.parent_tool_use_id);
    const requestId = params.call ? sha(host, params.session, params.child, params.event, params.call) : randomUUID();
    return { params, requestId };
  });
}

export async function observe(host, input, profile) {
  if (!profile) return [];
  const { worktree } = projectLocation(input.cwd);
  const write = connect(profile, worktree);
  const receipts = [];
  for (const { params, requestId } of observation(host, input)) {
    receipts.push(await write("native", params, { requestId }));
  }
  return receipts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const profile = process.env.UNICOMPLEX_OBSERVER_PROFILE;
  if (profile) {
    try {
      let length = 0;
      const chunks = [];
      for await (const chunk of process.stdin) {
        length += chunk.length;
        if (length > 4 * 1024 * 1024) throw new Error();
        chunks.push(chunk);
      }
      await observe(process.argv[2], JSON.parse(Buffer.concat(chunks).toString("utf8")), profile);
    } catch {
      // Never turn an optional observer failure into a veto or leak raw input.
      console.error("Project-memory coverage is incomplete for this callback.");
    }
  }
}
