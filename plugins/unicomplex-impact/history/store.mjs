// The archive lives in the enrollment database. The immutable rows are the
// checkpoint. Losing a watcher or a mutable status row cannot skip a record.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isUtf8 } from "node:buffer";

export const digest = bytes => createHash("sha256").update(bytes).digest("hex");
export const streamKey = (host, session, child) => [host, session, child].filter(Boolean).join(":");

const schema = `
  CREATE TABLE IF NOT EXISTS event_origin (
    id INTEGER PRIMARY KEY CHECK(id=1), project_id TEXT NOT NULL, directory_id TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS event_watch (
    profile TEXT PRIMARY KEY, owner TEXT NOT NULL, heartbeat INTEGER NOT NULL, last_sync INTEGER, failures INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS event_sources (
    stream TEXT PRIMARY KEY, host TEXT NOT NULL, session_id TEXT NOT NULL,
    parent_stream TEXT, child_id TEXT, worker_id TEXT, actor TEXT,
    status TEXT NOT NULL DEFAULT 'waiting', observed_bytes INTEGER, checked_at TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS events (
    event_id INTEGER PRIMARY KEY, stream TEXT NOT NULL REFERENCES event_sources(stream),
    seq INTEGER NOT NULL, byte_offset INTEGER NOT NULL, bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL, ts TEXT, type TEXT NOT NULL, subtype TEXT, role TEXT,
    turn_seq INTEGER NOT NULL, turn_id TEXT, call_id TEXT, raw ANY NOT NULL,
    UNIQUE(stream,seq), UNIQUE(stream,byte_offset),
    CHECK (bytes > 0 AND bytes = length(CAST(raw AS BLOB)))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS events_kind ON events(type,subtype);
  CREATE INDEX IF NOT EXISTS events_time ON events(ts);
  CREATE INDEX IF NOT EXISTS events_call ON events(call_id) WHERE call_id IS NOT NULL;
  CREATE VIRTUAL TABLE IF NOT EXISTS event_fts USING fts5(raw,content='events',content_rowid='event_id');
  CREATE TRIGGER IF NOT EXISTS events_append BEFORE INSERT ON events BEGIN
    SELECT RAISE(ABORT,'Non-contiguous or duplicate event') WHERE
      EXISTS(SELECT 1 FROM events WHERE event_id=NEW.event_id) OR
      NEW.seq != COALESCE((SELECT seq+1 FROM events WHERE stream=NEW.stream ORDER BY seq DESC LIMIT 1),1) OR
      NEW.byte_offset != COALESCE((SELECT byte_offset+bytes FROM events WHERE stream=NEW.stream ORDER BY seq DESC LIMIT 1),0);
  END;
  CREATE TRIGGER IF NOT EXISTS events_index AFTER INSERT ON events BEGIN
    INSERT INTO event_fts(rowid,raw) VALUES(NEW.event_id,NEW.raw);
  END;
  CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events BEGIN
    SELECT RAISE(ABORT,'Immutable project events');
  END;
  CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events BEGIN
    SELECT RAISE(ABORT,'Immutable project events');
  END;
  CREATE VIEW IF NOT EXISTS event_sessions AS
    SELECT s.stream,s.host,s.session_id,s.parent_stream,s.child_id,s.worker_id,
      coalesce(s.actor,a.agent_id) AS agent_id,s.status,s.observed_bytes,s.checked_at,
      coalesce(last.seq,0) AS event_count,coalesce(last.turn_seq,0) AS turn_count,
      coalesce(last.byte_offset+last.bytes,0) AS saved_bytes,
      (SELECT ts FROM events WHERE stream=s.stream AND ts IS NOT NULL ORDER BY seq LIMIT 1) AS started_at,
      (SELECT ts FROM events WHERE stream=s.stream AND ts IS NOT NULL ORDER BY seq DESC LIMIT 1) AS ended_at
    FROM event_sources s LEFT JOIN sessions a ON s.host=a.host AND a.session_id=s.session_id AND s.child_id IS NULL
    LEFT JOIN events last ON last.event_id=(SELECT event_id FROM events WHERE stream=s.stream ORDER BY seq DESC LIMIT 1);
  CREATE VIEW IF NOT EXISTS event_turns AS
    SELECT stream,turn_seq,min(seq) AS first_seq,max(seq) AS last_seq,count(*) AS event_count,
      min(ts) AS started_at,max(ts) AS ended_at FROM events GROUP BY stream,turn_seq;
`;

function transaction(db, run) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

// Bind the private archive to the common Git directory, not a path provided
// by an MCP argument or a UUID copied into a different checkout.
export function openLog(project, { readOnly = false, initialize = false, attach = false } = {}) {
  if (!project.file || !existsSync(project.file)) return;
  const info = lstatSync(project.file);
  if (!info.isFile() || info.nlink !== 1 ||
      (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) && (statSync(dirname(project.file)).mode & 0o077)))) {
    throw new Error("The enrolled database must be private to this account.");
  }
  const dir = statSync(project.directory);
  const identity = dir.dev + ":" + dir.ino;
  const db = new DatabaseSync(project.file, { readOnly, allowExtension: false });
  try {
    db.exec("PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON");
    const enrollment = db.prepare("SELECT run_id FROM project WHERE id=1").get();
    if (!project.id || enrollment?.run_id !== project.id) throw new Error("Project enrollment mismatch.");
    if (initialize && (info.mode & 0o077)) chmodSync(project.file, 0o600);
    if (initialize && !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='event_origin'").get()) {
      transaction(db, () => {
        db.exec(schema);
        db.prepare("INSERT OR IGNORE INTO event_origin VALUES(1,?,?)").run(project.id, identity);
      });
    }
    // Only an explicit enrollment attachment may move the trust boundary
    // to a different Git common directory (e.g. after restoring a checkout).
    if (attach) db.prepare("UPDATE event_origin SET directory_id=? WHERE id=1 AND project_id=?").run(identity, project.id);
    const origin = db.prepare("SELECT * FROM event_origin WHERE id=1").get();
    if (origin?.project_id !== project.id || origin.directory_id !== identity) throw new Error("Project event log binding mismatch.");
    if (readOnly) db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF");
    return db;
  } catch (error) { db.close(); throw error; }
}

export function expectSource(db, { stream, host, session, parent, child, worker, actor }) {
  db.prepare(`INSERT INTO event_sources(stream,host,session_id,parent_stream,child_id,worker_id,actor)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(stream) DO UPDATE SET
      parent_stream=coalesce(parent_stream,excluded.parent_stream),actor=coalesce(actor,excluded.actor)
    WHERE parent_stream IS NULL AND excluded.parent_stream IS NOT NULL OR actor IS NULL AND excluded.actor IS NOT NULL`)
    .run(stream, host, session, parent ?? null, child ?? null, worker ?? null, actor ?? null);
}

export function mark(db, stream, status, size = null) {
  db.prepare(`UPDATE event_sources SET status=?, observed_bytes=?,checked_at=?
    WHERE stream=? AND (status!=? OR observed_bytes IS NOT ? OR checked_at IS NULL)`)
    .run(status, size, new Date().toISOString(), stream, status, size);
}

export function cursor(db, stream) {
  return db.prepare(`SELECT seq, byte_offset, bytes, byte_offset+bytes AS end, sha256, turn_seq, turn_id
    FROM events WHERE stream=? ORDER BY seq DESC LIMIT 1`).get(stream)
    ?? { seq: 0, end: 0, turn_seq: 0, turn_id: null };
}

const string = value => typeof value === "string" && !value.includes("\0") ? value : null;

function decode(bytes) {
  const raw = isUtf8(bytes) && !bytes.includes(0) ? bytes.toString("utf8") : bytes;
  let event;
  try { if (typeof raw === "string") event = JSON.parse(raw); } catch { /* Keep invalid lines intact. */ }
  const body = event?.payload ?? event?.message;
  const type = string(event?.type) ?? (event === undefined ? "invalid_json" : "unknown");
  const subtype = string(event?.subtype ?? body?.type);
  const role = string(body?.role ?? event?.role) ?? (["assistant", "user"].includes(type) ? type : null);
  const ts = string(event?.timestamp ?? event?.ts);
  const call = string(body?.call_id ?? event?.toolUseID ?? body?.content?.[0]?.id ?? body?.content?.[0]?.tool_use_id);
  const turn = string(event?.turn_id ?? body?.turn_id);
  const starts = type === "event_msg" && subtype === "task_started" ||
    type === "user" && !event?.isMeta && !event?.toolUseResult && body?.content?.[0]?.type !== "tool_result";
  return { raw, type, subtype, role, ts, call, turn, starts, bytes: bytes.length, hash: digest(bytes) };
}

// A line's identity is its position within a native stream. Equal content
// at two positions is two events. Concurrent replays must agree byte for byte.
export function append(db, stream, offset, lines) {
  const records = lines.map(decode);
  return transaction(db, () => {
    const last = cursor(db, stream);
    const prior = db.prepare("SELECT sha256 FROM events WHERE stream=? AND byte_offset=?");
    const insert = db.prepare(`INSERT INTO events(stream,seq,byte_offset,bytes,sha256,ts,type,subtype,role,turn_seq,turn_id,call_id,raw)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    let added = 0;
    for (const r of records) {
      if (offset < last.end) {
        if (prior.get(stream, offset)?.sha256 !== r.hash) throw new Error("Event prefix changed.");
      } else {
        if (offset !== last.end) throw new Error("Non-contiguous event input.");
        if (r.starts || r.turn && r.turn !== last.turn_id) {
          last.turn_seq++;
          last.turn_id = r.turn;
        }
        insert.run(stream, ++last.seq, offset, r.bytes, r.hash, r.ts, r.type, r.subtype, r.role,
          last.turn_seq, last.turn_id, r.call, r.raw);
        last.end += r.bytes;
        added++;
      }
      offset += r.bytes;
    }
    return added;
  });
}

// Hold only an incomplete line between reads. The newline (including CRLF)
// belongs to the original record. No UTF-8 decoding across partial writes.
export function lineSink(db, stream, start = 0) {
  let offset = start, added = 0, pending = [], length = 0;
  return {
    get offset() { return offset; },
    get added() { return added; },
    get partial() { return length; },
    push(chunk) {
      const lines = [];
      let at = 0;
      for (;;) {
        const end = chunk.indexOf(10, at);
        if (end === -1) break;
        const line = chunk.subarray(at, end + 1);
        lines.push(length ? Buffer.concat([...pending, line], length + line.length) : line);
        pending = [];
        length = 0;
        at = end + 1;
      }
      if (at < chunk.length) {
        pending.push(chunk.subarray(at));
        length += chunk.length - at;
      }
      if (lines.length) {
        added += append(db, stream, offset, lines);
        offset += lines.reduce((n, line) => n + line.length, 0);
      }
    },
  };
}
