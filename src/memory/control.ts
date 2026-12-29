import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { canonical, check, id, int, sha, Sql, uid } from "./common.js";

export const features = z.enum([
  "capture",
  "text",
  "binary",
  "import",
  "share",
  "team",
  "query",
  "state",
  "packet",
  "rank",
  "tools",
  "coordinate",
  "modules",
]);
export const role = z.enum([
  "owner",
  "read",
  "team",
  "report",
  "observer",
  "executor",
  "importer",
  "publish",
  "withdraw",
  "coordinate",
  "producer",
  "runner",
  "verifier",
  "release",
  "witness",
  "curator",
]);
export type Role = z.infer<typeof role>;
export const policy = z
  .object({
    features: z.array(features).default([]),
    retentionMs: int.positive().default(30 * 86400000),
    quotaBytes: int.min(1024).default(64 * 1024 * 1024),
    intervalMs: int.positive().default(30000),
    windowMs: int.positive().default(120000),
    keys: z.record(id, z.string().min(1).max(512)).default({}),
    terms: z.array(id).max(1024).default([]),
    tools: z
      .array(
        z
          .object({
            name: id,
            description: z.string().max(256),
            tags: z.array(id),
            schema: id,
            recheck: z.boolean().default(false),
          })
          .strict(),
      )
      .default([]),
    validator: id.default("pair-v1"),
  })
  .strict()
  .refine((p) => p.intervalMs <= p.windowMs);
export type Policy = z.infer<typeof policy>;
export const binding = z
  .object({
    principal: id,
    host: z.enum(["codex", "claude", "host", "hub"]),
    native: id,
    child: id.optional(),
    device: id.default("local"),
    producer: id.default("observer-v1"),
    roles: z.array(role).min(1),
    expires: int,
    destination: z.enum(["local", "model", "project"]).default("local"),
    tree: z.string().min(1),
    task: id.optional(),
    run: id.optional(),
    snapshot: id.optional(),
    environment: id.optional(),
    toolVersion: id.optional(),
    epoch: int.default(0),
    wiki: z.boolean().default(false),
    mapper: z.boolean().default(false),
    shareKinds: z.array(id).default([]),
    bodyKinds: z.array(id).default([]),
    sourceEpoch: id.optional(),
    origin: id.optional(),
    workspace: id.optional(),
    hubAgent: id.optional(),
    hubUrl: z
      .string()
      .regex(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/modern$/)
      .optional(),
    journal: z
      .object({ issuer: id, startAfter: int, types: z.array(id).max(32) })
      .strict()
      .optional(),
  })
  .strict();
export type Binding = z.infer<typeof binding>;
export type Principal = Binding & { grant: string; session: string; stream: string; actor: string };
export type Login = { root: string; token: string };
export type Meta = {
  project: string;
  authority: string;
  source: string;
  generation: number;
  revision: number;
  policy: string;
  marker: string;
};
export const secret = () => randomBytes(32).toString("base64url");

const tables = `
CREATE TABLE config(project TEXT PRIMARY KEY,authority TEXT,source TEXT,marker TEXT,generation INTEGER,revision INTEGER,policy TEXT);
CREATE TABLE permits(grant_id TEXT PRIMARY KEY,proof TEXT UNIQUE,profile TEXT,active INTEGER);
CREATE TABLE actors(principal TEXT PRIMARY KEY,actor TEXT UNIQUE);
CREATE TABLE sessions(sid TEXT PRIMARY KEY,identity TEXT UNIQUE);
CREATE TABLE streams(stream TEXT PRIMARY KEY,identity TEXT UNIQUE);
CREATE TABLE routes(tree TEXT,host TEXT,native TEXT,child TEXT,grant_id TEXT REFERENCES permits,PRIMARY KEY(tree,host,native,child));
CREATE TABLE receipts(grant_id TEXT,key TEXT,fingerprint TEXT,value TEXT,PRIMARY KEY(grant_id,key));
CREATE TABLE vaults(actor TEXT PRIMARY KEY, vault TEXT UNIQUE, incarnation TEXT, fence INTEGER, head INTEGER, retention INTEGER, witness TEXT);
CREATE TABLE copies(vault TEXT,eid TEXT,shared TEXT UNIQUE,PRIMARY KEY(vault,eid));
CREATE TABLE suppression(vault TEXT, source TEXT, PRIMARY KEY(vault,source));
CREATE TABLE works(work TEXT PRIMARY KEY, owner TEXT, generation INTEGER, modules TEXT, channel TEXT, active INTEGER, uses_json TEXT);
CREATE TABLE dependencies(work TEXT REFERENCES works, family TEXT, edition TEXT, property TEXT, basis TEXT, until_ms INTEGER, evidence TEXT,
  UNIQUE(work,family,edition,property,basis));
CREATE TABLE exchanges(id TEXT PRIMARY KEY, change_id TEXT, work TEXT, generation INTEGER, producer TEXT, recipient TEXT,
  reasons TEXT, publication INTEGER, contact INTEGER, outcome TEXT, UNIQUE(change_id,work,generation));
CREATE TABLE messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE,exchange_id TEXT,work TEXT,generation INTEGER,
  sender TEXT,recipient TEXT,modules TEXT,body TEXT,issued INTEGER,parent TEXT,ask INTEGER,acked INTEGER,disposition TEXT,
  interval_ms INTEGER,deadline INTEGER,last_slot INTEGER,hub_id TEXT);
CREATE TABLE signals(id TEXT PRIMARY KEY, message TEXT, recipient TEXT, slot INTEGER, queued INTEGER, status TEXT, attempted INTEGER,
  seen INTEGER, UNIQUE(message,slot));
CREATE TABLE hub_queue(id TEXT PRIMARY KEY, op TEXT, actor TEXT, args TEXT, result TEXT, local_id TEXT,workspace TEXT);
CREATE TABLE families(family TEXT PRIMARY KEY, owner TEXT, suite TEXT, serial INTEGER, scopes TEXT);
CREATE TABLE editions(edition TEXT PRIMARY KEY, family TEXT, digest TEXT, data BLOB, descriptor TEXT, withdrawn INTEGER);
CREATE TABLE publications(id TEXT PRIMARY KEY, family TEXT, track TEXT, serial INTEGER, edition TEXT, previous TEXT, issued INTEGER, issuer TEXT,
  reason TEXT, kind TEXT, UNIQUE(family,serial));
CREATE TABLE heads(family TEXT, track TEXT, publication TEXT REFERENCES publications, PRIMARY KEY(family,track));
CREATE TABLE manifests(run TEXT PRIMARY KEY, work TEXT, owner TEXT, digest TEXT, descriptor TEXT);
CREATE TABLE attempts(work TEXT PRIMARY KEY, run TEXT, generation INTEGER, owner TEXT);
CREATE TABLE history(id TEXT PRIMARY KEY, kind TEXT, actor TEXT, at INTEGER, data TEXT);
CREATE TABLE source_positions(work TEXT,family TEXT,checked INTEGER,reviewed INTEGER,PRIMARY KEY(work,family));
CREATE TABLE source_reviews(work TEXT,family TEXT,serial INTEGER,generation INTEGER,disposition TEXT,PRIMARY KEY(work,family,serial,generation));
CREATE TABLE tracked(family TEXT PRIMARY KEY,path TEXT,digest TEXT,observed TEXT,version INTEGER);
CREATE TABLE releases(target TEXT PRIMARY KEY,work TEXT,definition TEXT);
CREATE TABLE proposals(id TEXT PRIMARY KEY,producer TEXT,identity TEXT,publication TEXT);
CREATE TABLE dispositions(exchange_id TEXT,actor TEXT,terms TEXT,PRIMARY KEY(exchange_id,actor));
CREATE TABLE clearance(run TEXT,generation INTEGER,witness TEXT,permit TEXT,expiry INTEGER,PRIMARY KEY(run,generation));
CREATE TABLE impact_links(impact TEXT PRIMARY KEY,change_id TEXT,work TEXT,proof TEXT);
PRAGMA user_version=1;`;

export function openControl(root: string) {
  const filename = join(root, "control.sqlite");
  check(!lstatSync(filename).isSymbolicLink() && (statSync(root).mode & 0o077) === 0, "UNAVAILABLE");
  const db = new DatabaseSync(filename);
  db.exec(
    "PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; PRAGMA busy_timeout=2000; PRAGMA synchronous=FULL; PRAGMA temp_store=MEMORY;",
  );
  return db;
}

export function initialize(
  root: string,
  source: string,
  options: z.input<typeof policy> = {},
  marker = "",
): Login {
  const p = policy.parse(options);
  const base = realpathSync(source);
  const parent = realpathSync(dirname(root));
  for (let path = parent; ; path = dirname(path)) {
    check(path !== base && !existsSync(join(path, ".git")), "INVALID");
    if (path === dirname(path)) break;
  }
  mkdirSync(root, { mode: 0o700 });
  const db = new DatabaseSync(join(root, "control.sqlite"));
  const token = secret();
  try {
    db.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;" + tables);
    db.prepare("INSERT INTO config VALUES (?,?,?,?,1,1,?)").run(uid(), uid(), base, marker, canonical(p));
    const owner: Principal = {
      ...binding.parse({
        principal: uid(),
        host: "host",
        native: uid(),
        tree: base,
        roles: ["owner"],
        expires: Number.MAX_SAFE_INTEGER,
      }),
      grant: uid(),
      session: uid(),
      actor: uid(),
      stream: uid(),
    };
    db.prepare("INSERT INTO permits VALUES (?,?,?,1)").run(owner.grant, sha(token), canonical(owner));
    db.exec("COMMIT");
    return { root: realpathSync(root), token };
  } finally {
    db.close();
  }
}

export class Context extends Sql {
  readonly root: string;
  readonly user: Principal;
  readonly meta: Meta;
  readonly policy: Policy;
  readonly clock: () => number;
  constructor(db: DatabaseSync, login: Login, clock: () => number) {
    super(db);
    this.root = login.root;
    this.clock = clock;
    const row = this.one<{ profile: string }>(
      "SELECT profile FROM permits WHERE proof=? AND active=1",
      sha(login.token),
    );
    check(row, "UNAUTHENTICATED");
    this.user = JSON.parse(row.profile);
    this.meta = this.need<Meta>("SELECT * FROM config");
    this.policy = policy.parse(JSON.parse(this.meta.policy));
    this.fresh();
  }
  fresh() {
    check(this.user.expires > this.clock(), "REAUTHORIZE");
  }
  require(...roles: Role[]) {
    check(
      roles.some((r) => this.user.roles.includes(r)),
      "UNAUTHENTICATED",
    );
  }
  enabled(feature: z.infer<typeof features>) {
    return this.policy.features.includes(feature);
  }
  feature(feature: z.infer<typeof features>) {
    check(this.enabled(feature), "UNSUPPORTED");
  }
  once<T>(key: string, input: unknown, op: () => T): T {
    id.parse(key);
    const fingerprint = sha(canonical(input));
    const previous = this.one<{ fingerprint: string; value: string }>(
      "SELECT * FROM receipts WHERE grant_id=? AND key=?",
      this.user.grant,
      key,
    );
    if (previous) {
      check(previous.fingerprint === fingerprint, "KEY_REUSED");
      return JSON.parse(previous.value);
    }
    const value = op();
    this.run("INSERT INTO receipts VALUES (?,?,?,?)", this.user.grant, key, fingerprint, canonical(value));
    return value;
  }
  log(kind: string, data: unknown) {
    const event = uid();
    this.run(
      "INSERT INTO history VALUES (?,?,?,?,?)",
      event,
      kind,
      this.user.principal,
      this.clock(),
      canonical(data),
    );
    return event;
  }
}

// One owner-local authority. Its reserved SQLite writer lock serializes reads,
// revocation, archive retention and response release. Never await network IO here.
export function atomic<T>(login: Login, operation: (ctx: Context) => T, clock = Date.now): T {
  const db = openControl(login.root);
  try {
    db.exec("BEGIN IMMEDIATE");
    const ctx = new Context(db, login, clock);
    const result = operation(ctx);
    check(!(result instanceof Promise));
    ctx.fresh();
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}

function intern(ctx: Context, table: "sessions" | "streams", column: "sid" | "stream", identity: unknown) {
  const key = sha(canonical(identity));
  const old = ctx.one<{ v: string }>("SELECT " + column + " AS v FROM " + table + " WHERE identity=?", key);
  if (old) return old.v;
  const value = uid();
  ctx.run("INSERT INTO " + table + " VALUES (?,?)", value, key);
  return value;
}

export function grant(owner: Login, input: z.input<typeof binding>) {
  return atomic(owner, (ctx) => {
    ctx.require("owner");
    const p = binding.parse(input);
    check(!p.roles.includes("owner") && p.expires > ctx.clock());
    if (p.destination === "model")
      check(
        p.roles.every((role) => ["read", "team", "report", "coordinate"].includes(role)),
        "UNAUTHENTICATED",
      );
    p.tree = realpathSync(p.tree);
    check((!p.workspace && !p.hubAgent && !p.journal && !p.hubUrl) || (p.workspace && p.hubAgent));
    check(p.principal !== "workspace" || !p.roles.includes("report"));
    check(!p.wiki || (p.roles.includes("coordinate") && ctx.enabled("coordinate")));
    let actor = ctx.one<{ actor: string }>("SELECT actor FROM actors WHERE principal=?", p.principal)?.actor;
    if (!actor) {
      actor = uid();
      ctx.run("INSERT INTO actors VALUES (?,?)", p.principal, actor);
    }
    const session = intern(ctx, "sessions", "sid", [
      actor,
      p.device,
      p.tree,
      p.host,
      p.native,
      p.child ?? "",
    ]);
    const stream = intern(ctx, "streams", "stream", [session, p.producer, p.sourceEpoch ?? null]);
    const user: Principal = { ...p, session, actor, stream, grant: uid() };
    const token = secret();
    ctx.run("INSERT INTO permits VALUES (?,?,?,1)", user.grant, sha(token), canonical(user));
    if (p.wiki) {
      const keys = [p.tree, p.host, p.native, p.child ?? ""];
      const old = ctx.one<{ profile: string }>(
        "SELECT profile FROM routes JOIN permits USING(grant_id) WHERE tree=? AND host=? AND native=? AND child=? AND active=1",
        ...keys,
      );
      check(!old, "FENCED");
      ctx.run(
        "INSERT INTO routes VALUES (?,?,?,?,?) ON CONFLICT DO UPDATE SET grant_id=excluded.grant_id",
        ...keys,
        user.grant,
      );
    }
    return { root: owner.root, token, grant: user.grant, session };
  });
}
export function revoke(owner: Login, permit: string) {
  atomic(owner, (ctx) => {
    ctx.require("owner");
    check(permit !== ctx.user.grant);
    ctx.run("UPDATE permits SET active=0 WHERE grant_id=?", id.parse(permit));
  });
}
export function configure(owner: Login, next: z.input<typeof policy>) {
  atomic(owner, (ctx) => {
    ctx.require("owner");
    ctx.run("UPDATE config SET policy=?,generation=generation+1", canonical(policy.parse(next)));
  });
}
