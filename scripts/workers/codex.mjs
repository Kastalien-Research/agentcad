// Runs only inside the verified SandVault account. Codex cannot start a
// second macOS Seatbelt profile there. Its app server accepts an externally
// sandboxed command/turn policy while keeping native hooks and resumable IDs.
import { spawn } from "node:child_process";
import { userInfo } from "node:os";
import { createInterface } from "node:readline";

const sandboxPolicy = { type: "externalSandbox", networkAccess: "restricted" };

export const clientSettings = ["agents.enabled=false", "features.multi_agent_v2=false",
  "memories.use_memories=false", "memories.generate_memories=false", 'web_search="disabled"'];

export function codexArgs({ hooks, mcp }, reviewed) {
  const config = [...clientSettings,
    "mcp_servers.unicomplex_worker.command=" + JSON.stringify(mcp.command),
    "mcp_servers.unicomplex_worker.args=" + JSON.stringify(mcp.args),
    "mcp_servers.unicomplex_worker.required=true"];
  for (const [event, [group]] of Object.entries(hooks)) {
    const handler = Object.entries(group.hooks[0]).map(([k, v]) => k + "=" + JSON.stringify(v)).join(",");
    const matcher = group.matcher ? "matcher=" + JSON.stringify(group.matcher) + "," : "";
    config.push("hooks." + event + "=[{" + matcher + "hooks=[{" + handler + "}]}]");
  }
  // Only the exact hashes returned for our own inspected session handlers.
  // No persistent trust settings and no blanket hook trust override.
  if (reviewed) config.push("hooks.state={" + reviewed.map(({ key, currentHash }) =>
    JSON.stringify(key) + "={trusted_hash=" + JSON.stringify(currentHash) + "}").join(",") + "}");
  return ["app-server", "--stdio", ...config.flatMap(pair => ["-c", pair])];
}

export function checkHooks(config, { hooks, errors, warnings }, executing) {
  if (errors.length || warnings.length || hooks.length !== Object.keys(config.hooks).length ||
      !Object.entries(config.hooks).every(([event, [group]]) => hooks.some(h =>
        h.source === "sessionFlags" && h.enabled && !h.async && (h.matcher ?? undefined) === group.matcher &&
        h.eventName === event[0].toLowerCase() + event.slice(1) && h.handlerType === "command" &&
        h.command === group.hooks[0].command && h.timeoutSec === group.hooks[0].timeout &&
        (event !== "PreToolUse" || h.additionalContextLimit === 0) && (!executing || h.trustStatus === "trusted")))) {
    throw new Error("Unexpected, missing or untrusted guest Codex hooks. No task started.");
  }
  return hooks;
}

function checkConfig(config, effective) {
  const servers = effective.mcp_servers ?? {};
  const mcp = servers.unicomplex_worker;
  if (effective.agents?.enabled !== false || Object.keys(servers).length !== 1 || !mcp?.enabled ||
      mcp.command !== config.mcp.command || JSON.stringify(mcp.args) !== JSON.stringify(config.mcp.args)) {
    throw new Error("Unexpected guest Codex agent or MCP settings. Use a dedicated SandVault account.");
  }
}

export async function inspectCodex(bin, cwd, config) {
  const child = spawn(bin, codexArgs(config), { cwd, stdio: ["pipe", "pipe", "ignore"], timeout: 15000 });
  child.stdin.on("error", () => {});
  try { return await codexSession(child, cwd, config); }
  finally { child.kill(); }
}

// A preflight never starts a thread. The actual server must independently
// confirm the same effective tool set and trusted hashes before seeing work.
export async function codexSession(child, cwd, config, job) {
  return appServerSession(child, cwd, job, effective => checkConfig(config, effective),
    listed => checkHooks(config, listed, !!job));
}

export async function appServerSession(child, cwd, job, verifyConfig, verifyHooks, options = {}) {
  const lines = createInterface({ input: child.stdout });
  const send = (id, method, params) => child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
  const result = { complete: false, tools: 0, modelTurns: 0 };
  let hooks, turnId;
  try {
    send(1, "initialize", { clientInfo: { name: "unicomplex", version: "1" }, capabilities: { experimentalApi: true } });
    for await (const line of lines) {
      const { id, method, params, error, result: reply } = JSON.parse(line);
      if (error) throw new Error("Codex request " + id + " failed. " + error.message.slice(0, 300));
      if (method && id != null) throw new Error("Unexpected guest Codex request " + method);
      if (id === 1) {
        send(undefined, "initialized");
        send(2, "config/read", { cwd });
      } else if (id === 2) {
        verifyConfig(reply.config);
        send(3, "hooks/list", { cwds: [cwd] });
      } else if (id === 3) {
        hooks = verifyHooks(reply.data[0]);
        if (!job) {
          send(4, "command/exec", { command: ["/usr/bin/id", "-un"], cwd, sandboxPolicy, timeoutMs: 5000 });
          continue;
        }
        send(5, job.resume ? "thread/resume" : "thread/start", {
          cwd, approvalPolicy: "never", sandbox: "workspace-write", useSearchMcp: false,
          ...(options.ephemeral ? { ephemeral: true } : {}),
          ...(job.resume ? { threadId: job.session, excludeTurns: true } : {}),
        });
      } else if (id === 4) {
        if (reply.exitCode !== 0 || reply.stdout.trim() !== userInfo().username) {
          throw new Error("Guest Codex cannot run commands as the SandVault user.");
        }
        return hooks;
      } else if (id === 5) {
        result.session = reply.thread.id;
        if (typeof reply.model === "string") result.model = reply.model;
        if (reply.cwd !== cwd || (job.resume && result.session !== job.session)) throw new Error("Codex worker binding changed.");
        options.onThread?.(result.session, result.model, reply.reasoningEffort);
        send(6, "turn/start", { threadId: result.session, sandboxPolicy,
          ...(options.effort ? { effort: options.effort } : {}), input: [{ type: "text", text: job.prompt }] });
      } else if (id === 6) {
        turnId = reply.turn.id;
      } else if (turnId && params?.threadId === result.session) {
        if (method === "thread/tokenUsage/updated" && params.turnId === turnId && params.tokenUsage?.total) {
          const { inputTokens, cachedInputTokens, outputTokens } = params.tokenUsage.total;
          if ([inputTokens, cachedInputTokens, outputTokens].every(n => Number.isSafeInteger(n) && n >= 0)) {
            result.usage = { input: inputTokens, cached: cachedInputTokens, output: outputTokens };
            options.onUsage?.(result.usage, params.tokenUsage.last);
          }
        }
        if (method === "item/completed" && params.turnId === turnId) {
          const { item } = params;
          if (item.type === "agentMessage") result.answer = item.text.slice(-12000);
          if (["commandExecution", "fileChange", "mcpToolCall", "webSearch"].includes(item.type)) result.tools++;
        }
        if (method === "turn/completed" && params.turn.id === turnId) {
          result.complete = params.turn.status === "completed";
          result.failure = params.turn.error?.message?.slice(0, 350);
          return result;
        }
      }
    }
    throw new Error("Guest Codex disconnected before completion.");
  } finally { lines.close(); }
}
