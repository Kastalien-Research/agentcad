#!/usr/bin/env node
// Add as an *additional* callback only in an explicitly opted-in profile.
// Never read transcript paths, prompts, shell inputs, or a wiki payload.
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { call, credential } from "../plugins/unicomplex-impact/memory-client.mjs";
import { projectLocation } from "../plugins/unicomplex-impact/project.mjs";
const digest = (value) => createHash("sha256").update(value).digest("hex");
const events = {
  SessionStart: "session_open",
  SessionEnd: "session_close",
  PostCompact: "context_reset",
  PreToolUse: "proposal",
  PostToolUse: "returned",
  PostToolUseFailure: "tool_error",
  Stop: "turn_end",
};

function lines(response) {
  if (typeof response === "string") {
    if (response.length > 1024 * 1024) return [];
    if (response.trimStart().startsWith("{")) {
      try {
        return lines(JSON.parse(response));
      } catch {
        return [];
      }
    }
    return response.split(/\r?\n/);
  }
  if (!response || Array.isArray(response) || typeof response !== "object") return [];
  return ["stdout", "output"].flatMap((key) =>
    typeof response[key] === "string" ? response[key].split(/\r?\n/) : [],
  );
}
export async function observe(binding, raw) {
  const kind = events[raw.hook_event_name];
  if (!Object.hasOwn(events, raw.hook_event_name)) return;
  const client = credential(binding);
  if (!raw.cwd || projectLocation(realpathSync(raw.cwd)).worktree !== client.worktree)
    throw new Error("WRONG_PROJECT");
  const callId = raw.tool_use_id;
  const turn = raw.turn_id ?? raw.prompt_id;
  if (["proposal", "returned", "tool_error"].includes(kind) && !callId) throw new Error("MISSING_CALL");
  const native = digest(JSON.stringify([raw.session_id, raw.agent_id, kind, turn, callId ?? randomUUID()]));
  const params = {
    host: client.host,
    session: raw.session_id,
    child: raw.agent_id,
    kind,
    native,
    turn,
    call: callId,
    action: callId,
    tool: raw.tool_name ? digest(raw.tool_name) : undefined,
  };
  if (kind === "returned" && ["Bash", "exec_command"].includes(raw.tool_name) && client.approvedLines?.length) {
    const permitted = lines(raw.tool_response).filter((line) => client.approvedLines.includes(digest(line)));
    if (permitted.length) params.text = permitted.join("\n");
  }
  return call(client, "capture", params, native);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2]) {
  try {
    const bytes = readFileSync(0);
    if (bytes.length > 4 * 1024 * 1024) throw new Error();
    await observe(process.argv[2], JSON.parse(bytes.toString("utf8")));
  } catch {
    // A capture failure must not suppress the independent wiki gate.
    console.error("Observation unavailable. Coverage may be incomplete.");
  }
}
