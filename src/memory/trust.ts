import { createHash, createHmac, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { z } from "zod";

export class Fault extends Error {}
export function check(value: unknown, code = "INVALID"): asserts value {
  if (!value) throw new Fault(code);
}
export function reason(error: unknown) {
  if (error instanceof Fault) return error.message;
  if (error instanceof z.ZodError || error instanceof SyntaxError) return "INVALID";
  if (error instanceof Error && error.message.includes("database is locked")) return "BUSY";
  return "UNAVAILABLE";
}
export const key = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,155}$/);
export const count = z.number().int().nonnegative().safe();
export const uid = () => randomUUID();
export const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export const tag = (secret: string, ...parts: unknown[]) =>
  createHmac("sha256", secret).update(canonical(parts)).digest("hex");

export function canonical(value: unknown) {
  return JSON.stringify(value, (_, v) => {
    if (typeof v === "number") check(Number.isSafeInteger(v));
    if (!v || typeof v !== "object" || Array.isArray(v)) return v;
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, v[k]])
    );
  });
}

// Protocol JSON. Reject duplicate members, including escaped variants, before binding.
export function decode(text: string) {
  check(Buffer.byteLength(text) <= 12 * 1024 * 1024, "LIMIT");
  const stack: Set<string>[] = [];
  for (let i = 0; i < text.length; i++) {
    const token = text[i];
    if (token === "[" || token === "{") stack.push(new Set());
    if (token === "]" || token === "}") stack.pop();
    check(stack.length <= 24, "LIMIT");
    if (token === '"') {
      const start = i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\") i++;
        i++;
      }
      let after = i + 1;
      while (after < text.length && /\s/.test(text[after])) after++;
      if (text[after] !== ":") continue;
      const name = JSON.parse(text.slice(start, i + 1));
      const keys = stack.at(-1);
      check(keys && !keys.has(name) && !["__proto__", "prototype", "constructor"].includes(name));
      keys.add(name);
    }
  }
  return JSON.parse(text, (_, value) => {
    if (typeof value === "number") check(Number.isSafeInteger(value));
    if (typeof value === "string") check(!/[\uD800-\uDFFF]/u.test(value));
    return value;
  });
}

export const roles = z.enum([
  "read",
  "capture",
  "report",
  "executor",
  "import",
  "curate",
  "release",
  "erase",
  "coordinate",
  "gateway",
  "publish",
  "assign",
  "run",
  "verify",
  "accept",
  "wiki",
  "experiment",
]);
export type Role = z.infer<typeof roles>;
export const features = z.enum([
  "capture",
  "bodies",
  "share",
  "team",
  "sql",
  "graph",
  "topics",
  "ranking",
  "tools",
  "packets",
  "backfill",
  "coordination",
  "host",
  "exposure",
]);
export const bodyClass = z.enum(["text", "binary", "structured"]);
export const kinds = z.enum([
  "opened",
  "resumed",
  "closed",
  "stopped",
  "returned",
  "compacted",
  "aborted",
  "gap",
  "proposal",
  "decision",
  "dispatch",
  "result",
  "denial",
  "timeout",
  "failure",
  "measurement",
  "read",
  "input",
  "response",
  "observation",
  "report",
  "claim",
  "challenge",
  "declaration",
  "association",
  "journal",
]);
const hubPolicy = z
  .object({
    workspaceId: key,
    teamRunId: key,
    noticeAgent: key,
    url: z.string().regex(/^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/mcp\/modern$/),
  })
  .strict();
export const policySchema = z
  .object({
    features: features.array().default([]),
    classes: bodyClass.array().default([]),
    admit: kinds.array().default([]),
    standing: kinds.array().default([]),
    retainMs: count
      .positive()
      .max(366 * 86400000)
      .default(30 * 86400000),
    quota: count.min(1024).default(64 * 1024 * 1024),
    intervalMs: count.positive().default(30000),
    windowMs: count.positive().default(120000),
    hub: hubPolicy.optional(),
    catalog: z
      .array(
        z.object({ name: key, description: z.string().max(256), tags: key.array().max(12), schema: key }).strict()
      )
      .max(256)
      .default([]),
  })
  .strict();
export type Policy = z.infer<typeof policySchema>;
export const grantSchema = z
  .object({
    actor: key,
    host: z.enum(["claude", "codex", "observer", "agent", "hub"]),
    session: key,
    child: key.optional(),
    task: key.optional(),
    run: key.optional(),
    version: key,
    tree: key,
    environment: key.optional(),
    tools: key.optional(),
    hubAgent: key.optional(),
    expires: count.positive(),
    roles: roles.array().min(1),
    audiences: z.enum(["private", "project"]).array().default([]),
    destination: z.enum(["operator", "model", "host"]).default("operator"),
    grantPurpose: key.default("project-work"),
    worktree: z.string().min(1),
    sourceEpoch: key,
    classes: bodyClass.array().default([]),
    standing: kinds.array().default([]),
  })
  .strict();
export type Grant = z.infer<typeof grantSchema>;
export type Audience = Grant["audiences"][number];

type Row = Record<string, string | number | null | Uint8Array>;
export class Store {
  readonly db: DatabaseSync;
  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(
      "PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA busy_timeout=250; PRAGMA temp_store=MEMORY; PRAGMA synchronous=FULL"
    );
    check(this.one("PRAGMA foreign_keys")?.foreign_keys === 1, "FENCED");
  }
  one<T = Row>(sql: string, ...args: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }
  all<T = Row>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...args) as T[];
  }
  run(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).run(...args);
  }
  tx<T>(action: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

function inside(parent: string, path: string) {
  const rel = relative(parent, path);
  return !rel.startsWith("../") && rel !== ".." && !isAbsolute(rel);
}
function checkout(cwd: string) {
  const tree = realpathSync(cwd);
  let common = tree;
  try {
    const [dir, top] = execFileSync(
      "git",
      ["-C", tree, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1500 }
    )
      .trimEnd()
      .split("\n");
    common = realpathSync(dir);
    check(realpathSync(top) === tree, "FENCED");
  } catch (err) {
    if (err instanceof Fault || existsSync(join(tree, ".git"))) throw err;
  }
  const path = join(common, "unicomplex-id");
  const marker = existsSync(path) ? key.parse(readFileSync(path, "utf8").trim()) : null;
  const { dev, ino } = lstatSync(common);
  return { tree, common, marker, dev, ino };
}
function privatePath(path: string, directory = false) {
  const stat = lstatSync(path);
  check(
    (directory ? stat.isDirectory() : stat.isFile()) && stat.uid === process.getuid?.() && !(stat.mode & 0o077),
    "UNAUTHENTICATED"
  );
}
function control(home: string) {
  privatePath(home, true);
  const file = join(home, "authority.sqlite");
  privatePath(file);
  return new Store(file);
}
function createFile(path: string, value = "") {
  writeFileSync(path, value, { flag: "wx", mode: 0o600 });
}
export function initialize(directory: string, worktree: string, options: unknown) {
  const policy = policySchema.parse(options);
  const root = checkout(worktree);
  const home = join(realpathSync(dirname(directory)), directory.split("/").at(-1)!);
  check(isAbsolute(directory) && !inside(root.tree, home) && !inside(root.common, home), "FENCED");
  mkdirSync(home, { mode: 0o700 });
  createFile(join(home, "authority.sqlite"));
  const db = control(home);
  try {
    db.db.exec(
      "CREATE TABLE settings(id TEXT PRIMARY KEY,issuer TEXT,secret TEXT,root TEXT,policy TEXT,epoch INTEGER);" +
        "CREATE TABLE grants(id TEXT PRIMARY KEY,token TEXT,config TEXT,revoked INTEGER);" +
        "CREATE TABLE fences(id TEXT PRIMARY KEY,incarnation TEXT,stamp INTEGER);" +
        "CREATE TABLE denied(vault TEXT,origin TEXT,PRIMARY KEY(vault,origin));" +
        "CREATE TABLE releases(origin TEXT,copy TEXT,PRIMARY KEY(origin,copy));"
    );
    const project = uid();
    db.run(
      "INSERT INTO settings VALUES(?,?,?,?,?,1)",
      project,
      uid(),
      uid() + uid(),
      canonical(root),
      canonical(policy)
    );
    return { project, home };
  } finally {
    db.db.close();
  }
}
export function configure(home: string, options: unknown) {
  const db = control(home);
  try {
    db.run("UPDATE settings SET policy=?,epoch=epoch+1", canonical(policySchema.parse(options)));
  } finally {
    db.db.close();
  }
}
export function issue(directory: string, options: unknown) {
  const home = realpathSync(directory);
  const db = control(home);
  try {
    const grant = grantSchema.parse(options);
    const current = checkout(grant.worktree);
    grant.worktree = current.tree;
    const row = db.one<{ root: string }>("SELECT root FROM settings")!;
    const expected = JSON.parse(row.root);
    check(canonical({ ...current, tree: expected.tree }) === row.root && !inside(current.tree, home), "FENCED");
    const id = uid();
    const token = uid() + uid();
    const profile = join(home, id + ".json");
    db.run("INSERT INTO grants VALUES(?,?,?,0)", id, sha(token), canonical(grant));
    createFile(profile, canonical({ id, token }));
    return { id, profile };
  } finally {
    db.db.close();
  }
}
export function revoke(home: string, id: string) {
  const db = control(home);
  try {
    db.tx(() => {
      check(db.run("UPDATE grants SET revoked=1 WHERE id=?", key.parse(id)).changes);
      db.run("UPDATE settings SET epoch=epoch+1");
    });
  } finally {
    db.db.close();
  }
}

export interface Context {
  grant: Grant;
  policy: Policy;
  db: Store;
  home: string;
  secret: string;
  issuer: string;
  id: string;
  project: string;
  epoch: number;
  now: () => number;
  issuedAt: number;
  require: (role: Role) => void;
}
export type Attached = {
  alias: "v" | "team" | "r";
  id: string;
  incarnation: string;
  stamp: number;
  fresh: boolean;
};
type Settings = { id: string; issuer: string; secret: string; root: string; policy: string; epoch: number };
export function access<T>(profile: string, action: (ctx: Context) => T, now: () => number = Date.now): T {
  const home = realpathSync(dirname(profile));
  privatePath(profile);
  const { id, token } = z
    .object({ id: z.string().uuid(), token: z.string().uuid().or(z.string().length(72)) })
    .strict()
    .parse(decode(readFileSync(profile, "utf8")));
  const db = control(home);
  try {
    const { id: project, issuer, secret, root, policy, epoch } = db.one<Settings>("SELECT * FROM settings")!;
    const row = db.one<{ config: string }>(
      "SELECT config FROM grants WHERE id=? AND token=? AND revoked=0",
      id,
      sha(token)
    );
    check(row, "UNAUTHENTICATED");
    const grant = grantSchema.parse(JSON.parse(row.config));
    const expected = JSON.parse(root);
    check(canonical({ ...checkout(grant.worktree), tree: expected.tree }) === root, "FENCED");
    const issuedAt = now();
    check(grant.expires > issuedAt, "REAUTHORIZE");
    const ctx: Context = {
      id,
      project,
      issuer,
      secret,
      home,
      db,
      epoch,
      now,
      issuedAt,
      grant,
      policy: policySchema.parse(JSON.parse(policy)),
      require(role) {
        check(grant.roles.includes(role), "UNSUPPORTED");
      },
    };
    return action(ctx);
  } finally {
    db.db.close();
  }
}
export function authorize(ctx: Context) {
  check(
    ctx.now() < ctx.grant.expires &&
      ctx.db.one("SELECT 1 FROM grants,settings WHERE grants.id=? AND revoked=0 AND epoch=?", ctx.id, ctx.epoch),
    "REAUTHORIZE"
  );
}

// Separate physical databases per audience. SQLite super-journals make local
// publication and withdrawal atomic across the authority and attached files.
export function attach(ctx: Context, alias: Attached["alias"], id: string): Attached {
  const { db } = ctx;
  const file = join(ctx.home, key.parse(id) + ".sqlite");
  if (!existsSync(file)) {
    check(!db.one("SELECT 1 FROM fences WHERE id=?", id), "FENCED");
    try {
      createFile(file);
    } catch {
      privatePath(file);
    }
  }
  privatePath(file);
  db.run("ATTACH DATABASE ? AS " + alias, file);
  db.db.exec("PRAGMA " + alias + ".secure_delete=ON; PRAGMA " + alias + ".synchronous=FULL");
  check(db.one("PRAGMA " + alias + ".journal_mode")?.journal_mode === "delete", "FENCED");
  return { id, alias, stamp: 0, incarnation: "", fresh: false };
}
export function fence(ctx: Context, partition: Attached) {
  const { id, alias } = partition;
  const { db } = ctx;
  const saved = db.one<{ incarnation: string; stamp: number }>(
    "SELECT incarnation,stamp FROM fences WHERE id=?",
    id
  );
  if (!saved) {
    const incarnation = uid();
    db.run("INSERT INTO fences VALUES(?,?,0)", id, incarnation);
    db.db.exec("CREATE TABLE " + alias + ".recovery(incarnation TEXT PRIMARY KEY,stamp INTEGER)");
    db.run("INSERT INTO " + alias + ".recovery VALUES(?,0)", incarnation);
    partition.fresh = true;
    partition.incarnation = incarnation;
  } else {
    check(
      db.one(
        "SELECT 1 FROM " + alias + ".recovery WHERE incarnation=? AND stamp=?",
        saved.incarnation,
        saved.stamp
      ),
      "FENCED"
    );
    Object.assign(partition, saved);
  }
}
export function advance(ctx: Context, partition: Attached) {
  ctx.db.run("UPDATE " + partition.alias + ".recovery SET stamp=stamp+1");
  ctx.db.run("UPDATE fences SET stamp=stamp+1 WHERE id=?", partition.id);
  partition.stamp++;
}
export function commit<T>(ctx: Context, parts: Attached[], action: () => T) {
  return ctx.db.tx(() => {
    authorize(ctx);
    for (const part of parts) fence(ctx, part);
    const result = action();
    authorize(ctx);
    return result;
  });
}
