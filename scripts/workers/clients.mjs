// Runs inside SandVault. Never use the guest's convenience aliases, which
// change native permission flags. Credentials stay in the guest's own home.
import { execFileSync, spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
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

function codexConfig({ hooks, mcp }) {
  const config = ["agents.enabled=false", "features.multi_agent_v2=false",
    "mcp_servers.unicomplex_worker.command=" + JSON.stringify(mcp.command),
    "mcp_servers.unicomplex_worker.args=" + JSON.stringify(mcp.args),
    "mcp_servers.unicomplex_worker.required=true"];
  for (const [event, [group]] of Object.entries(hooks)) {
    const handler = Object.entries(group.hooks[0]).map(([k, v]) => k + "=" + JSON.stringify(v)).join(",");
    const matcher = group.matcher ? "matcher=" + JSON.stringify(group.matcher) + "," : "";
    config.push("hooks." + event + "=[{" + matcher + "hooks=[{" + handler + "}]}]");
  }
  return config.flatMap(pair => ["-c", pair]);
}

// Codex automation trust is per invocation. Inspect the native client's
// effective entries, including user, managed, plugin and project layers.
// Reject every unexpected hook or server, even if it appears disabled.
export async function inspectCodex(cwd, config) {
  const child = spawn(binaries.codex, ["app-server", ...codexConfig(config)], { cwd, stdio: ["pipe", "pipe", "ignore"] });
  const send = req => child.stdin.write(JSON.stringify(req) + "\n");
  const timer = setTimeout(() => child.kill(), 15000);
  const lines = createInterface({ input: child.stdout });
  try {
    send({ method: "initialize", id: 1, params: { clientInfo: { name: "unicomplex", version: "1" },
      capabilities: { experimentalApi: true } } });
    for await (const line of lines) {
      const reply = JSON.parse(line);
      if (reply.error) throw new Error("Could not inspect guest Codex configuration.");
      if (reply.id === 1) {
        send({ method: "initialized" });
        send({ method: "config/read", id: 2, params: { cwd } });
      } else if (reply.id === 2) {
        const cfg = reply.result.config;
        const servers = cfg.mcp_servers ?? {};
        const mcp = servers.unicomplex_worker;
        if (cfg.agents?.enabled !== false || Object.keys(servers).length !== 1 || !mcp?.enabled ||
          mcp.command !== config.mcp.command || JSON.stringify(mcp.args) !== JSON.stringify(config.mcp.args)) {
          throw new Error("Unexpected guest Codex agent or MCP settings. Use a dedicated SandVault account.");
        }
        send({ method: "hooks/list", id: 3, params: { cwds: [cwd] } });
      } else if (reply.id === 3) {
        const [{ hooks, errors, warnings }] = reply.result.data;
        if (errors.length || warnings.length || hooks.length !== Object.keys(config.hooks).length ||
          !Object.entries(config.hooks).every(([event, [group]]) => hooks.some(h =>
            h.source === "sessionFlags" && h.enabled && !h.async && (h.matcher ?? undefined) === group.matcher && h.handlerType === "command" &&
            h.eventName === event[0].toLowerCase() + event.slice(1) && h.command === group.hooks[0].command &&
            (event !== "PreToolUse" || h.additionalContextLimit === 0)))) {
          throw new Error("Unexpected or missing guest Codex hooks. No task started.");
        }
        return;
      }
    }
    throw new Error("Guest Codex did not return its hook status.");
  } finally {
    clearTimeout(timer);
    lines.close();
    child.kill();
  }
}

export function codexArgs(config, session, resume) {
  // These fresh-session flags are retained by the thread and rejected on resume.
  const fresh = resume ? [] : ["--no-subagents", "--no-read-memories"];
  return ["exec", "--ignore-user-config", "--json", "--sandbox", "workspace-write",
    ...fresh, "--web-search", "disabled", "--dangerously-bypass-hook-trust",
    ...codexConfig(config), ...(resume ? ["resume", session] : []), "-"];
}

export async function clientCommand({ client, session, resume, cwd, script, socket }) {
  const config = configuration(client, script, socket, cwd);
  const bin = binaries[client];
  if (client === "codex") {
    await inspectCodex(cwd, config);
    return { bin, args: codexArgs(config, session, resume) };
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
export function observe(client, event, result) {
  if (client === "claude") {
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
  } else {
    if (event.type === "thread.started") result.session = event.thread_id;
    if (event.type === "item.completed") {
      const item = event.item;
      if (item.type === "agent_message") result.answer = item.text.slice(-12000);
      if (["command_execution", "file_change", "mcp_tool_call", "web_search"].includes(item.type)) result.tools++;
    }
    if (event.type === "turn.completed") result.complete = true;
    if (event.type === "turn.failed") result.failure = event.error?.message?.slice(0, 350);
  }
}
