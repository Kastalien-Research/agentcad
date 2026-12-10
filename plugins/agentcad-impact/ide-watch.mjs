import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { bindCodex } from "./codex-session.mjs";
import { connectHub } from "./hub.mjs";

const host = process.argv[2];
const sessionHook = host === "codex" && process.argv[3] === "--session-hook";
const bindingFile = sessionHook
  ? process.env.AGENTCAD_CODEX_BINDING
  : process.argv[3] ?? process.env.AGENTCAD_CLAUDE_BINDING;
if (!bindingFile && (sessionHook || host === "claude")) {
  try {
    const { watchSession } = await import("./project.mjs");
    const input = sessionHook ? JSON.parse(readFileSync(0, "utf8"))
      : { cwd: process.cwd(), session_id: process.env.CLAUDE_CODE_SESSION_ID };
    await watchSession(host, input);
  } catch (error) {
    console.error("AgentCAD:", error.message);
    process.exit(1);
  }
  process.exit(0);
}
const name = "impact_detected";
let watcher, codex, stopping = false;
function trace(stage, fields = {}) {
  appendFileSync(bindingFile + ".watch.ndjson", JSON.stringify({ at: new Date().toISOString(), host, stage, ...fields }) + "\n", { mode: 0o600 });
}
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, () => { stopping = true; watcher?.kill("SIGTERM"); codex?.close(); });
}
async function readBinding() {
  const deadline = sessionHook ? Infinity : Date.now() + 900_000;
  while (!stopping && Date.now() < deadline) {
    try {
      return JSON.parse(readFileSync(bindingFile, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await delay(300);
    }
  }
  throw new Error("Session binding was not published");
}

try {
  if (!["claude", "codex"].includes(host) || !bindingFile) throw new Error("Usage: node ide-watch.mjs claude|codex <binding.json>");
  const hookThread = sessionHook ? JSON.parse(readFileSync(0, "utf8")).session_id : undefined;
  if (sessionHook && !hookThread) throw new Error("Codex SessionStart did not supply a session_id");
  const binding = await readBinding();
  // Several threads can share an app-server environment. Only the bound thread watches.
  if (sessionHook && hookThread !== binding.threadId) process.exit(0);
  const { url, workspaceId, agentId } = binding;
  if (![workspaceId, agentId, url].every(value => typeof value === "string" && value.trim())) throw new Error("Invalid recipient binding");
  const [major, minor, patch] = process.versions.node.split(".").map(Number);
  const supported = (major === 22 && (minor > 23 || minor === 23 && patch >= 4)) ||
    (major === 24 && (minor > 22 || minor === 22 && patch >= 1)) || major > 26 || (major === 26 && (minor > 12 || minor === 12 && patch >= 1));
  if (!supported) throw new Error(`MCPJam CLI 7.1.0 requires Node ^22.23.4, ^24.22.1 or >=26.12.1. Found ${process.versions.node}`);
  const cli = process.env.MCPJAM_BIN || "mcpjam";
  const version = execFileSync(cli, ["--version"], { encoding: "utf8", timeout: 15_000 }).trim();
  if (version !== "7.1.0") throw new Error(`Expected MCPJam CLI 7.1.0, found ${version}`);
  const scope = { workspaceId, agentId };
  trace("bound", { scope, url, node: process.versions.node, cli: version });
  if (host === "codex") codex = await bindCodex(binding, trace);
  const hub = connectHub(url);
  await hub.discover();
  // Hand this exact accepted position to the stock CLI. A change committed
  // between bootstrap and the CLI's first request remains owed.
  const boot = await hub.rpc("events/poll", { name, arguments: scope, cursor: null });
  if (!boot.cursor || boot.truncated || boot.hasMore || boot.events?.length !== 0) throw new Error("Unexpected bootstrap page");
  trace("bootstrapped", { scope, cursor: boot.cursor });
  watcher = spawn(cli, ["events", "watch", name, "--url", url, "--profile", "beta", "--mode", "poll",
    "--protocol-version", "2026-07-28", "--cursor", boot.cursor, "--event-args", JSON.stringify(scope)],
    { stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(watcher, "close");
  exited.catch(() => {});
  watcher.stderr.setEncoding("utf8").on("data", diagnostic => trace("cli", { diagnostic }));
  const seen = new Map();
  for await (const line of createInterface({ input: watcher.stdout, crlfDelay: Infinity })) {
    const entry = JSON.parse(line);
    trace("watch-entry", { entry });
    if (entry.quarantined || entry.idConflict || entry.error || ["gap", "terminated"].includes(entry.kind)) {
      throw new Error(`Watcher reported ${entry.kind} at sequence ${entry.seq}`);
    }
    if (entry.kind !== "event") continue;
    const data = entry.data;
    if (entry.origin !== "poll" || entry.name !== name || typeof entry.eventId !== "string" || !entry.eventId.trim() ||
        !data || Object.keys(data).length !== 1 || typeof data.impactId !== "string" || !data.impactId.trim()) {
      throw new Error("Invalid impact occurrence");
    }
    const notice = JSON.stringify({ impactId: data.impactId });
    if (seen.has(entry.eventId)) {
      if (seen.get(entry.eventId) !== notice) throw new Error("Conflicting redelivery");
      continue;
    }
    if (host === "claude") {
      await new Promise((resolve, reject) => process.stdout.write(notice + "\n", error => error ? reject(error) : resolve()));
      trace("monitor-emitted", { eventId: entry.eventId });
    } else {
      await codex.deliver(notice, entry.eventId);
    }
    seen.set(entry.eventId, notice);
  }
  const [code, signal] = await exited;
  trace("watcher-exit", { code, signal, stopping });
  if (!stopping) throw new Error(`Watcher exited during the demo (${code ?? signal})`);
} catch (error) {
  if (bindingFile) trace("stopped", { error: error.message });
  console.error(error.message);
  process.exitCode = stopping ? 0 : 1;
} finally {
  watcher?.kill("SIGTERM");
  codex?.close();
}
