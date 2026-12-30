// Check what the clients actually loaded. Installation alone does not enable
// unreviewed Codex hooks. Never modify a client's trust settings here.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { openWiki } from "../plugins/unicomplex-impact/wiki.mjs";
import { projectLocation } from "../plugins/unicomplex-impact/project.mjs";

const pluginId = "unicomplex-impact@unicomplex";
const plugin = join(import.meta.dirname, "../plugins/unicomplex-impact");

async function codexHooks(codex, cwd) {
  const server = spawn(codex, ["app-server"], { cwd, stdio: ["pipe", "pipe", "ignore"] });
  server.stdin.on("error", () => {});
  let launchError;
  server.on("error", error => { launchError = error; });
  const send = request => server.stdin.write(JSON.stringify(request) + "\n");
  const timer = setTimeout(() => server.kill(), 15000);
  const lines = createInterface({ input: server.stdout });
  try {
    send({ id: 1, method: "initialize", params: {
      clientInfo: { name: "unicomplex-setup", version: "1" }, capabilities: { experimentalApi: true },
    } });
    for await (const line of lines) {
      const reply = JSON.parse(line);
      if (reply.error) throw new Error(reply.error.message);
      if (reply.id === 1) {
        send({ method: "initialized" });
        send({ method: "hooks/list", id: 2, params: { cwds: [cwd] } });
      } else if (reply.id === 2) {
        return reply.result.data[0].hooks.filter(h => h.pluginId === pluginId && h.source === "plugin");
      }
    }
    throw launchError ?? new Error("Codex did not return its hook status.");
  } finally {
    clearTimeout(timer);
    lines.close();
    server.kill();
  }
}

function checkInstall(location, files) {
  const required = ["project.mjs", "hub.mjs", "wiki.mjs", "completion.mjs", "exercise.mjs", "guard.mjs", "delivery.mjs",
    "managed-targets.mjs", "shell-words.mjs", "notices.mjs", "ide-watch.mjs", "codex-session.mjs", "host-codex.mjs", "verifier.mjs", "dist/wiki-engine.cjs", "dist/wiki-server.cjs"];
  for (const name of [...required, ...files]) {
    if (!existsSync(join(location, name)) ||
        !readFileSync(join(location, name)).equals(readFileSync(join(plugin, name)))) {
      throw new Error("The installed plugin is missing or stale. Reinstall Unicomplex before editing. " + name);
    }
  }
}

export async function checkCodex(codex, cwd) {
  if (!codex) throw new Error("Codex executable unavailable. Check CODEX_BIN or install Codex.");
  const hooks = await codexHooks(codex, cwd);
  const source = hooks[0]?.sourcePath;
  const expected = JSON.parse(readFileSync(join(plugin, "codex-hooks.json"), "utf8")).hooks;
  const commands = Object.entries(expected).flatMap(([event, groups]) =>
    groups.flatMap(group => group.hooks.map(hook => ({ event, matcher: group.matcher, hook }))));
  if (!source || hooks.length !== commands.length || !commands.every(({ event, matcher, hook }) =>
    hooks.some(h => h.sourcePath === source && h.handlerType === "command" &&
      h.eventName === event[0].toLowerCase() + event.slice(1) && (h.matcher ?? undefined) === matcher &&
      Boolean(h.async) === Boolean(hook.async) && h.timeoutSec === hook.timeout &&
      (h.command === hook.command || h.command === hook.command.replace("${PLUGIN_ROOT}", dirname(source))) &&
      (event !== "PreToolUse" || h.additionalContextLimit === 0)))) {
    throw new Error("Codex did not load every current Unicomplex hook. Check plugin installation, SessionStart, watcher, wiki and Stop hooks.");
  }
  checkInstall(dirname(source), [".codex-plugin/plugin.json", "codex-hooks.json", "dist/codex-mcp.json"]);
  if (hooks.some(h => !h.enabled || !["managed", "trusted"].includes(h.trustStatus))) {
    throw new Error("Codex has disabled or unreviewed Unicomplex hooks. Open /hooks in Codex, review and enable them, then check again before editing.");
  }
}

// Claude Code exposes its installed plugin inventory. Detect explicit
// hook-disable settings too. The client itself still owns interactive trust.
export function checkClaudeSettings(cwd) {
  const config = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const { worktree } = projectLocation(cwd);
  const files = [join(config, "settings.json"), join(worktree, ".claude/settings.json"),
    join(worktree, ".claude/settings.local.json")];
  const policy = process.platform === "darwin" ? "/Library/Application Support/ClaudeCode" : "/etc/claude-code";
  files.push(join(policy, "managed-settings.json"));
  const overrides = join(policy, "managed-settings.d");
  if (existsSync(overrides)) {
    for (const name of readdirSync(overrides)) if (name.endsWith(".json")) files.push(join(overrides, name));
  }
  if (/^(1|yes|true)$/i.test(process.env.CLAUDE_CODE_SIMPLE ?? "")) throw new Error("Claude Code bare mode disables plugin hooks.");
  for (const file of files) {
    if (!existsSync(file)) continue;
    const settings = JSON.parse(readFileSync(file, "utf8"));
    if (settings.disableAllHooks === true || settings.allowManagedHooksOnly === true) {
      throw new Error("Claude Code plugin hooks disabled in " + file + ". Review policy before editing.");
    }
  }
}

export function checkClaude(claude, cwd) {
  checkClaudeSettings(cwd);
  const installed = JSON.parse(execFileSync(claude, ["plugin", "list", "--json"], { cwd, encoding: "utf8" }));
  const active = installed.find(p => p.id === pluginId && p.enabled);
  if (!active) throw new Error("Enable unicomplex-impact in Claude Code before editing.");
  for (const location of new Set([active.installPath, active.readFromFolder].filter(Boolean))) {
    checkInstall(location, [".claude-plugin/plugin.json", "hooks/hooks.json", "monitors/monitors.json", ".mcp.json"]);
  }
  if (!active.installPath && !active.readFromFolder) throw new Error("Claude Code did not identify a plugin installation.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cwd = realpathSync(process.argv[2] || ".");
  try {
    if (projectLocation(cwd).file) {
      openWiki(cwd); // Still validate a configured wiki before proceeding.
      const clients = process.argv.slice(3);
      if (!clients.length) throw new Error("Specify the clients to check (codex or claude).");
      for (const bin of clients) {
        if (bin === "claude" || bin.endsWith("/claude")) {
          checkClaude(bin, cwd);
          console.log("Claude Code has the current plugin enabled. Confirm project hooks in /hooks before editing.");
        } else {
          await checkCodex(bin, cwd);
          console.log("Codex has the current plugin and its Unicomplex hooks are trusted and enabled.");
        }
      }
    } else {
      console.log("No Unicomplex enrollment in this project.");
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
