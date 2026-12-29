import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { z } from "zod";

export class MemoryError extends Error {
  constructor(public readonly code: string) { super(code); this.name = "MemoryError"; }
}

export function check(condition: unknown, code = "INVALID"): asserts condition {
  if (!condition) throw new MemoryError(code);
}

export const uid = () => randomUUID();
export const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
export const secret = () => randomBytes(32).toString("hex");
export const keyed = (key: string, value: unknown) => createHmac("sha256", key).update(canonical(value)).digest("hex");
export const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/);
export const resource = z.string().max(200).regex(/^[\w][\w.:-]*(?:\/[\w][\w.:-]*)*$/);
export const integer = z.number().int().nonnegative().safe();
export const text = z.string().trim().min(1).max(1024);
export const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const moduleName = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(100);
export const audience = z.enum(["private", "project"]);
export type Audience = z.infer<typeof audience>;
export type Data = Record<string, unknown>;

export function canonical(input: unknown): string {
  return JSON.stringify(input, (_name, value) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]));
  });
}

// The service accepts only a strict JSON subset. Check keys before JSON.parse
// can silently collapse two spellings of a privileged field.
export function decode(line: string): unknown {
  check(Buffer.byteLength(line) <= 12 * 1024 * 1024, "LIMIT");
  const stack: Set<string>[] = [];
  const tokens = /"(?:[^"\\]|\\.)*"|[{}[\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/gu;
  for (const match of line.matchAll(tokens)) {
    const token = match[0];
    if (token === "{" || token === "[") {
      stack.push(new Set());
      check(stack.length <= 24, "LIMIT");
    } else if (token === "}" || token === "]") {
      stack.pop();
    } else if (token.startsWith('"')) {
      if (/^\s*:/.test(line.slice(match.index + token.length))) {
        const key = JSON.parse(token);
        const seen = stack.at(-1);
        check(seen && !seen.has(key) && !["__proto__", "prototype", "constructor"].includes(key));
        seen.add(key);
      }
    } else {
      check(Number.isSafeInteger(Number(token)) && !/[.Ee]/.test(token));
    }
  }
  return JSON.parse(line);
}

export const grantSchema = z.object({
  actor: id, host: z.enum(["claude", "codex", "executor", "operator", "hub"]),
  session: id, child: id.optional(), epoch: id, expires: integer,
  destination: z.enum(["owner", "model", "service"]),
  task: id.optional(), run: id.optional(), environment: id.optional(), toolVersion: id.optional(),
  snapshot: digest.optional(), validator: id.default("v1"),
  permissions: z.array(z.enum([
    "read", "team", "capture", "body", "binary", "standing", "share", "report", "erase",
    "sql", "curate", "state", "rank", "tools", "packet", "exposure", "import",
    "coordinate", "assign", "publish", "seal", "attest", "verify", "release", "route",
  ])).default([]),
  // Body and standing-release permissions require a named class in addition to the switch.
  classes: z.array(id).default([]), shared: z.array(id).default([]),
  references: z.array(z.object({ work: id, family: resource, edition: id,
    file: resource.optional() }).strict()).max(128).default([]),
  retentionMs: integer.min(1).max(365 * 86400_000).default(30 * 86400_000),
  quota: integer.min(1).max(1_000_000_000).default(64 * 1024 * 1024),
  catalog: z.array(z.object({ name: id, description: text, tags: z.array(id).max(12),
    schema: digest, recheck: z.boolean().optional() }).strict()).max(128).default([]),
}).strict();

export type Grant = z.infer<typeof grantSchema>;
export type Permission = Grant["permissions"][number];
export type Binding = Grant & { key: string; tree: string; treeRef: string; generation: number };
export interface Location { root: string; common: string; worktree: string; identity: string }
export interface Project {
  authority: string; project: string; identity: string; key: string;
  interval: number; window: number; workspace?: string; messenger?: string;
}
export interface Profile { dir: string; token: string }
export interface Session {
  dir: string; db: DatabaseSync; project: Project; binding: Binding; now: number; clock: () => number;
  location: Location;
}
export type Runner = (sql: string, ...values: SQLInputValue[]) => void;
export const execute = (db: DatabaseSync, sql: string, ...values: SQLInputValue[]) => db.prepare(sql).run(...values);
export function row<T>(db: DatabaseSync, sql: string, ...values: SQLInputValue[]): T | undefined {
  return db.prepare(sql).get(...values) as T | undefined;
}
export function rows<T>(db: DatabaseSync, sql: string, ...values: SQLInputValue[]): T[] {
  return db.prepare(sql).all(...values) as T[];
}
export function requirePermission(s: Session, ...permissions: Permission[]) {
  check(permissions.every(p => s.binding.permissions.includes(p)), "UNSUPPORTED");
}

function fileKey(path: string) {
  const stat = statSync(path, { bigint: true });
  return [realpathSync(path), String(stat.dev), String(stat.ino)];
}

export function locate(cwd: string): Location {
  let worktree = realpathSync(cwd);
  let common = worktree;
  try {
    const output = execFileSync("git", ["-C", worktree, "rev-parse", "--path-format=absolute",
      "--git-common-dir", "--show-toplevel"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
    const paths = output.trimEnd().split("\n");
    check(paths.length === 2);
    common = realpathSync(paths[0]);
    worktree = realpathSync(paths[1]);
  } catch {
    check(!existsSync(join(worktree, ".git")), "UNAUTHENTICATED");
  }
  const root = common.endsWith(sep + ".git") ? dirname(common) : common;
  const marker = join(common === worktree ? join(worktree, ".claude/state") : common, "unicomplex-id");
  if (existsSync(marker)) check(lstatSync(marker).isFile(), "UNAUTHENTICATED");
  const identity = hash(canonical([fileKey(common), existsSync(marker) ? readFileSync(marker, "utf8").trim() : null]));
  return { root, common, worktree, identity };
}

function privatePath(path: string, directory: boolean) {
  const st = lstatSync(path);
  check((directory ? st.isDirectory() : st.isFile()) && st.uid === process.getuid?.() &&
    (st.mode & 0o077) === 0, "UNAUTHENTICATED");
}

export function loadProfile(path: string): Profile {
  privatePath(path, false);
  const value = z.object({ dir: z.string(), token: digest }).strict().parse(decode(readFileSync(path, "utf8")));
  check(isAbsolute(value.dir));
  privatePath(value.dir, true);
  return value;
}

function outside(parent: string, path: string) {
  const rel = relative(parent, path);
  return rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel);
}

function connect(dir: string, create = false) {
  privatePath(dir, true);
  const path = join(dir, "authority.sqlite");
  if (!create) check(lstatSync(path).isFile(), "UNAUTHENTICATED");
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;
      PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY;`);
    check(db.prepare("PRAGMA journal_mode").get()?.journal_mode === "delete", "FENCED");
    if (!create) check(db.prepare("PRAGMA user_version").get()?.user_version === 1, "FENCED");
    check(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys === 1 &&
      db.prepare("PRAGMA trusted_schema").get()?.trusted_schema === 0 &&
      db.prepare("PRAGMA secure_delete").get()?.secure_delete === 1, "FENCED");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function initialize(dir: string, cwd: string, options: { interval?: number; window?: number;
  workspace?: string; messenger?: string } = {}) {
  const location = locate(cwd);
  const resolved = join(realpathSync(dirname(resolve(dir))), resolve(dir).split(sep).at(-1)!);
  check(outside(location.root, resolved) && outside(location.worktree, resolved));
  const settings = z.object({ interval: integer.min(1).default(30_000),
    window: integer.min(1).default(120_000), workspace: id.optional(), messenger: id.optional() }).strict().parse(options);
  check(settings.window >= settings.interval && Boolean(settings.workspace) === Boolean(settings.messenger));
  mkdirSync(resolved, { mode: 0o700 });
  const db = connect(resolved, true);
  try {
    db.exec(`CREATE TABLE project(config TEXT NOT NULL);
      CREATE TABLE grants(key TEXT PRIMARY KEY, token TEXT UNIQUE, binding TEXT NOT NULL, revoked INTEGER DEFAULT 0);
      CREATE TABLE gates(vault TEXT PRIMARY KEY, incarnation TEXT NOT NULL, watermark TEXT NOT NULL);
      CREATE TABLE denied(vault TEXT, native TEXT, PRIMARY KEY(vault,native));
      CREATE TABLE copies(source TEXT PRIMARY KEY, target TEXT UNIQUE);
      CREATE TABLE registry(id INTEGER PRIMARY KEY, state TEXT);
      CREATE TABLE importer(source TEXT PRIMARY KEY, cursor INTEGER, lease TEXT);
      CREATE TABLE effects(actor TEXT, operation TEXT, nonce TEXT, fingerprint TEXT, receipt TEXT,
        PRIMARY KEY(actor,nonce));
      PRAGMA user_version=1;`);
    const project: Project = { ...settings, authority: uid(), project: uid(), identity: location.identity, key: secret() };
    execute(db, "INSERT INTO project VALUES(?)", JSON.stringify(project));
    return { dir: resolved, project: project.project };
  } finally { db.close(); }
}

export function administrator<T>(dir: string, fn: (db: DatabaseSync, config: Project) => T): T {
  const db = connect(dir);
  try {
    db.exec("BEGIN IMMEDIATE");
    const value = fn(db, JSON.parse(String(db.prepare("SELECT config FROM project").get()?.config)));
    db.exec("COMMIT");
    return value;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  } finally { db.close(); }
}

export function grant(dir: string, cwd: string, input: unknown) {
  const parsed = grantSchema.parse(input);
  const location = locate(cwd);
  check(parsed.expires > Date.now());
  check(!parsed.shared.length || parsed.permissions.includes("standing"));
  check(!parsed.references.length || parsed.permissions.includes("coordinate"));
  check(parsed.actor !== "workspace");
  const token = secret();
  const key = uid();
  const file = join(realpathSync(dir), key + ".json");
  administrator(dir, (db, config) => {
    check(config.identity === location.identity, "UNAUTHENTICATED");
    const binding: Binding = { ...parsed, key, tree: location.worktree,
      treeRef: keyed(config.key, fileKey(location.worktree)), generation: 1 };
    execute(db, "INSERT INTO grants(key,token,binding) VALUES(?,?,?)", key, hash(token), JSON.stringify(binding));
    writeFileSync(file, JSON.stringify({ dir: realpathSync(dir), token }), { flag: "wx", mode: 0o600 });
  });
  return { key, file };
}

export function revoke(dir: string, key: string) {
  return administrator(dir, db => {
    check(execute(db, "UPDATE grants SET revoked=1 WHERE key=?", id.parse(key)).changes, "UNAVAILABLE");
    return { revoked: key };
  });
}

export function transact<T>(profile: Profile, cwd: string, operation: (s: Session) => T, clock = Date.now): T {
  const location = locate(cwd);
  return administrator(profile.dir, (db, project) => {
    const stored = row<{ binding: string }>(db, "SELECT binding FROM grants WHERE token=? AND revoked=0", hash(profile.token));
    check(stored && location.identity === project.identity, "UNAUTHENTICATED");
    const binding = JSON.parse(stored.binding) as Binding;
    const now = clock();
    check(binding.expires > now && binding.tree === location.worktree &&
      binding.treeRef === keyed(project.key, fileKey(location.worktree)), "UNAUTHENTICATED");
    const result = operation({ dir: profile.dir, db, project, binding, now, clock, location });
    // All project grants, withdrawals and admissions serialize through this
    // transaction. An operation never yields while holding the release fence.
    check(binding.expires > clock(), "STALE_VIEW");
    return result;
  });
}

export function once<T>(s: Session, op: string, nonce: string, args: unknown, apply: () => T): T {
  const key = keyed(s.project.key, [s.binding.key, nonce]);
  const fingerprint = keyed(s.project.key, [op, args]);
  const old = row<{ fingerprint: string; receipt: string }>(s.db,
    "SELECT * FROM effects WHERE actor=? AND nonce=?", s.binding.actor, key);
  if (old) {
    check(old.fingerprint === fingerprint, "KEY_REUSED");
    return JSON.parse(old.receipt);
  }
  const result = apply();
  execute(s.db, "INSERT INTO effects VALUES(?,?,?,?,?)", s.binding.actor, op, key, fingerprint, JSON.stringify(result));
  return result;
}
