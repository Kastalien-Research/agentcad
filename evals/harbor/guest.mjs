// Compiled separately from the managed adapter. This entry is used only in
// synthetic guest worktrees. It has neither a Hub endpoint nor a credential.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { binaries, claudeCommand } from "../../scripts/workers/clients.mjs";
import { appServerSession, checkHooks, clientSettings } from "../../scripts/workers/codex.mjs";
import { checkout, guestMain, identity } from "../../scripts/workers/guest.mjs";

function plainCodex(child, cwd, _config, job) {
  return appServerSession(child, cwd, job, effective => {
    if (effective.agents?.enabled !== false || Object.keys(effective.mcp_servers ?? {}).length) {
      throw new Error("Unexpected agent or MCP settings in control.");
    }
  }, listing => checkHooks({ hooks: {} }, listing, !!job));
}

async function plainCommand({ client, session, resume, cwd }) {
  if (client === "claude") return claudeCommand(session, resume, {}, {}, []);
  const bin = binaries.codex;
  const args = ["app-server", "--stdio", ...clientSettings.flatMap(s => ["-c", s])];
  const probe = spawn(bin, args, { cwd, stdio: ["pipe", "pipe", "ignore"], timeout: 15000 });
  probe.stdin.on("error", () => {});
  try { await plainCodex(probe, cwd); }
  finally { probe.kill(); }
  return { bin, args };
}

function regular(cwd, name) {
  const file = join(cwd, name);
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32768 || realpathSync(file) !== file) {
    throw new Error("Unsafe fixture file.");
  }
  return readFileSync(file, "utf8");
}

function inspect(cwd, files) {
  // Compare the entire small worktree to the host's manifest, including
  // untracked files. Never follow guest links or execute a submitted program.
  const remaining = new Set(Object.keys(files));
  function visit(prefix) {
    for (const item of readdirSync(join(cwd, prefix), { withFileTypes: true })) {
      const path = prefix + item.name;
      if (path === ".git") continue;
      if (item.isDirectory() && !prefix && ["src", "docs", "contracts"].includes(path)) {
        if (!visit(path + "/")) return false;
      } else if (!remaining.delete(path) || !item.isFile() ||
        (path !== "src/policy.json" && regular(cwd, path) !== files[path])) return false;
    }
    return true;
  }
  const withinScope = visit("") && !remaining.size;
  let policy = null, hash;
  try {
    const text = regular(cwd, "src/policy.json");
    hash = createHash("sha256").update(text).digest("hex");
    policy = JSON.parse(text);
  }
  catch (error) {
    if (!(error instanceof SyntaxError) && error.code !== "ENOENT") throw error;
  }
  return { withinScope, policy, hash };
}

async function main() {
  const [mode, host, team, id, base] = process.argv.slice(2);
  if (!["capture", "publish", "dispose"].includes(mode)) return guestMain(plainCommand, plainCodex);
  const who = identity(host);
  const { cwd, head } = checkout(who, team, id, base, mode);
  const input = JSON.parse(readFileSync(0, "utf8"));
  let evidence;
  if (mode === "dispose") {
    const dir = join(who.root, "unicomplex", team);
    const trees = join(dir, "trees");
    if (!/^[a-f0-9-]{36}$/.test(team) || realpathSync(dir) !== dir || realpathSync(trees) !== trees ||
        JSON.stringify(readdirSync(trees)) !== JSON.stringify([id]) || cwd !== join(trees, id)) {
      throw new Error("Refusing to remove an unexpected guest directory.");
    }
    rmSync(dir, { recursive: true });
    if (lstatSync(dir, { throwIfNoEntry: false })) throw new Error("Guest cleanup failed.");
  } else if (mode === "publish") {
    const { file, before, contents } = input;
    if (!["contracts/events.json", "contracts/metrics.json"].includes(file) || regular(cwd, file) !== before) {
      throw new Error("Publisher input no longer matches the initial fixture.");
    }
    const tmp = join(cwd, randomUUID());
    writeFileSync(tmp, contents, { flag: "wx" });
    renameSync(tmp, join(cwd, file));
    if (regular(cwd, file) !== contents) throw new Error("Publication readback failed.");
  } else {
    evidence = inspect(cwd, input.files);
    evidence.withinScope &&= head === base;
  }
  process.stdout.write(JSON.stringify({ ...who, evidence }) + "\n");
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
