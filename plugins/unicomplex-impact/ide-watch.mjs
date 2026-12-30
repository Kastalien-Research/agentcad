import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { startWatcher } from "./history.mjs";
import { requireLoadedThread } from "./codex-session.mjs";
import { connectHub } from "./hub.mjs";
import { notifySession, watchSession } from "./project.mjs";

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
  const fromHook = host === "codex" && arg === "--session-hook";
  const input = fromHook ? JSON.parse(readFileSync(0, "utf8"))
    : { cwd: process.cwd(), session_id: process.env.CLAUDE_CODE_SESSION_ID };
  if (fromHook && !input.session_id) throw new Error("Codex SessionStart did not supply a session ID.");
  if (!input.agent_id && !input.agent_type) {
    try { startWatcher(input.cwd); }
    catch { console.error("Unicomplex: project history unavailable. Run history status."); }
  }
  const file = fromHook ? process.env.UNICOMPLEX_CODEX_BINDING
    : arg || (host === "claude" ? process.env.UNICOMPLEX_CLAUDE_BINDING : process.env.UNICOMPLEX_CODEX_BINDING);
  if (!file) {
    if (!fromHook && host === "codex") throw new Error("Supply a Codex binding file or --session-hook.");
    return watchSession(host, input);
  }

  const { url, workspaceId, agentId, threadId, appServer } = await readBinding(file, fromHook ? Infinity : Date.now() + 900_000);
  if (fromHook && input.session_id !== threadId) return;
  if (![url, workspaceId, agentId].every(value => typeof value === "string" && value.trim())) {
    throw new Error("A session binding needs url, workspaceId and agentId.");
  }
  if (host === "codex") await requireLoadedThread(appServer, threadId);
  const { initialImpactCursor, impactPages } = connectHub(url);
  const scope = { workspaceId, agentId };
  const startCursor = await initialImpactCursor(scope);
  for await (const page of impactPages(scope, startCursor)) {
    await notifySession({ host, threadId, appServer }, page.impactIds);
  }
}

try {
  await start();
} catch (error) {
  console.error("Unicomplex:", error.message);
  process.exitCode = 1;
}
