// Runs inside SandVault. Never use the guest's convenience aliases, which
// change native permission flags. Credentials stay in the guest's own home.
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { codexArgs, inspectCodex } from "./codex.mjs";
import { workerTools } from "./protocol.mjs";

const binaries = { claude: join(homedir(), ".local/bin/claude"), codex: "/opt/homebrew/bin/codex" };
const callbacks = {
  SessionStart: "session-start", PreToolUse: "pre-tool-use", PostToolBatch: "post-tool-batch",
  PreModelRequest: "pre-model-request", PostCompact: "post-compact", Stop: "stop",
};
const command = parts => parts.map(part => "'" + part.replaceAll("'", "'\\''") + "'").join(" ");

export function checkAuth(client) {
  const bin = binaries[client];
  const run = args => execFileSync(bin, args, { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] });
  try {
    const version = run(["--version"]).trim();
    if (client === "claude") {
      if (!JSON.parse(run(["auth", "status", "--json"])).loggedIn) throw new Error();
    } else run(["login", "status"]);
    return version;
  } catch {
    throw new Error("Install and sign into " + client + " inside SandVault. Expected " + bin);
  }
}

function configuration(client, script, socket, cwd) {
  const events = client === "claude" ? ["SessionStart", "PreToolUse", "PostToolBatch", "Stop"]
    : ["SessionStart", "PreToolUse", "PreModelRequest", "PostCompact", "Stop"];
  const hooks = {};
  for (const event of events) {
    const handler = { type: "command", timeout: 30, command: command([process.execPath, script, "hook", socket, cwd, callbacks[event]]) };
    if (client === "codex" && event === "PreToolUse") handler.additionalContextLimit = 0;
    hooks[event] = [{ hooks: [handler] }];
    if (event === "PreToolUse") {
      hooks[event][0].matcher = client === "codex" ? "^(apply_patch|Bash)$" : "^(Edit|Write|MultiEdit|NotebookEdit|Bash)$";
    }
  }
  return { hooks, mcp: { command: process.execPath, args: [script, "mcp", socket] } };
}

export async function clientCommand({ client, session, resume, cwd, script, socket }) {
  const config = configuration(client, script, socket, cwd);
  const bin = binaries[client];
  if (client === "codex") {
    const reviewed = await inspectCodex(bin, cwd, config);
    return { bin, args: codexArgs(config, reviewed), config };
  }
  const tools = "Read,Glob,Grep,Edit,Write,Bash";
  const allowed = Object.keys(workerTools).map(name => "mcp__unicomplex_worker__" + name);
  return { bin, args: ["-p", resume ? "--resume" : "--session-id", session,
    "--output-format", "stream-json", "--verbose", "--setting-sources", "",
    "--settings", JSON.stringify({ hooks: config.hooks }), "--strict-mcp-config",
    "--mcp-config", JSON.stringify({ mcpServers: { unicomplex_worker: config.mcp } }),
    "--permission-mode", "dontAsk", "--tools", tools, "--allowedTools", tools, ...allowed, "--disallowedTools", "Agent"] };
}

// Only forward lifecycle information, counts and the final answer. No
// transcript, intermediate reasoning, raw tool results or token material.
export function observeClaude(event, result) {
  if (event.type === "system" && event.subtype === "init") result.session = event.session_id;
  if (event.type === "assistant") {
    if (event.message.id !== result.message) result.modelTurns++;
    result.message = event.message.id;
    result.tools += event.message.content.filter(b => b.type === "tool_use").length;
  }
  if (event.type === "result") {
    result.complete = !event.is_error;
    result.answer = (event.result ?? "").slice(-12000);
  }
}
