// Check what the clients actually loaded. Installation alone does not enable
// unreviewed Codex hooks. Never modify a client's trust settings here.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { openWiki } from "../plugins/unicomplex-impact/wiki.mjs";

const pluginId = "unicomplex-impact@unicomplex";
const plugin = join(import.meta.dirname, "../plugins/unicomplex-impact");

async function codexHooks(codex, cwd) {
  const server = spawn(codex, ["app-server"], { cwd, stdio: ["pipe", "pipe", "ignore"] });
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
    throw new Error("Codex did not return its hook status.");
  } finally {
    clearTimeout(timer);
    lines.close();
    server.kill();
  }
}

function checkInstall(location, files) {
  for (const name of ["project.mjs", "hub.mjs", "wiki.mjs", "dist/wiki-engine.cjs", "dist/wiki-server.cjs", "dist/history/reader.cjs",
    "history.mjs", "history/collect.mjs", "history/native.mjs", "history/store.mjs", ...files]) {
    if (!existsSync(join(location, name)) ||
        !readFileSync(join(location, name)).equals(readFileSync(join(plugin, name)))) {
      throw new Error("The installed plugin is missing or stale. Reinstall Unicomplex before editing. " + name);
    }
  }
}

export async function checkCodex(codex, cwd) {
  const hooks = await codexHooks(codex, cwd);
  const pre = hooks.find(h => h.eventName === "preToolUse");
  const events = new Set(hooks.map(h => h.eventName));
  if (!pre || !["sessionStart", "preModelRequest", "postCompact", "stop"].every(e => events.has(e))
      || pre.additionalContextLimit !== 0 || !["Bash", "apply_patch"].every(t => new RegExp(pre.matcher).test(t))) {
    throw new Error("Codex did not load the complete Unicomplex wiki hook configuration. Reinstall the current plugin.");
  }
  checkInstall(dirname(pre.sourcePath), ["codex-hooks.json", "dist/codex-mcp.json"]);
  if (hooks.some(h => !h.enabled || !["managed", "trusted"].includes(h.trustStatus))) {
    throw new Error("Codex has disabled or unreviewed Unicomplex hooks. Open /hooks in Codex, review and enable them, then check again before editing.");
  }
}

export function checkClaude(claude, cwd) {
  const installed = JSON.parse(execFileSync(claude, ["plugin", "list", "--json"], { cwd, encoding: "utf8" }));
  const active = installed.find(p => p.id === pluginId && p.enabled);
  if (!active) throw new Error("Enable unicomplex-impact in Claude Code before editing.");
  checkInstall(active.readFromFolder || active.installPath, ["hooks/hooks.json", ".mcp.json"]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cwd = realpathSync(process.argv[2] || ".");
  try {
    if (openWiki(cwd)) {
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
      console.log("No enabled decision wiki in this project.");
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
