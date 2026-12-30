// Only native client logs can be sources. Never open a transcript path
// supplied by a model, hook payload, project file, or guest on the host.
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync } from "node:fs";
import * as zlib from "node:zlib";
import { homedir } from "node:os";
import { basename, join, sep } from "node:path";

export const codexHome = () => process.env.CODEX_HOME || join(homedir(), ".codex");
const claudeHome = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const rollout = new RegExp("^rollout-.*-(" + uuid + ")[.]jsonl(?:[.]zst)?$", "i");
const claudeFile = new RegExp("^(" + uuid + ")[.]jsonl$", "i");
const sessionDir = new RegExp("^" + uuid + "$", "i");

function list(dir) {
  try { return readdirSync(dir, { withFileTypes: true }); }
  catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

function* logs(root, dir = root) {
  for (const entry of list(dir)) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) yield* logs(root, file);
    else if (entry.isFile() && /\.jsonl(?:\.zst)?$/.test(entry.name)) yield { file, root };
  }
}

export function* nativeLogs(host) {
  if (host === "codex") {
    for (const dir of ["sessions", "archived_sessions"]) {
      for (const item of logs(join(codexHome(), dir))) {
        const match = rollout.exec(basename(item.file));
        if (match) yield { ...item, host, session: match[1] };
      }
    }
  } else {
    const root = join(claudeHome(), "projects");
    for (const folder of list(root)) {
      if (!folder.isDirectory()) continue;
      const dir = join(root, folder.name);
      for (const entry of list(dir)) {
        const match = claudeFile.exec(entry.name);
        if (entry.isFile() && match) yield { file: join(dir, entry.name), root, host, session: match[1], folder: folder.name };
        if (!entry.isDirectory() || !sessionDir.test(entry.name)) continue;
        for (const item of logs(root, join(dir, entry.name, "subagents"))) {
          const name = /^agent-([\w.-]+)\.jsonl$/.exec(basename(item.file));
          if (name) yield { ...item, host, session: entry.name, child: name[1], folder: folder.name };
        }
      }
    }
  }
}

export function withFile(item, run) {
  if (!realpathSync(item.file).startsWith(realpathSync(item.root) + sep)) throw new Error("Redirected event source.");
  const fd = openSync(item.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || process.getuid && stat.uid !== process.getuid()) {
      throw new Error("Unexpected event source.");
    }
    if (item.file.endsWith(".zst")) {
      if (!zlib.zstdDecompressSync) throw new Error("Node 22.15 or later is required for compressed Codex archives.");
      const contents = zlib.zstdDecompressSync(readFileSync(fd));
      return run(contents, { ...stat, size: contents.length, sourceSize: stat.size });
    }
    return run(fd, stat);
  } finally { closeSync(fd); }
}

export function* blocks(fd, from, to) {
  while (from < to) {
    const bytes = Buffer.allocUnsafe(Math.min(256 * 1024, to - from));
    const n = Buffer.isBuffer(fd) ? fd.copy(bytes, 0, from, from + bytes.length) : readSync(fd, bytes, 0, bytes.length, from);
    if (!n) throw new Error("Event source shortened during read.");
    yield bytes.subarray(0, n);
    from += n;
  }
}

// Inspect only native attribution fields. No event kind is used to decide
// what to save after the stream has been attributed to an enrollment.
export function metadata(item) {
  return withFile(item, (fd, stat) => {
    let pending = [];
    for (const bytes of blocks(fd, 0, stat.size)) {
      let at = 0;
      while (at < bytes.length) {
        const end = bytes.indexOf(10, at);
        if (end === -1) { pending.push(bytes.subarray(at)); break; }
        pending.push(bytes.subarray(at, end));
        const line = Buffer.concat(pending);
        pending = [];
        at = end + 1;
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        if (item.host === "codex" && entry?.type === "session_meta") {
          const payload = entry.payload;
          if (payload?.id !== item.session) throw new Error("Codex session mismatch.");
          return { cwd: payload.cwd, parent: payload.source?.subagent?.thread_spawn?.parent_thread_id };
        }
        if (item.host === "claude" && entry?.sessionId === item.session && entry.cwd) {
          if (item.child && entry.agentId && item.child !== entry.agentId) throw new Error("Claude child mismatch.");
          return { cwd: entry.cwd };
        }
      }
    }
  });
}
