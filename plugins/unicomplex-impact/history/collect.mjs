import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, isAbsolute, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { blocks, codexHome, metadata, nativeLogs, withFile } from "./native.mjs";
import { cursor, digest, expectSource, lineSink, mark, openLog, streamKey } from "./store.mjs";
import { projectLocation } from "../project.mjs";

function roots(project) {
  const set = new Set([project.root, project.worktree]);
  if (project.directory !== project.root) {
    const trees = execFileSync("git", ["-C", project.worktree, "worktree", "list", "--porcelain", "-z"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    for (const entry of trees.split("\0")) {
      if (entry.startsWith("worktree ") && existsSync(entry.slice(9))) set.add(entry.slice(9));
    }
  }
  return set;
}

// Git still lists a linked worktree after its main checkout moves, but the
// worktree's .git file can name the old, missing common directory. Confirm
// both pointers against the original enrollment without repairing Git.
function legacyWorktree(cwd, directories, project) {
  const legacy = basename(dirname(project.file));
  if (!/^[a-f0-9]{64}$/.test(legacy) || realpathSync(cwd) !== cwd) return false;
  let tree = cwd;
  while (!directories.has(tree)) {
    if (existsSync(join(tree, ".git")) || existsSync(join(tree, ".claude/state/unicomplex-id"))) return false;
    if (tree === dirname(tree)) return false;
    tree = dirname(tree);
  }
  const link = join(tree, ".git");
  if (tree === project.root || !lstatSync(link, { throwIfNoEntry: false })?.isFile()) return false;
  const target = /^gitdir: (.+)$/.exec(readFileSync(link, "utf8").trimEnd())?.[1];
  if (!target || !isAbsolute(target)) return false;
  const old = dirname(dirname(dirname(target)));
  const name = basename(target);
  if (target !== join(old, ".git/worktrees", name) || digest(old) !== legacy || existsSync(old)) return false;
  const entry = join(project.directory, "worktrees", name);
  if (!existsSync(entry) || realpathSync(entry) !== entry) return false;
  return readFileSync(join(entry, "gitdir"), "utf8").trimEnd() === link &&
    resolve(entry, readFileSync(join(entry, "commondir"), "utf8").trimEnd()) === project.directory;
}

function inProject(cwd, directories, project) {
  if (typeof cwd !== "string" || !isAbsolute(cwd)) return false;
  cwd = resolve(cwd);
  // A pre-UUID enrollment still names the original canonical root by its
  // SHA-256 digest. A new checkout at a vacated path never inherits it.
  if (![...directories].some(root => cwd === root || cwd.startsWith(root + sep))) {
    return digest(cwd) === basename(dirname(project.file)) && !existsSync(cwd);
  }
  if (!existsSync(cwd)) return false;
  // In particular, exclude nested Git repositories and vacated paths.
  try {
    const found = projectLocation(cwd);
    if (!found.id && found.directory === cwd) return legacyWorktree(cwd, directories, project);
    return found.id === project.id && found.directory === project.directory;
  } catch {
    // A broken checkout cannot establish ownership of an unbound stream.
    return false;
  }
}

// The optional Codex catalog is a discovery accelerator, never the event
// body. It also links a retained descendant across a missing intermediate.
function catalog() {
  const threads = new Map();
  const file = join(codexHome(), "state_5.sqlite");
  if (!existsSync(file)) return threads;
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    for (const row of db.prepare("SELECT id,cwd FROM threads").iterate()) threads.set(row.id, { cwd: row.cwd });
    for (const row of db.prepare("SELECT parent_thread_id,child_thread_id FROM thread_spawn_edges").iterate()) {
      const info = threads.get(row.child_thread_id) ?? {};
      info.parent = row.parent_thread_id;
      threads.set(row.child_thread_id, info);
    }
  } catch {
    // Some clients keep no index, or use a different schema. Native
    // session_meta still gives us the session ID, cwd and parent.
  } finally { db?.close(); }
  return threads;
}

function binding(project, db, cache) {
  const known = new Map(db.prepare("SELECT * FROM event_sources WHERE worker_id IS NULL").all().map(s => [s.stream, s]));
  for (const { host, session_id: session } of db.prepare("SELECT host,session_id FROM sessions WHERE host IN ('claude','codex')").all()) {
    const stream = streamKey(host, session);
    if (!known.has(stream)) {
      expectSource(db, { stream, host, session });
      known.set(stream, {});
    }
  }
  const dirs = roots(project);
  const folders = new Set([...dirs].map(d => d.replace(/[^a-zA-Z0-9]/g, "-")));
  const checked = new Map();
  const matches = cwd => {
    if (!checked.has(cwd)) checked.set(cwd, inProject(cwd, dirs, project));
    return checked.get(cwd);
  };
  const candidates = new Map(), index = catalog();
  const legacy = basename(dirname(project.file));
  if (/^[a-f0-9]{64}$/.test(legacy)) {
    for (const { cwd } of index.values()) {
      if (cwd && digest(cwd) === legacy && matches(cwd)) folders.add(cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    }
  }
  // Claude encodes the launch directory, which may be below a worktree.
  // Folder names are lossy. Only native metadata or a bound session can
  // establish ownership, even for an exact folder match.
  const prefixes = [...folders].map(folder => folder + "-");
  for (const host of ["codex", "claude"]) {
    for (const item of nativeLogs(host)) {
      const { session, child, file } = item;
      const root = streamKey(host, session);
      const stream = streamKey(host, session, child);
      if (host === "claude" && !known.has(root) && !known.has(stream) && !folders.has(item.folder) &&
          !prefixes.some(prefix => item.folder.startsWith(prefix))) continue;
      if (host === "codex" && !known.has(stream)) {
        const info = index.get(session);
        if (info && !info.parent && !matches(info.cwd)) continue;
      }
      let meta = cache.get(file);
      if (!meta) {
        try {
          meta = metadata(item);
          if (meta) cache.set(file, meta);
        } catch {
          if (known.has(root) || known.has(stream)) candidates.set(stream, { error: "unreadable" });
          continue;
        }
      }
      if (host === "codex" && meta) index.set(session, meta);
      if (!meta && !child && !known.has(stream)) continue;
      const parent = child ? root : meta?.parent && streamKey(host, meta.parent);
      const match = { ...item, stream, parent, cwd: meta?.cwd };
      if (candidates.has(stream)) candidates.set(stream, { error: "ambiguous" });
      else candidates.set(stream, match);
    }
  }
  function belongs(item) {
    if (known.has(item.stream)) return true;
    // A Claude child can change directories. Its parent's enrollment takes
    // precedence over the child's cwd, including in nested repositories.
    if (item.host === "claude") {
      if (item.child && candidates.has(item.parent)) return known.has(item.parent);
      return known.has(item.parent) || matches(item.cwd);
    }
    if (matches(item.cwd)) return true;
    const seen = new Set();
    let parent = index.get(item.session)?.parent;
    while (parent && !seen.has(parent)) {
      if (known.has(streamKey("codex", parent)) || matches(index.get(parent)?.cwd)) {
        // A child can run outside its parent's tree. An independent,
        // enrolled checkout takes precedence over inferred parentage.
        if (item.cwd && isAbsolute(item.cwd) && existsSync(item.cwd)) {
          const owner = projectLocation(item.cwd);
          if (owner.file && owner.id !== project.id) return false;
        }
        return true;
      }
      seen.add(parent);
      parent = index.get(parent)?.parent;
    }
    return false;
  }
  // Claude's subagents directory can sort before the parent's .jsonl.
  // Bind roots first, even for children launched from a nested repository.
  for (const item of [...candidates.values()].sort((a, b) => Number(!!a.child) - Number(!!b.child))) {
    if (item.error || !belongs(item)) continue;
    if (!known.has(item.stream) || item.parent && !known.get(item.stream).parent_stream) {
      expectSource(db, item);
      known.set(item.stream, {});
    }
  }
  return [...known].map(([stream, prior]) => ({ stream, prior, item: candidates.get(stream) }));
}

function checkPrefix(db, stream, fd, end) {
  const rows = db.prepare("SELECT seq,byte_offset,bytes,sha256,CAST(raw AS BLOB) AS raw FROM events WHERE stream=? ORDER BY seq");
  let offset = 0, count = 0;
  for (const row of rows.iterate(stream)) {
    const bytes = Buffer.concat([...blocks(fd, offset, offset + row.bytes)]);
    if (row.seq !== ++count || row.byte_offset !== offset || !bytes.equals(row.raw) || digest(bytes) !== row.sha256) return false;
    offset += row.bytes;
  }
  return offset === end;
}

function save(db, item, previous, verify) {
  const { stream } = item;
  return withFile(item, (fd, stat) => {
    const size = stat.size;
    const stamp = stat.dev + ":" + stat.ino;
    const last = cursor(db, stream);
    if (size < last.end) return { status: "shortened", size };
    if (last.end && (verify || previous?.stamp !== stamp || size <= previous.size)) {
      if (!checkPrefix(db, stream, fd, last.end)) return { status: "changed", size };
    } else if (last.end && digest(Buffer.concat([...blocks(fd, last.byte_offset, last.end)])) !== last.sha256) {
      return { status: "changed", size };
    }
    const sink = lineSink(db, stream, last.end);
    for (const chunk of blocks(fd, last.end, size)) sink.push(chunk);
    if (verify && sink.added && !checkPrefix(db, stream, fd, sink.offset)) return { status: "changed", size };
    return { status: sink.partial ? "partial" : size ? "saved" : "empty", size,
      sourceSize: stat.sourceSize ?? size, time: stat.mtimeMs, stamp };
  });
}

export function coverage(db) {
  return db.prepare(`SELECT host,status,count(*) AS streams,sum(event_count) AS events,sum(saved_bytes) AS bytes
    FROM event_sessions GROUP BY host,status ORDER BY host,status`).all();
}

export function collector(cwd) {
  const project = projectLocation(cwd);
  const db = openLog(project, { initialize: true });
  if (!db) throw new Error("This project is not enrolled in Unicomplex.");
  const meta = new Map(), positions = new Map();
  const database = statSync(project.file);
  const directory = statSync(project.directory);
  const version = db.prepare("PRAGMA data_version");
  let sources, observed, discovered = 0;
  return {
    db,
    close: () => db.close(),
    sync({ verify = false, tail = false } = {}) {
      const current = projectLocation(cwd);
      const file = statSync(project.file), dir = statSync(project.directory);
      if (current.id !== project.id || current.file !== project.file || current.directory !== project.directory ||
          directory.dev !== dir.dev || directory.ino !== dir.ino || database.dev !== file.dev || database.ino !== file.ino) {
        throw new Error("Project enrollment changed. Reopen the event log.");
      }
      if (verify) meta.clear();
      // SessionStart and enrollment write through other connections. Pick
      // those up on the next tick, even when an impact watcher owns the lease.
      const revision = version.get().data_version;
      if (!tail || !sources || observed !== revision || Date.now() - discovered >= 15000) {
        observed = revision;
        sources = binding(project, db, meta);
        discovered = Date.now();
      }
      for (const { stream, item, prior } of sources) {
        let state;
        if (!verify && item?.file && positions.get(stream)?.stamp) {
          const stat = statSync(item.file, { throwIfNoEntry: false });
          const previous = positions.get(stream);
          if (stat && previous.stamp === stat.dev + ":" + stat.ino && previous.sourceSize === stat.size &&
              previous.time === stat.mtimeMs) continue;
        }
        if (!item || item.error) state = { status: item?.error ?? (prior.status === "saved" ? "archived" : "missing") };
        else {
          try { state = save(db, item, positions.get(stream), verify); }
          catch (error) {
            if (error.code === "ERR_SQLITE_ERROR") throw error;
            state = { status: "unreadable" };
          }
        }
        if (state.status === "missing" && prior.status === "archived") state.status = "archived";
        if (state.status !== prior.status || (state.size ?? null) !== prior.observed_bytes) mark(db, stream, state.status, state.size);
        prior.status = state.status;
        prior.observed_bytes = state.size ?? null;
        positions.set(stream, state);
      }
      if (!tail) return coverage(db);
    },
  };
}
