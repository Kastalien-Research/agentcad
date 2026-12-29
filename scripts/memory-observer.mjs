// An optional additional hook. Never print a hook decision or delay the wiki
// for unavailable capture. Hook receipts do not claim that a tool succeeded.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { projectLocation } from "../plugins/unicomplex-impact/project.mjs";
import { invoke, request } from "./memory.mjs";

const phases = Object.freeze({
  SessionStart: "start", PreToolUse: "proposal", PostToolUse: "result",
  PostToolUseFailure: "tool_error", PostCompact: "reset", SessionEnd: "end", Stop: "stop",
});

export function observe(host, root, credential, input) {
  if (!credential) return;
  if (!Object.hasOwn(phases, input.hook_event_name)) throw Error("UNSUPPORTED");
  const project = projectLocation(root);
  if (!input.cwd || projectLocation(input.cwd).worktree !== project.worktree) throw Error("UNAUTHENTICATED");
  const turn = input.turn_id ?? input.prompt_id;
  const phase = input.hook_event_name;
  const kind = phase === "SessionStart" && ["compact", "clear"].includes(input.source)
    ? "reset" : phase === "SessionStart" && input.source === "resume" ? "resume" : phases[phase];
  const call = input.tool_use_id;
  if (phase.includes("Tool") && !call) throw Error("INVALID");
  const key = [host, input.session_id, input.agent_id, phase, call ?? randomUUID(), turn];
  const native = createHash("sha256").update(JSON.stringify(key)).digest("hex");
  const params = {
    native, nativeHost: host, nativeSession: input.session_id, child: input.agent_id,
    kind, turn, call, action: call, tool: input.tool_name,
  };
  if (kind === "proposal" && ["Write", "Edit", "MultiEdit"].includes(input.tool_name)) {
    const path = input.tool_input?.file_path;
    if (typeof path === "string") {
      const rel = relative(project.worktree, path).split(sep).join("/");
      if (rel && !/^(?:\.\.|\.claude|\.git|decisions|docs\/wiki)\//.test(rel)) params.targets = [rel];
    }
  }
  return invoke(root, credential, request("capture", params, native)).receipt;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.env.UC_OBSERVER_KEY) {
  try {
    const [host, project] = process.argv.slice(2);
    const raw = readFileSync(0, "utf8");
    if (Buffer.byteLength(raw) > 4 * 1024 * 1024) throw Error("LIMIT");
    observe(host, realpathSync(project), process.env.UC_OBSERVER_KEY, JSON.parse(raw));
  } catch {
    process.stderr.write("Project history observation unavailable. Coverage is partial.\n");
  }
}
