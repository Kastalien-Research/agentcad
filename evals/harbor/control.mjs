// Compiled separately from the managed adapter. This entry is used only in
// synthetic guest worktrees. It has neither a Hub endpoint nor a credential.
import { spawn } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { binaries, claudeCommand } from "../../scripts/workers/clients.mjs";
import { appServerSession, checkHooks, clientSettings } from "../../scripts/workers/codex.mjs";

export function plainCodex(child, cwd, _config, job, options = {}) {
  return appServerSession(child, cwd, job, effective => {
    if (effective.agents?.enabled !== false || Object.keys(effective.mcp_servers ?? {}).length) {
      throw new Error("Unexpected agent or MCP settings in control.");
    }
  }, listing => checkHooks({ hooks: {} }, listing, !!job), options);
}

export async function plainCommand({ client, session, resume, cwd }, settings = []) {
  if (client === "claude") return claudeCommand(session, resume, {}, {}, []);
  const bin = binaries.codex;
  const args = ["app-server", "--stdio", ...[...clientSettings, ...settings].flatMap(s => ["-c", s])];
  const probe = spawn(bin, args, { cwd, stdio: ["pipe", "pipe", "ignore"], timeout: 15000 });
  probe.stdin.on("error", () => {});
  try { await plainCodex(probe, cwd); }
  finally { probe.kill(); }
  return { bin, args };
}

export function regular(cwd, name) {
  const file = join(cwd, name);
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32768 || realpathSync(file) !== file) {
    throw new Error("Unsafe fixture file.");
  }
  return readFileSync(file, "utf8");
}

export function dispose(who, team, id, cwd) {
  const dir = join(who.root, "unicomplex", team);
  const trees = join(dir, "trees");
  if (!/^[a-f0-9-]{36}$/.test(team) || realpathSync(dir) !== dir || realpathSync(trees) !== trees ||
      JSON.stringify(readdirSync(trees)) !== JSON.stringify([id]) || cwd !== join(trees, id)) {
    throw new Error("Refusing to remove an unexpected guest directory.");
  }
  rmSync(dir, { recursive: true });
  if (lstatSync(dir, { throwIfNoEntry: false })) throw new Error("Guest cleanup failed.");
}
