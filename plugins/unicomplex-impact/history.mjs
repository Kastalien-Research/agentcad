// Project-scoped local MCP and CLI. The Hub does not receive a transcript,
// a filesystem path or a database handle.
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { collector, coverage } from "./history/collect.mjs";
import { digest, openLog } from "./history/store.mjs";
import { homedir } from "node:os";
import { join } from "node:path";
import { codexHome } from "./history/native.mjs";
import { projectLocation } from "./project.mjs";

const require = createRequire(import.meta.url);
const available = project => Boolean(project.file && existsSync(project.file));

export function reader(cwd) {
  const initial = projectLocation(cwd);
  if (!available(initial)) return;
  const { read } = require("./dist/history/reader.cjs");
  return (op, input) => {
    const project = projectLocation(cwd);
    if (project.id !== initial.id || project.file !== initial.file) throw new Error("Reopen after an enrollment change.");
    const db = openLog(project, { readOnly: true });
    if (!db) throw new Error("Project event log unavailable.");
    try { return read(db, project.file, op, input); }
    finally { db.close(); }
  };
}

// Several native MCP processes can open together. One scans each client's
// log directories. A crashed owner loses its lease without a lock file.
export function follow(cwd) {
  const log = collector(cwd);
  const { db } = log;
  const owner = randomUUID();
  const profile = digest(JSON.stringify([codexHome(), process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")]));
  const lookup = db.prepare("SELECT * FROM event_watch WHERE profile=?");
  const acquire = db.prepare(`INSERT INTO event_watch VALUES(?,?,?,NULL,0)
    ON CONFLICT(profile) DO UPDATE SET owner=excluded.owner,heartbeat=excluded.heartbeat
    WHERE event_watch.owner=excluded.owner OR event_watch.heartbeat<?`);
  const heartbeat = db.prepare("UPDATE event_watch SET heartbeat=?,last_sync=?,failures=? WHERE profile=? AND owner=?");
  let timer, failures = 0, published = 0;
  function tick() {
    try {
      const now = Date.now();
      const lease = lookup.get(profile);
      if (lease?.owner !== owner && (lease?.heartbeat >= now - 20000 ||
          !acquire.run(profile, owner, now, now - 20000).changes)) return;
      log.sync({ tail: true });
      if (failures || now - published >= 5000) {
        published = Date.now();
        heartbeat.run(published, published, 0, profile, owner);
      }
      failures = 0;
    } catch {
      if (!failures++) console.error("Unicomplex event collection delayed. Inspect the enrollment and run history verify.");
      try { db.prepare("UPDATE event_watch SET failures=? WHERE profile=? AND owner=?").run(failures, profile, owner); }
      catch { /* Keep retrying even when SQLite is temporarily busy. */ }
    }
  }
  function stop() {
    if (!timer) return;
    clearInterval(timer);
    timer = undefined;
    try {
      if (lookup.get(profile)?.owner === owner) {
        try { if (existsSync(cwd)) log.sync(); }
        catch { console.error("Final event sync delayed. The next client will retry."); }
        db.prepare("DELETE FROM event_watch WHERE profile=? AND owner=?").run(profile, owner);
      }
    } finally { log.close(); }
  }
  timer = setInterval(tick, 1500);
  // Claude flushes its final bookkeeping after shutting down MCP. A short
  // drain after disconnect covers those writes without keeping the host open.
  let draining = false;
  function drain() {
    if (draining) return;
    draining = true;
    if (process.send) setTimeout(stop, 2000);
    else stop();
  }
  process.once("SIGTERM", drain);
  process.once("SIGINT", drain);
  if (process.send) process.once("disconnect", drain);
  tick();
  return stop;
}

// The native impact monitor also calls this for strict tool configurations
// that exclude the plugin's MCP servers. Both processes use the same lease.
export function startWatcher(cwd) {
  const p = projectLocation(cwd);
  if (!available(p)) return;
  openLog(p, { initialize: true }).close();
  const watcher = fork(new URL(import.meta.url), ["follow"], {
    cwd, detached: true, stdio: ["ignore", "ignore", "pipe", "ipc"], execArgv: ["--no-warnings"],
  });
  watcher.stderr.pipe(process.stderr, { end: false });
  watcher.unref();
  watcher.channel.unref();
  watcher.stderr.unref();
  return () => { if (watcher.connected) watcher.disconnect(); };
}

async function main(action, params) {
  const cwd = action === "follow" && params ? realpathSync(params) : process.cwd();
  const p = projectLocation(cwd);
  if (action === "serve") {
    const { serve } = require("./dist/history/reader.cjs");
    if (!available(p)) return serve();
    const stop = startWatcher(cwd);
    if (stop) process.stdin.once("end", stop);
    return serve(reader(cwd));
  }
  if (!available(p)) throw new Error("Run from an enrolled project.");
  if (action === "follow") return follow(cwd);
  if (action === "sync" || action === "verify") {
    const log = collector(cwd);
    try {
      const counts = log.sync({ verify: action === "verify" });
      console.log(JSON.stringify(counts));
      if (counts.some(c => !["saved", "archived"].includes(c.status))) process.exitCode = 2;
    } finally { log.close(); }
    return;
  }
  if (action === "status") {
    const db = openLog(p, { readOnly: true });
    try {
      const watchers = db.prepare("SELECT heartbeat,last_sync,failures FROM event_watch").all();
      console.log(JSON.stringify({ watchers, coverage: coverage(db) }));
    } finally { db.close(); }
    return;
  }
  const input = params === "-" ? readFileSync(0, "utf8") : params ?? "{}";
  console.log(JSON.stringify(reader(cwd)(action ?? "describe", JSON.parse(input))));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(...process.argv.slice(2)); }
  catch (error) {
    console.error("Unicomplex history:", error.message);
    process.exitCode = 1;
  }
}
