import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { zstdCompressSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { enableProject, projectLocation, sessionStart } from "../plugins/unicomplex-impact/project.mjs";
import { guestHistory } from "./workers/guest-history.mjs";
import { workerHistory } from "./workers/worker-history.mjs";
import { reader } from "../plugins/unicomplex-impact/history.mjs";
import { collector } from "../plugins/unicomplex-impact/history/collect.mjs";
import { cursor, digest, lineSink, openLog } from "../plugins/unicomplex-impact/history/store.mjs";

const plugin = join(import.meta.dirname, "../plugins/unicomplex-impact");
const json = value => JSON.stringify(value) + "\n";
const read = file => JSON.parse(readFileSync(file, "utf8"));
const put = (file, data) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
  return file;
};

function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "uc history-")));
  const cwd = join(base, "tree");
  const env = { UNICOMPLEX_STATE_DIR: join(base, "state"), CODEX_HOME: join(base, "codex"), CLAUDE_CONFIG_DIR: join(base, "claude") };
  const original = { ...process.env };
  Object.assign(process.env, env);
  const cleanup = [];
  t.after(async () => {
    for (const f of cleanup) await f();
    for (const key of [...Object.keys(env), "UNICOMPLEX_CODEX_BINDING", "UNICOMPLEX_CLAUDE_BINDING"]) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    rmSync(base, { recursive: true, force: true });
  });
  execFileSync("git", ["init", "-q", cwd]);
  enableProject(cwd);
  const p = projectLocation(cwd);
  const open = () => {
    const c = collector(cwd);
    cleanup.push(() => c.close());
    return c;
  };
  const rollout = (id, payload = "", where = cwd, parent) => put(join(env.CODEX_HOME, "sessions", "2026", "12", "01",
    "rollout-t-" + id + ".jsonl"), json({ type: "session_meta", timestamp: "2026-01-01T00:00:00Z",
      payload: { id, cwd: where, source: parent ? { subagent: { thread_spawn: { parent_thread_id: parent } } } : "cli" } }) + payload);
  const folder = join(env.CLAUDE_CONFIG_DIR, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  return { env, p, cwd, base, rollout, folder, open, cleanup };
}

function exact(run, stream, extra = {}) {
  const chunks = [];
  let input = { stream, ...extra };
  do {
    const { records, next } = run("sessions_read", input);
    assert.ok(records.length);
    chunks.push(...records.map(r => Buffer.from(r.raw, r.encoding)));
    input = next;
  } while (input);
  return Buffer.concat(chunks);
}

test("reconcile Codex, Claude, linked worktrees, both child formats and a moved archive, preserving every byte", async t => {
  const { env, p, cwd, base, rollout, folder, open } = fixture(t);
  const codex = randomUUID(), claude = randomUUID(), kid = randomUUID(), unrelated = randomUUID();
  const tree = join(base, "linked");
  execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=f@example.invalid", "commit", "-qm", "first", "--allow-empty"], { cwd });
  execFileSync("git", ["worktree", "add", "-q", "--detach", tree], { cwd });
  const c = open();
  c.db.prepare("INSERT INTO sessions VALUES('codex',?,'known actor','unchanged')").run(codex);
  const input = json({ type: "event_msg", payload: { type: "task_started", turn_id: "t" } }) +
    json({ type: "response_item", payload: { type: "function_call", call_id: "u", arguments: "args" } }) +
    json({ type: "response_item", payload: { type: "function_call_output", call_id: "u", output: "failed" } }) +
    json({ type: "compacted", payload: { opaque: "untouched" } }) + ' { "future": true }\r\n'.repeat(2) + "malformed\n";
  const parentFile = rollout(codex, input);
  const childFile = rollout(kid, json({ type: "world_state" }), base, codex);
  rollout(unrelated, json({ type: "notours" }), base);
  const sibling = randomUUID();
  rollout(sibling, "", tree);
  const claudeFile = put(join(folder, claude + ".jsonl"), json({ type: "mode" }) +
    json({ type: "user", cwd, sessionId: claude, message: { content: "question" } }));
  const side = put(join(folder, claude, "subagents", "agent-kid.jsonl"),
    json({ type: "assistant", sessionId: claude, cwd, agentId: "kid", message: { content: "verbatim" } }));
  await sessionStart("claude", { session_id: claude, cwd, agent_id: "kid" });
  process.env.UNICOMPLEX_CODEX_BINDING = "explicit";
  await sessionStart("codex", { session_id: sibling, cwd: tree });
  c.sync();
  c.sync({ verify: true });
  const run = reader(tree);
  const streams = run("sessions_list", {}).sessions;
  assert.equal(streams.length, 5);
  assert.equal(streams.find(s => s.session_id === kid).parent_stream, "codex:" + codex);
  assert.equal(streams.find(s => s.session_id === codex).agent_id, "known actor");
  assert.equal(streams.find(s => s.child_id === "kid").parent_stream, "claude:" + claude);
  assert.equal(streams.some(s => s.session_id === unrelated), false);
  for (const [stream, file] of [["codex:" + codex, parentFile], ["codex:" + kid, childFile],
    ["claude:" + claude, claudeFile], ["claude:" + claude + ":kid", side]]) {
    assert.deepEqual(exact(run, stream), readFileSync(file));
  }
  assert.equal(c.db.prepare("SELECT count(*) AS n FROM events WHERE type='invalid_json'").get().n, 1);
  assert.equal(c.db.prepare("SELECT cursor FROM sessions").get().cursor, "unchanged");
  assert.equal(projectLocation(tree).file, p.file);
  const archive = join(env.CODEX_HOME, "archived_sessions");
  mkdirSync(archive);
  renameSync(childFile, join(archive, childFile.split("/").at(-1)));
  assert.equal(c.sync().find(v => v.host === "codex").streams, 3);
  assert.equal(run("sessions_list", { host: "codex", before: "2025" }).sessions.length, 0);
  assert.equal(run("sessions_list", { host: "codex", after: "2025" }).sessions.length, 3);
});

test("compressed and renamed sessions and a parentless grandchild can be recovered in native order", t => {
  const { p, base, cwd, env, rollout, folder } = fixture(t);
  const prior = join(base, "original");
  const legacy = join(env.UNICOMPLEX_STATE_DIR, digest(prior));
  mkdirSync(legacy, { mode: 0o700 });
  const file = join(legacy, "project.sqlite");
  renameSync(p.file, file);
  put(join(dirname(p.file), "existing.json"), JSON.stringify({ file }));
  const id = randomUUID(), grandchild = randomUUID(), middle = randomUUID();
  const old = rollout(id, json({ type: "recovered" }), prior);
  const original = readFileSync(old);
  put(old + ".zst", zstdCompressSync(original));
  rmSync(old);
  const current = rollout(grandchild, json({ type: "descendant" }), base, middle);
  const index = new DatabaseSync(join(env.CODEX_HOME, "state_5.sqlite"));
  index.exec("CREATE TABLE threads(id,cwd); CREATE TABLE thread_spawn_edges(parent_thread_id,child_thread_id);");
  index.prepare("INSERT INTO threads VALUES(?,?)").run(id, prior);
  index.prepare("INSERT INTO thread_spawn_edges VALUES(?,?)").run(id, middle);
  index.close();
  const claude = randomUUID();
  put(join(folder, claude + ".jsonl"), json({ type: "user", sessionId: claude, cwd }));
  const side = put(join(folder, claude, "subagents", "agent-outside.jsonl"),
    json({ type: "assistant", sessionId: claude, agentId: "outside", cwd: base }));
  const c = collector(cwd);
  try {
    c.sync({ verify: true });
    const run = reader(cwd);
    assert.deepEqual(exact(run, "codex:" + id), original);
    assert.deepEqual(exact(run, "codex:" + grandchild), readFileSync(current));
    assert.deepEqual(exact(run, "claude:" + claude + ":outside"), readFileSync(side));
    const foreign = randomUUID();
    mkdirSync(prior);
    rollout(foreign, json({ type: "foreign" }), prior);
    c.sync();
    assert.equal(run("sessions_list", {}).sessions.some(s => s.session_id === foreign), false);
  } finally { c.close(); }
});

test("recover linked worktrees after a legacy root rename only with both Git links and the original path digest", t => {
  const { p, base, cwd, env, rollout, cleanup } = fixture(t);
  const tree = join(base, "linked"), moved = join(base, "renamed");
  execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=f@example.invalid", "commit", "-qm", "first", "--allow-empty"], { cwd });
  execFileSync("git", ["worktree", "add", "-q", "--detach", tree], { cwd });
  const legacy = join(env.UNICOMPLEX_STATE_DIR, digest(cwd), "project.sqlite");
  mkdirSync(dirname(legacy));
  renameSync(p.file, legacy);
  put(join(dirname(p.file), "existing.json"), JSON.stringify({ file: legacy }));
  renameSync(cwd, moved);
  const link = join(tree, ".git"), original = readFileSync(link, "utf8");
  assert.equal(projectLocation(tree).id, undefined);
  const src = join(tree, "src");
  mkdirSync(src);
  const nested = join(tree, "nested");
  execFileSync("git", ["init", "-q", nested]);
  const a = randomUUID(), b = randomUUID();
  const first = rollout(a, json({ type: "former" }), tree);
  const second = rollout(b, json({ type: "below" }), src);
  rollout(randomUUID(), "", nested);
  const c = collector(moved);
  cleanup.push(() => c.close());
  put(link, original.replace(cwd, join(base, "unrelated")));
  assert.deepEqual(c.sync(), []);
  put(link, original.replace(/linked\s*$/, "other\n"));
  assert.deepEqual(c.sync(), []);
  put(link, original);
  assert.equal(c.sync({ verify: true })[0]?.streams, 2);
  assert.deepEqual(exact(reader(moved), "codex:" + a), readFileSync(first));
  assert.deepEqual(exact(reader(moved), "codex:" + b), readFileSync(second));
  assert.equal(readFileSync(link, "utf8"), original);
  mkdirSync(cwd);
  rollout(randomUUID(), "", tree);
  assert.equal(c.sync()[0].streams, 2);
});

test("discover unregistered Claude sessions under a worktree without importing lookalike paths or nested repositories", t => {
  const { cwd, base, env, open, cleanup } = fixture(t);
  const childDir = join(cwd, "src", "some module");
  const sibling = join(base, "tree-src-some-module");
  const nested = join(cwd, "other");
  mkdirSync(childDir, { recursive: true });
  mkdirSync(sibling);
  execFileSync("git", ["init", "-q", nested]);
  enableProject(nested);
  function log(dir) {
    const id = randomUUID();
    const folder = join(env.CLAUDE_CONFIG_DIR, "projects", dir.replace(/[^a-zA-Z0-9]/g, "-"));
    const file = put(join(folder, id + ".jsonl"), json({ type: "mode" }) +
      json({ type: "user", cwd: dir, sessionId: id, message: { content: "historical" } }));
    return { id, file, folder };
  }
  const root = log(cwd), child = log(childDir);
  assert.equal(log(sibling).folder, child.folder);
  const peer = log(nested);
  const peerSide = put(join(peer.folder, peer.id, "subagents", "agent-peer.jsonl"),
    json({ type: "assistant", sessionId: peer.id, agentId: "peer", cwd }));
  const side = put(join(child.folder, child.id, "subagents", "agent-kid.jsonl"),
    json({ type: "assistant", sessionId: child.id, agentId: "kid" }));
  const c = open();
  const coverage = c.sync({ verify: true });
  assert.equal(coverage.length, 1);
  assert.equal(coverage[0].streams, 3);
  const run = reader(cwd);
  assert.deepEqual(exact(run, "claude:" + root.id), readFileSync(root.file));
  assert.deepEqual(exact(run, "claude:" + child.id), readFileSync(child.file));
  assert.deepEqual(exact(run, "claude:" + child.id + ":kid"), readFileSync(side));
  const other = collector(nested);
  cleanup.push(() => other.close());
  assert.equal(other.sync({ verify: true })[0].streams, 2);
  assert.deepEqual(exact(reader(nested), "claude:" + peer.id + ":peer"), readFileSync(peerSide));
});

test("independent enrollments keep child logs out of the parent's project", t => {
  const { cwd, base, rollout, open, cleanup } = fixture(t);
  const other = join(base, "other");
  mkdirSync(other);
  enableProject(other);
  const parent = randomUUID(), child = randomUUID();
  rollout(parent);
  rollout(child, json({ type: "elsewhere" }), other, parent);
  open().sync();
  const peer = collector(other);
  cleanup.push(() => peer.close());
  peer.sync();
  assert.deepEqual(reader(cwd)("sessions_list", {}).sessions.map(s => s.session_id), [parent]);
  assert.deepEqual(reader(other)("sessions_list", {}).sessions.map(s => s.session_id), [child]);
});

test("atomic replay, concurrent writers, partial UTF-8, malformed bytes, restart, replacement and truncation", t => {
  const { cwd, rollout, open } = fixture(t);
  const id = randomUUID(), stream = "codex:" + id;
  const file = rollout(id);
  const a = open(), b = open();
  a.sync();
  const previous = cursor(a.db, stream);
  const line = Buffer.from(json({ type: "future", payload: "🌲" }));
  appendFileSync(file, line.subarray(0, -4));
  assert.equal(b.sync()[0].status, "partial");
  assert.equal(cursor(a.db, stream).seq, 1);
  appendFileSync(file, line.subarray(-4));
  const first = lineSink(a.db, stream, previous.end), second = lineSink(b.db, stream, previous.end);
  first.push(line);
  second.push(line);
  assert.equal(first.added, 1);
  assert.equal(second.added, 0);
  assert.throws(() => lineSink(b.db, stream, previous.end).push(Buffer.from("changed\n")));
  appendFileSync(file, Buffer.from([0xff, 0, 10]));
  const restarted = open();
  assert.equal(restarted.sync({ verify: true })[0].events, 3);
  const original = readFileSync(file);
  const run = reader(cwd);
  assert.deepEqual(exact(run, stream), original);
  const saved = a.db.prepare("SELECT * FROM events WHERE seq=2").get();
  assert.equal(saved.sha256, digest(line));
  for (const sql of ["UPDATE events SET raw='bad'", "DELETE FROM events",
    "INSERT OR REPLACE INTO events SELECT * FROM events WHERE seq=1"]) assert.throws(() => a.db.exec(sql));
  const forged = Buffer.from(original);
  forged[10] ^= 1;
  writeFileSync(file, forged);
  assert.equal(restarted.sync({ verify: true })[0].status, "changed");
  writeFileSync(file, "short\n");
  assert.equal(a.sync()[0].status, "shortened");
  assert.deepEqual(exact(run, stream), original);
  writeFileSync(file, original);
  assert.equal(a.sync({ verify: true })[0].status, "saved");
});

test("a single event over 4 MiB, more than 2,000 events, FTS, SQL isolation and exact continuation", t => {
  const { cwd, rollout, open } = fixture(t);
  const id = randomUUID(), stream = "codex:" + id;
  const large = json({ type: "tool", payload: { text: "🎻".repeat(1050000) + " distinctsuffix" } });
  rollout(id, json({ type: "response_item", payload: { role: "user", type: "message" } }).repeat(2100) + large);
  const c = open();
  assert.equal(c.sync({ verify: true })[0].events, 2102);
  const run = reader(cwd);
  const query = (sql, values = []) => run("sessions_query", { sql, values }).rows;
  assert.equal(query("SELECT count(*) AS n FROM events LIMIT 1")[0].n, 2102);
  assert.equal(query("SELECT event_count FROM sessions LIMIT 1")[0].event_count, 2102);
  assert.equal(query("SELECT count(*) AS n FROM turns")[0].n, 1);
  assert.equal(query("SELECT json_extract(raw, ?) AS who FROM events WHERE seq=? LIMIT 1", ["$.payload.role", 2])[0].who, "user");
  assert.equal(query("SELECT count(*) AS n FROM events AS e JOIN sessions AS s ON e.stream=s.stream WHERE e.type LIKE ?", ["res%"])[0].n, 2100);
  assert.equal(run("sessions_search", { query: "distinctsuffix" }).matches[0].seq, 2102);
  assert.equal(run("sessions_search", { query: "message", limit: 1 }).nextOffset, 1);
  assert.ok(exact(run, stream, { fromSeq: 2102, toSeq: 2102 }).equals(Buffer.from(large)));
  for (const sql of ["DELETE FROM events", "SELECT * FROM project", "SELECT cursor FROM sessions",
    "SELECT * FROM sqlite_schema", "ATTACH DATABASE ?", "PRAGMA writable_schema", "SELECT * FROM events; DELETE FROM events",
    "SELECT load_extension(?) FROM events", "SELECT * FROM event_sources", "SELECT * FROM events WHERE seq=1 OR 1=1"]) {
    assert.throws(() => query(sql));
  }
  assert.equal(query("SELECT count(*) AS n FROM events")[0].n, 2102);
});

test("unenrolled checkouts, copied UUIDs, symlinks, misplaced sessions and missing files cannot silently become history", t => {
  const { cwd, base, p, env, rollout, open } = fixture(t);
  const other = join(base, "other");
  execFileSync("git", ["init", "-q", other]);
  assert.equal(reader(other), undefined);
  assert.equal(existsSync(projectLocation(other).marker), false);
  put(projectLocation(other).marker, p.id);
  assert.throws(() => collector(other));
  assert.throws(() => reader(other)("describe", {}));
  const db = openLog(p);
  const id = randomUUID();
  db.prepare("INSERT INTO sessions VALUES('codex',?,'actor','known')").run(id);
  db.close();
  const foreign = rollout(randomUUID(), json({ type: "forbidden" }), other);
  symlinkSync(foreign, join(dirname(foreign), "rollout-t-" + id + ".jsonl"));
  const c = open();
  assert.equal(c.sync()[0].status, "missing");
  assert.equal(c.db.prepare("SELECT count(*) AS n FROM events").get().n, 0);
  assert.throws(() => reader(cwd)("sessions_read", { stream: "codex:" + id }));
  assert.equal(existsSync(join(env.UNICOMPLEX_STATE_DIR, p.id, "project.sqlite")), true);
});

for (const client of ["codex", "claude"]) {
  test(client + " managed frames are bound to the host, survive interruption and replay, and require a matching receipt", async t => {
    const { p, cwd, base, folder, rollout } = fixture(t);
    const session = randomUUID();
    const worker = { id: randomUUID(), client, cwd, session, agentId: randomUUID(),
      teamRunId: p.id, workspaceId: "test-workspace", started: true };
    const db = openLog(p);
    db.prepare("UPDATE project SET workspace_id=?").run(worker.workspaceId);
    const huge = json({ type: "output", content: "☀".repeat(280000) });
    const file = client === "codex" ? rollout(session, huge) :
      put(join(folder, session + ".jsonl"), json({ type: "user", sessionId: session, cwd }) + huge);
    const frames = [];
    await guestHistory(client, cwd, session, frame => { frames.push(frame); return true; })();
    assert.ok(frames.length >= 4);
    assert.ok(frames.every(f => JSON.stringify(f).length < 2100000 && !Object.hasOwn(f, "path")));
    assert.throws(() => workerHistory({ ...worker, teamRunId: randomUUID() }));
    assert.throws(() => workerHistory({ ...worker, workspaceId: "other" }));
    await assert.rejects(guestHistory(client, base, session, () => true)());
    const interrupted = workerHistory(worker);
    assert.throws(() => interrupted.accept(frames[0]));
    interrupted.bind();
    assert.throws(() => interrupted.accept({ ...frames[0], session: randomUUID() }));
    assert.throws(() => interrupted.accept({ ...frames[0], project: "other" }));
    assert.throws(() => interrupted.accept(frames[1]));
    interrupted.accept(frames[0]);
    assert.throws(() => interrupted.requireComplete());
    interrupted.close();
    const status = () => db.prepare("SELECT * FROM event_sessions WHERE worker_id=?").get(worker.id);
    assert.equal(status().status, "interrupted");
    assert.equal(status().event_count, 1);
    const incomplete = workerHistory(worker);
    incomplete.bind();
    for (const frame of frames.slice(0, -1)) incomplete.accept(frame);
    assert.throws(() => incomplete.accept({ ...frames.at(-1), sha256: "0".repeat(64) }));
    incomplete.close();
    assert.equal(status().status, "interrupted");
    appendFileSync(file, json({ type: "resumed" }));
    const receiver = workerHistory(worker);
    receiver.bind();
    await guestHistory(client, cwd, session, frame => { receiver.accept(frame); return true; })();
    receiver.requireComplete();
    assert.throws(() => receiver.accept(frames[0]));
    receiver.close();
    assert.equal(status().event_count, 3);
    assert.equal(status().status, "saved");
    assert.equal(status().agent_id, worker.agentId);
    assert.deepEqual(exact(reader(cwd), status().stream), readFileSync(file));
    db.close();
  });
}

async function mcp(cleanup, cwd, env, codex) {
  const config = read(join(plugin, codex ? "dist/codex-mcp.json" : ".mcp.json")).mcpServers["unicomplex-history"];
  const transport = new StdioClientTransport({ command: process.execPath, cwd,
    args: config.args.map(a => a.replace("${CLAUDE_PLUGIN_ROOT}", plugin)), env: { ...getDefaultEnvironment(), ...env } });
  const client = new Client({ name: "history-test", version: "1" });
  await client.connect(transport);
  cleanup.push(() => client.close());
  return client;
}

test("a normal plugin connection captures newly appended records without a prompt hook or explicit save", async t => {
  const { env, p, cwd, rollout, cleanup } = fixture(t);
  const id = randomUUID();
  const file = rollout(id);
  const a = await mcp(cleanup, cwd, env, true);
  assert.deepEqual((await a.listTools()).tools.map(t => t.name).sort(),
    ["describe", "sessions_list", "sessions_query", "sessions_read", "sessions_search"]);
  const call = async (client, name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, result.content[0]?.text);
    return result.structuredContent;
  };
  const db = new DatabaseSync(p.file, { readOnly: true });
  cleanup.push(() => db.close());
  const count = () => db.prepare("SELECT count(*) AS n FROM events").get().n;
  for (let i = 0; i < 120 && !count(); i++) await delay(50);
  assert.equal(count(), 1);
  appendFileSync(file, json({ type: "event_msg", payload: { type: "tool_error", msg: "lighthouse" } }));
  for (let i = 0; i < 120 && count() < 2; i++) await delay(50);
  assert.equal(count(), 2);
  const b = await mcp(cleanup, cwd, env, false);
  const hit = (await call(b, "sessions_search", { query: "lighthouse" })).matches[0];
  assert.equal(hit.seq, 2);
  assert.equal(hit.stream, "codex:" + id);
  assert.equal((await call(b, "sessions_read", { stream: hit.stream, fromSeq: 2 })).records[0].type, "event_msg");
  assert.equal((await call(b, "sessions_query", { sql: "SELECT count(*) AS n FROM events" })).rows[0].n, 2);
  assert.equal((await call(b, "sessions_list", {})).sessions[0].event_count, 2);
  assert.equal((await call(b, "describe", {})).coverage[0].events, 2);
});
