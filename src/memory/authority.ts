/**
 * Owner-controlled single-device authority. No Hub identity is a capability.
 * A credential file is a bearer secret, issued to one trusted launcher. Keep
 * authority and projections out of the checkout and away from tool arguments.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { z } from "zod";

export class Fault extends Error {}
export function requireThat(value: unknown, code = "INVALID"): asserts value {
  if (!value) throw new Fault(code);
}
export const uid = () => randomUUID() as string;
export const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
export const id = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)
  .refine((v) => !Object.hasOwn(Object.prototype, v));
export const word = z.string().trim().min(1).max(512);
export const count = z.number().int().safe().nonnegative();
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, child) => {
    if (typeof child === "number")
      requireThat(Number.isFinite(child) && Math.abs(child) <= Number.MAX_SAFE_INTEGER);
    if (!child || typeof child !== "object" || Array.isArray(child)) return child;
    return Object.fromEntries(
      Object.keys(child)
        .sort()
        .map((key) => [key, child[key]]),
    );
  });
}
export const fingerprint = (value: unknown) => hash(canonical(value));
export function rows<T>(db: DatabaseSync, sql: string, ...args: SQLInputValue[]) {
  return db.prepare(sql).all(...args) as T[];
}
export function one<T>(db: DatabaseSync, sql: string, ...args: SQLInputValue[]) {
  return db.prepare(sql).get(...args) as T | undefined;
}
export const roles = [
  "owner",
  "coordinate",
  "publisher",
  "runner",
  "verifier",
  "watch",
  "capture",
  "executor",
  "read",
  "report",
  "share",
  "project",
  "import",
  "packet",
  "hub",
] as const;
export type Role = (typeof roles)[number];
export const grantSchema = z
  .object({
    actor: id,
    host: z.enum(["codex", "claude", "cooperator", "hub", "owner"]),
    session: id,
    child: id.optional(),
    task: id.optional(),
    run: id.optional(),
    tree: z.string().min(1),
    scope: id.optional(), // explicitly attested tree + environment + tool inventory version
    destination: z.enum(["operator", "local-host", "model"]),
    roles: z.array(z.enum(roles)).min(1),
    expires: count,
    hubAgent: id.optional(),
    hubWorkspace: id.optional(),
  })
  .strict();
export type Grant = z.infer<typeof grantSchema>;
const policySchema = z
  .object({
    capture: z.boolean(),
    bodies: z.boolean(),
    bodyKinds: z.array(id).max(64),
    binary: z.boolean(),
    projectReads: z.boolean(),
    release: z.boolean(),
    standing: z.array(id),
    imports: z.boolean(),
    sql: z.boolean(),
    state: z.boolean(),
    models: z.boolean(),
    packets: z.boolean(),
    evidence: z.boolean(),
    tools: z.boolean(),
    retentionMs: count.positive(),
    capacity: count.positive(),
    intervalMs: count.positive(),
    windowMs: count.positive(),
    validators: z.array(id),
    catalog: z
      .array(z.object({ name: id, description: word, tags: z.array(id), schema: id }).strict())
      .max(256),
    allowedTags: z.record(z.array(id)).default({}),
    trackedSources: z
      .record(id, z.object({ family: id, path: z.string().min(1).max(400) }).strict())
      .default({}),
  })
  .strict();
export type Policy = z.infer<typeof policySchema>;
export const disabled: Policy = {
  capture: false,
  bodies: false,
  bodyKinds: ["observation", "measurement", "returned", "error", "result", "test_result", "reported"],
  binary: false,
  projectReads: false,
  release: false,
  standing: [],
  imports: false,
  sql: false,
  state: false,
  models: false,
  packets: false,
  evidence: false,
  tools: false,
  validators: [],
  catalog: [],
  allowedTags: {},
  trackedSources: {},
  retentionMs: 86400000,
  capacity: 64 * 1024 * 1024,
  intervalMs: 30000,
  windowMs: 120000,
};
export type Project = { id: string; root: string; worktree: string };
export type Context = {
  db: DatabaseSync;
  dir: string;
  grant: Grant;
  identity: string;
  policy: Policy;
  epoch: number;
  project: Project;
  now: number;
  clock: () => number;
};
export type Credential = { dir: string; token: string };

function protect(file: string, directory = false) {
  const info = lstatSync(file);
  requireThat(
    (directory ? info.isDirectory() : info.isFile()) &&
      (info.mode & 0o077) === 0 &&
      info.uid === process.getuid?.() &&
      realpathSync(file) === resolve(file),
    "UNAUTHENTICATED",
  );
}
export function credential(file: string): Credential {
  try {
    protect(join(realpathSync(dirname(file)), relative(dirname(file), file)));
    return z
      .object({ dir: z.string().min(1), token: z.string().regex(/^[a-f0-9]{64}$/) })
      .strict()
      .parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    throw new Fault("UNAUTHENTICATED");
  }
}
function insertGrant(db: DatabaseSync, dir: string, grant: Grant) {
  const identity = uid(),
    token = randomBytes(32).toString("hex");
  const file = join(dir, identity + ".json");
  db.prepare("INSERT INTO grants VALUES(?,?,?,0)").run(identity, hash(token), canonical(grant));
  writeFileSync(file, JSON.stringify({ dir, token }), { flag: "wx", mode: 0o600 });
  return { file, identity };
}
function open(dir: string, start = false) {
  protect(dir, true);
  const file = join(dir, "authority.sqlite");
  requireThat(start || existsSync(file), "UNAUTHENTICATED");
  const db = new DatabaseSync(file);
  db.exec(
    "PRAGMA busy_timeout=1500; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL; PRAGMA temp_store=MEMORY;",
  );
  return db;
}

/** Explicit administrative step. Never called by enrollment, discovery or hooks. */
export function initialize(directory: string, project: Project, settings: Partial<Policy> = {}) {
  const policy = policySchema.parse({ ...disabled, ...settings });
  requireThat(
    id.safeParse(project.id).success &&
      project.root === realpathSync(project.root) &&
      project.worktree === realpathSync(project.worktree),
  );
  const dir = join(realpathSync(dirname(directory)), relative(dirname(directory), directory));
  for (const root of [project.root, project.worktree])
    requireThat(relative(root, dir).startsWith("../"), "OUTSIDE_GIT_REQUIRED");
  for (let path = dirname(dir); path !== dirname(path); path = dirname(path))
    requireThat(!existsSync(join(path, ".git")), "OUTSIDE_GIT_REQUIRED");
  mkdirSync(dir, { mode: 0o700 });
  const db = open(dir, true);
  try {
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE settings (project TEXT,policy TEXT,epoch INTEGER,format INTEGER);
      CREATE TABLE grants (identity TEXT PRIMARY KEY,token TEXT UNIQUE,grant_json TEXT,revoked INTEGER);
      CREATE TABLE receipts (identity TEXT,k TEXT,digest TEXT,result TEXT,PRIMARY KEY(identity,k));
      CREATE TABLE vaults (audience TEXT PRIMARY KEY,vault TEXT,stamp TEXT);
      CREATE TABLE barriers (source TEXT PRIMARY KEY);
      CREATE TABLE roles (task TEXT PRIMARY KEY,owner TEXT,generation INTEGER,modules TEXT,expires INTEGER);
      CREATE TABLE messages (position INTEGER PRIMARY KEY AUTOINCREMENT,message TEXT UNIQUE,task TEXT,generation INTEGER,
        sender TEXT,recipient TEXT,body TEXT,request INTEGER,parent TEXT,exchange TEXT,created INTEGER,answer TEXT,
        disposition TEXT,modules TEXT,interval_ms INTEGER,window_ms INTEGER,retired INTEGER DEFAULT 0);
      CREATE TABLE pings (ping TEXT UNIQUE,message TEXT,slot INTEGER,status TEXT,attempts INTEGER,created INTEGER,
        last_attempt INTEGER,PRIMARY KEY(message,slot));
      CREATE TABLE registry (slot INTEGER PRIMARY KEY, snapshot TEXT);
      CREATE TABLE hub_posts (message TEXT PRIMARY KEY, hub_id TEXT,author TEXT,confirmed INTEGER);
      CREATE TABLE controls (event TEXT PRIMARY KEY,kind TEXT,payload TEXT,at INTEGER);`);
    db.prepare("INSERT INTO settings VALUES(?,?,1,1)").run(canonical(project), canonical(policy));
    const owner = insertGrant(db, dir, {
      actor: "owner",
      host: "owner",
      session: uid(),
      tree: project.worktree,
      roles: ["owner"],
      destination: "operator",
      expires: Number.MAX_SAFE_INTEGER,
    });
    db.exec("COMMIT");
    return owner;
  } finally {
    db.close();
  }
}

export function has(ctx: Context, role: Role) {
  return ctx.grant.roles.includes(role);
}
export function allow(ctx: Context, role: Role) {
  requireThat(has(ctx, role), "UNAUTHORIZED");
}
export function bodyAllowed(ctx: Context, kind: string, provenance: string) {
  return ctx.policy.bodies && ctx.policy.bodyKinds.includes(provenance === "reported" ? "reported" : kind);
}

/** The authority lock serializes policy changes and the response release decision.
 * All callbacks must be synchronous. Never hold a lock across an external call. */
export function transact<T>(
  file: string,
  role: Role | undefined,
  fn: (ctx: Context) => T,
  clock = Date.now,
): T {
  const { dir, token } = credential(file);
  const db = open(dir);
  try {
    db.exec("BEGIN IMMEDIATE");
    const auth = one<{ identity: string; grant_json: string }>(
      db,
      "SELECT identity,grant_json FROM grants WHERE token=? AND revoked=0",
      hash(token),
    );
    requireThat(auth, "UNAUTHENTICATED");
    const settings = one<{ project: string; policy: string; epoch: number }>(
      db,
      "SELECT * FROM settings WHERE format=1",
    );
    requireThat(settings, "UNAVAILABLE");
    const grant = grantSchema.parse(JSON.parse(auth.grant_json)),
      now = clock();
    requireThat(grant.expires > now, "REAUTHORIZE");
    const project: Project = JSON.parse(settings.project);
    const policy = policySchema.parse(JSON.parse(settings.policy));
    requireThat(grant.destination !== "model" || policy.models, "UNAUTHORIZED");
    const ctx: Context = {
      db,
      dir,
      now,
      clock,
      identity: auth.identity,
      grant,
      project,
      policy,
      epoch: settings.epoch,
    };
    if (role) allow(ctx, role);
    const result = fn(ctx);
    requireThat(!(result instanceof Promise));
    requireThat(grant.expires > clock(), "REAUTHORIZE");
    db.exec("COMMIT");
    return result;
  } catch (e) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* Already rolled back by SQLite. */
    }
    if (e instanceof Fault) throw e;
    if (e instanceof z.ZodError) throw new Fault("INVALID");
    throw new Fault(e instanceof Error && e.message.includes("locked") ? "BUSY" : "UNAVAILABLE");
  } finally {
    db.close();
  }
}
export function issue(owner: string, grant: Grant) {
  return transact(owner, "owner", (ctx) => {
    grant = grantSchema.parse(grant);
    requireThat(!grant.roles.includes("owner") && grant.actor !== "workspace" && grant.expires > ctx.now);
    requireThat(grant.tree === realpathSync(grant.tree));
    return insertGrant(ctx.db, ctx.dir, grant);
  });
}
export function configure(owner: string, settings: Partial<Policy>) {
  return transact(owner, "owner", (ctx) => {
    const next = policySchema.parse({ ...ctx.policy, ...settings });
    ctx.db.prepare("UPDATE settings SET policy=?,epoch=epoch+1").run(canonical(next));
    return next;
  });
}
export function revoke(owner: string, identity: string) {
  return transact(owner, "owner", (ctx) => {
    requireThat(identity !== ctx.identity);
    ctx.db.prepare("UPDATE grants SET revoked=1 WHERE identity=?").run(id.parse(identity));
    ctx.db.exec("UPDATE settings SET epoch=epoch+1");
  });
}
export function once<T>(ctx: Context, key: string, input: unknown, work: () => T) {
  id.parse(key);
  const digest = fingerprint(input);
  const prior = one<{ digest: string; result: string }>(
    ctx.db,
    "SELECT * FROM receipts WHERE identity=? AND k=?",
    ctx.identity,
    key,
  );
  if (prior) {
    requireThat(prior.digest === digest, "KEY_REUSED");
    return JSON.parse(prior.result) as T;
  }
  const value = work();
  ctx.db.prepare("INSERT INTO receipts VALUES(?,?,?,?)").run(ctx.identity, key, digest, canonical(value));
  return value;
}
