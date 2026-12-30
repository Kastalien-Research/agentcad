import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { requireLoadedThread } from "./codex-session.mjs";
import { watchBinding, watchSession } from "./project.mjs";

async function readBinding(file, deadline) {
  for (;;) {
    try {
      return JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      if (Date.now() >= deadline) throw new Error("Session binding was not published.");
      await delay(300);
    }
  }
}

async function start() {
  const [host, arg] = process.argv.slice(2);
  if (host !== "claude" && host !== "codex") throw new Error("Expected a Claude or Codex session.");
  // A broken monitor pipe rejects the pending write callback as well as
  // emitting an error. Let the delivery loop retain and report the failure.
  if (host === "claude") process.stdout.on("error", () => {});
  const fromHook = host === "codex" && arg === "--session-hook";
  const input = fromHook ? JSON.parse(readFileSync(0, "utf8"))
    : { cwd: process.cwd(), session_id: process.env.CLAUDE_CODE_SESSION_ID };
  if (fromHook && !input.session_id) throw new Error("Codex SessionStart did not supply a session ID.");
  const file = fromHook ? process.env.UNICOMPLEX_CODEX_BINDING
    : arg || (host === "claude" ? process.env.UNICOMPLEX_CLAUDE_BINDING : process.env.UNICOMPLEX_CODEX_BINDING);
  if (!file) {
    if (!fromHook && host === "codex") throw new Error("Supply a Codex binding file or --session-hook.");
    return watchSession(host, input);
  }

  const binding = await readBinding(file, fromHook ? Infinity : Date.now() + 900_000);
  const { url, workspaceId, agentId, threadId, appServer } = binding;
  if (fromHook && input.session_id !== threadId) return;
  if (![url, workspaceId, agentId].every(value => typeof value === "string" && value.trim())) {
    throw new Error("A session binding needs url, workspaceId and agentId.");
  }
  if (host === "codex") await requireLoadedThread(appServer, threadId);
  await watchBinding(file, host, binding);
}

try {
  await start();
} catch (error) {
  console.error("Unicomplex:", error.message);
  process.exitCode = 1;
}
