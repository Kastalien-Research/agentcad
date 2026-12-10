import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { connectHub } from "./hub.mjs";

const exec = promisify(execFile);
const require = createRequire(import.meta.url);
const defaultHub = "http://127.0.0.1:1731/mcp/modern";
const event = "impact_detected";

function openDatabase(file) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout = 500");
  return db;
}

function projectLocation(cwd) {
  const directory = realpathSync(cwd);
  let root = directory;
  try {
    const common = realpathSync(execFileSync("git", ["-C", directory, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
    root = basename(common) === ".git" ? dirname(common) : common;
  } catch {
    // A plain directory is also a valid project.
  }
  const state = process.env.AGENTCAD_STATE_DIR || join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "agentcad");
  const key = createHash("sha256").update(root).digest("hex");
  return { name: basename(root), file: join(state, key, "project.sqlite") };
}

export function enableProject(cwd, url = defaultHub, codexBin = "codex") {
  const { name, file } = projectLocation(cwd);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = openDatabase(file);
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS project (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        name TEXT NOT NULL, url TEXT NOT NULL, run_id TEXT NOT NULL, codex_bin TEXT NOT NULL,
        creator_id TEXT, workspace_id TEXT
      );
      CREATE TABLE IF NOT EXISTS sessions (
        host TEXT NOT NULL, session_id TEXT NOT NULL, agent_id TEXT NOT NULL, cursor TEXT,
        PRIMARY KEY (host, session_id)
      );
    `);
    db.prepare("INSERT OR IGNORE INTO project (id, name, url, run_id, codex_bin) VALUES (1, ?, ?, ?, ?)").run(name, url, randomUUID(), codexBin);
    const saved = db.prepare("SELECT url FROM project WHERE id = 1").get();
    if (saved.url !== url) throw new Error("This project is already connected to a different Hub.");
    db.prepare("UPDATE project SET codex_bin = ? WHERE id = 1").run(codexBin);
  } finally { db.close(); }
}

function openProject(cwd) {
  const { file } = projectLocation(cwd);
  if (!existsSync(file)) return;
  return openDatabase(file);
}

// Native clients start independently. SQLite releases this lock if a process exits.
async function transaction(db, operation) {
  const deadline = Date.now() + 120_000;
  for (;;) {
    try { db.exec("BEGIN IMMEDIATE"); break; }
    catch (error) {
      if (error.errcode !== 5 || Date.now() >= deadline) throw error;
      await delay(100);
    }
  }
  try {
    const result = await operation();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

const session = (db, host, id) => db.prepare("SELECT agent_id, cursor FROM sessions WHERE host = ? AND session_id = ?").get(host, id);

async function joinSession(db, host, id) {
  const project = db.prepare("SELECT * FROM project WHERE id = 1").get();
  const { hub, rpc } = connectHub(project.url);
  const command = key => ({ id: project.run_id + "-" + key, teamRunId: project.run_id });

  // Save the registering actor and creator before any workspace mutation.
  // A later startup can finish a partially created workspace with the original command.
  const agentId = await transaction(db, async () => {
    const saved = session(db, host, id);
    if (saved) return saved.agent_id;
    const name = (host === "claude" ? "Claude Code " : "Codex ") + id.slice(0, 8);
    const actor = await hub("register", { name, clientInfo: host });
    if (!actor?.agentId) throw new Error("Hub registration did not return an agent ID.");
    db.prepare("INSERT INTO sessions (host, session_id, agent_id) VALUES (?, ?, ?)").run(host, id, actor.agentId);
    db.prepare("UPDATE project SET creator_id = COALESCE(creator_id, ?) WHERE id = 1").run(actor.agentId);
    return actor.agentId;
  });

  return transaction(db, async () => {
    const { creator_id: creatorId, workspace_id: existing } = db.prepare("SELECT creator_id, workspace_id FROM project WHERE id = 1").get();
    let workspaceId = existing;
    if (!workspaceId) {
      const workspace = await hub("createWorkspace", {
        agentId: creatorId, backend: "celld", name: project.name, description: "AgentCAD project workspace", command: command("workspace"),
      });
      if (!workspace.workspaceId || workspace.coordination?.backend !== "celld") throw new Error("The Hub needs its celld backend for automatic handoffs.");
      workspaceId = workspace.workspaceId;
      db.prepare("UPDATE project SET workspace_id = ? WHERE id = 1").run(workspaceId);
    }
    if (!session(db, host, id).cursor) {
      const scope = { agentId, workspaceId };
      if (agentId !== creatorId) await hub("joinWorkspace", { ...scope, command: command("join-" + agentId) });
      // Establish the recipient's cursor before giving the model its assignment context.
      const first = await rpc("events/poll", { name: event, arguments: scope, cursor: null });
      if (!first.cursor || first.truncated || first.hasMore || first.events?.length !== 0) throw new Error("Invalid initial impact cursor.");
      db.prepare("UPDATE sessions SET cursor = ? WHERE host = ? AND session_id = ?").run(first.cursor, host, id);
    }
    return { workspaceId, agentId, teamRunId: project.run_id };
  });
}

export async function sessionStart(host, input) {
  if (explicitBinding(host) || input.agent_id || input.agent_type) return;
  const db = openProject(input.cwd);
  if (!db) return;
  try {
    if (!input.session_id) throw new Error("The host did not provide its session ID.");
    const actor = await joinSession(db, host, input.session_id);
    const context = `AgentCAD has joined this project for you. Your workspaceId is ${actor.workspaceId} and your agentId is ${actor.agentId}. Use the AgentCAD Hub MCP tools for this workspace. For each assigned task, create or claim its problem and declare your read/write scopes, contract references or assumptions with a future leaseUntil. Supply command.teamRunId ${actor.teamRunId} and a fresh command.id for each logical mutation. Reuse that ID for a retry. Report relevant changes with recordWorkChange. When you receive an impactId, find it with listImpacts, read its change via readWorkspaceEvents, discuss it in the target problem's channel and acknowledgeImpact. Record a further work change if your response affects another task.`;
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } }));
  } finally { db.close(); }
}

function explicitBinding(host) {
  return host === "codex" ? process.env.AGENTCAD_CODEX_BINDING : process.env.AGENTCAD_CLAUDE_BINDING;
}

export async function watchSession(host, input) {
  if (input.agent_id || input.agent_type) return;
  const db = openProject(input.cwd);
  if (!db) return;
  try {
    const id = input.session_id;
    if (!id) throw new Error("The host did not provide its session ID to the impact watcher.");
    const project = db.prepare("SELECT url, codex_bin FROM project WHERE id = 1").get();
    const { rpc } = connectHub(project.url);
    const deadline = Date.now() + 120_000;
    let actor;
    while (!(actor = session(db, host, id))?.cursor) {
      if (Date.now() >= deadline) throw new Error("Session enrollment did not finish. Check that the Hub and celld are running.");
      await delay(250);
    }
    const { workspace_id: workspaceId } = db.prepare("SELECT workspace_id FROM project WHERE id = 1").get();
    const scope = { workspaceId, agentId: actor.agent_id };
    for (;;) {
      const cursor = session(db, host, id).cursor;
      let page;
      try { page = await rpc("events/poll", { name: event, arguments: scope, cursor, maxEvents: 1 }); }
      catch (error) {
        if (!error.retryable && error.name !== "TimeoutError" && !(error instanceof TypeError && error.cause)) throw error;
        await delay(2000);
        continue;
      }
      if (!Array.isArray(page.events) || !page.cursor || page.truncated || (page.events.length && page.cursor === cursor)) {
        throw new Error("Invalid impact event page. The saved cursor was retained.");
      }
      if (page.cursor !== cursor) await transaction(db, async () => {
        // A resumed host can briefly have two watchers. Only one consumes this page.
        if (session(db, host, id).cursor !== cursor) return;
        for (const occurrence of page.events) {
          const impactId = occurrence.data?.impactId;
          if (occurrence.name !== event || !occurrence.eventId || typeof impactId !== "string" || !impactId.trim()) {
            throw new Error("Invalid impact occurrence.");
          }
          const notice = JSON.stringify({ impactId });
          if (host === "claude") {
            await new Promise((resolve, reject) => process.stdout.write(notice + "\n", error => error ? reject(error) : resolve()));
          } else {
            await exec(process.env.CODEX_BIN || project.codex_bin, ["queue", "--thread", id, "--message", notice], { timeout: 30_000 });
          }
        }
        db.prepare("UPDATE sessions SET cursor = ? WHERE host = ? AND session_id = ?").run(page.cursor, host, id);
      });
      if (!page.hasMore) await delay(Math.min(30_000, Math.max(250, page.nextPollMs || 1000)));
    }
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [action, arg, codexBin] = process.argv.slice(2);
    if (action === "enable") enableProject(arg || process.cwd(), defaultHub, codexBin);
    else if (action === "join" && ["claude", "codex"].includes(arg)) {
      if (!explicitBinding(arg)) await sessionStart(arg, JSON.parse(readFileSync(0, "utf8")));
    } else throw new Error("Use enable <project-directory> or join codex|claude.");
  } catch (error) {
    console.error("AgentCAD:", error.message);
    process.exitCode = 1;
  }
}
