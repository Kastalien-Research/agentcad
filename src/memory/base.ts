import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { z } from "zod";

export class Refusal extends Error {}
export function requireThat(value: unknown, reason = "INVALID"): asserts value {
  if (!value) throw new Refusal(reason);
}
export const uuid = () => randomUUID() as string;
export const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export const opaque = (secret: string, data: unknown) =>
  createHmac("sha256", secret).update(stable(data)).digest("hex");
export function stable(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return (
      "{" +
      Object.keys(obj)
        .filter((k) => obj[k] !== undefined)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + stable(obj[k]))
        .join(",") +
      "}"
    );
  }
  requireThat(value !== undefined && (typeof value !== "number" || Number.isSafeInteger(value)));
  return JSON.stringify(value);
}

export const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,119}$/);
export const identifier = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9_.:-]*)*$/)
  .max(300);
export const integer = z.number().int().safe().nonnegative();
export const label = z
  .string()
  .min(1)
  .max(640)
  .refine((s) => s.trim().length > 0 && [...s].every((c) => c.codePointAt(0)! >= 32 || c === "\n" || c === "\t"));
export const role = z.enum([
  "reader",
  "reporter",
  "host",
  "executor",
  "coordinator",
  "publisher",
  "verifier",
  "importer",
  "evaluator",
]);
export type Role = z.infer<typeof role>;
export const rights = z.enum([
  "capture",
  "bodies",
  "binary",
  "private",
  "project",
  "publish",
  "sql",
  "state",
  "evidence",
  "tools",
  "topics",
  "packets",
  "model",
  "coordination",
  "registry",
  "imports",
]);
export type Right = z.infer<typeof rights>;
export const session = z
  .object({
    actor: id,
    host: z.enum(["codex", "claude", "cooperating"]),
    native: id,
    child: id.or(z.literal("")).default(""),
    worktree: z.string(),
    tree: id,
    environment: id,
    toolVersion: id,
    task: id.optional(),
    run: id.optional(),
    attempt: integer.optional(),
    expires: integer,
    adapter: id,
    destination: z.enum(["local", "model"]).default("local"),
  })
  .strict();
export type Session = z.infer<typeof session> & { sid: string };
export type Binding = Session & { tokenId: string; role: Role; rights: Right[]; until: number };
export type Project = { id: string; root: string; state: string; worktree: string };
export type Settings = {
  project: string;
  root: string;
  issuer: string;
  secret: string;
  intervalMs: number;
  windowMs: number;
  retentionMs: number;
  quota: number;
  features: Right[];
};
const options = z
  .object({
    intervalMs: integer.min(100).default(30_000),
    windowMs: integer.min(100).default(120_000),
    retentionMs: integer.positive().default(30 * 86_400_000),
    quota: integer.positive().default(64 * 1024 * 1024),
    features: rights.array().default([]),
  })
  .strict();
export const homeFor = (p: Project) => join(p.state, id.parse(p.id), "memory-v1");

export class Sql {
  readonly db: DatabaseSync;
  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000;
      PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; PRAGMA temp_store=MEMORY;`);
  }
  exec(sql: string) {
    this.db.exec(sql);
  }
  run(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).run(...args);
  }
  one<T>(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }
  all<T>(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).all(...args) as T[];
  }
  tx<T>(op: () => T): T {
    this.exec("BEGIN IMMEDIATE");
    try {
      const result = op();
      requireThat(!(result instanceof Promise));
      this.exec("COMMIT");
      return result;
    } catch (e) {
      this.exec("ROLLBACK");
      throw e;
    }
  }
  close() {
    this.db.close();
  }
}

const schema = `
  PRAGMA journal_mode=DELETE;
  PRAGMA user_version=1;
  CREATE TABLE config(settings TEXT NOT NULL, generation INTEGER NOT NULL);
  CREATE TABLE sessions(sid TEXT PRIMARY KEY, actor TEXT NOT NULL, host TEXT NOT NULL, native TEXT NOT NULL,
    child TEXT NOT NULL, worktree TEXT NOT NULL, expires INTEGER NOT NULL, revoked INTEGER DEFAULT 0,
    binding TEXT NOT NULL, UNIQUE(host,native,child));
  CREATE TABLE grants(token TEXT PRIMARY KEY, sid TEXT REFERENCES sessions(sid), role TEXT NOT NULL,
    rights TEXT NOT NULL, until INTEGER NOT NULL, revoked INTEGER DEFAULT 0);
  CREATE TABLE command(actor TEXT, key TEXT, fingerprint TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(actor,key));
  CREATE TABLE vaults(audience TEXT PRIMARY KEY, vid TEXT UNIQUE, incarnation TEXT, stamp TEXT, retention INTEGER DEFAULT 0);
  CREATE TABLE copies(source TEXT UNIQUE, destination TEXT UNIQUE);
  CREATE TABLE tombstones(vid TEXT, source TEXT, PRIMARY KEY(vid,source));
  CREATE TABLE responsibilities(task TEXT PRIMARY KEY, owner TEXT, generation INTEGER, channel TEXT, modules TEXT,
    assumptions TEXT, scopes TEXT, lease INTEGER);
  CREATE TABLE dependencies(task TEXT REFERENCES responsibilities(task), family TEXT, edition TEXT, property TEXT,
    kind TEXT, since INTEGER, checked INTEGER, reviewed INTEGER, run TEXT,
    UNIQUE(task,family,edition,property,kind,run));
  CREATE TABLE changes(id TEXT PRIMARY KEY, actor TEXT, spec TEXT, happened INTEGER, proposal TEXT, status TEXT);
  CREATE TABLE exchanges(id TEXT PRIMARY KEY, changeId TEXT REFERENCES changes(id), task TEXT, generation INTEGER,
    producer TEXT, recipient TEXT, reasons TEXT, proposed INTEGER, opened INTEGER, decision TEXT, route TEXT,
    UNIQUE(changeId,task,generation));
  CREATE TABLE messages(position INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, exchangeId TEXT REFERENCES exchanges(id),
    author TEXT, recipient TEXT, modules TEXT, body TEXT, kind TEXT, parent TEXT, request TEXT, ack TEXT, whenAt INTEGER,
    nextAt INTEGER, deadline INTEGER, active INTEGER, hubId TEXT);
  CREATE TABLE pings(id TEXT PRIMARY KEY, message TEXT, interval INTEGER, due INTEGER, dispatched INTEGER,
    received INTEGER, error TEXT, reserved INTEGER, UNIQUE(message,interval));
  CREATE TABLE terms(exchangeId TEXT, actor TEXT, body TEXT, evidence TEXT, PRIMARY KEY(exchangeId,actor));
  CREATE TABLE families(id TEXT PRIMARY KEY, owner TEXT, suite TEXT, publishers TEXT, serial INTEGER DEFAULT 0);
  CREATE TABLE editions(id TEXT PRIMARY KEY, family TEXT REFERENCES families(id), content BLOB, descriptor TEXT);
  CREATE TABLE releases(id TEXT PRIMARY KEY, family TEXT, serial INTEGER, track TEXT, edition TEXT REFERENCES editions(id),
    issuer TEXT, at INTEGER, reason TEXT, kind TEXT, predecessor TEXT, UNIQUE(family,serial));
  CREATE TABLE manifests(id TEXT PRIMARY KEY, spec TEXT, digest TEXT, owner TEXT);
  CREATE TABLE active(stream TEXT PRIMARY KEY, run TEXT, generation INTEGER, attempt INTEGER, owner TEXT);
  CREATE TABLE loads(run TEXT, attempt INTEGER, actor TEXT, edition TEXT, digest TEXT, receipt TEXT,
    PRIMARY KEY(run,attempt,actor,edition));
  CREATE TABLE proofs(id TEXT PRIMARY KEY, proof TEXT, expires INTEGER);
  CREATE TABLE acceptances(id TEXT PRIMARY KEY, proof TEXT, accepted INTEGER);
  CREATE TABLE reports(id TEXT PRIMARY KEY, details TEXT);
  CREATE TABLE tracked(id TEXT PRIMARY KEY, family TEXT, actor TEXT, file TEXT, digest TEXT, generation INTEGER);
  CREATE TABLE bridge(id TEXT PRIMARY KEY, changeId TEXT, state TEXT);
`;

/** Trusted launcher/control surface. Never exposed as a model tool. */
export class Desk extends Sql {
  readonly home: string;
  readonly clock: () => number;
  static initialize(p: Project, config: z.input<typeof options> = {}) {
    const settings = options.parse(config);
    const home = homeFor(p);
    const root = realpathSync(p.root);
    mkdirSync(p.state, { recursive: true, mode: 0o700 });
    const rel = relative(root, realpathSync(p.state));
    requireThat(rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel));
    mkdirSync(join(p.state, p.id), { recursive: true, mode: 0o700 });
    requireThat(!lstatSync(join(p.state, p.id)).isSymbolicLink());
    mkdirSync(home, { mode: 0o700 });
    const file = join(home, "authority.sqlite");
    writeFileSync(file, "", { mode: 0o600, flag: "wx" });
    const db = new Sql(file);
    try {
      db.exec(schema);
      const issuer = uuid();
      db.run(
        "INSERT INTO config VALUES (?,1)",
        stable({
          ...settings,
          project: p.id,
          root,
          issuer,
          secret: randomBytes(32).toString("hex"),
        }),
      );
      writeFileSync(join(home, "issuer"), issuer, { mode: 0o600, flag: "wx" });
      if (settings.features.includes("coordination")) {
        writeFileSync(join(home, "..", "review-authority"), issuer, { mode: 0o600, flag: "wx" });
      }
    } finally {
      db.close();
    }
    return home;
  }
  constructor(home: string, clock = Date.now) {
    const file = join(home, "authority.sqlite");
    requireThat(
      existsSync(file) && !lstatSync(file).isSymbolicLink() && (lstatSync(home).mode & 0o077) === 0,
      "UNAVAILABLE",
    );
    super(file);
    this.home = home;
    this.clock = clock;
    requireThat(
      this.one<{ user_version: number }>("PRAGMA user_version")?.user_version === 1 &&
        readFileSync(join(home, "issuer"), "utf8") === this.config.issuer,
      "UNAVAILABLE",
    );
  }
  get config(): Settings {
    return JSON.parse(this.one<{ settings: string }>("SELECT settings FROM config")!.settings);
  }
  get generation() {
    return this.one<{ generation: number }>("SELECT generation FROM config")!.generation;
  }
  configure(flag: Right, enabled: boolean) {
    this.tx(() => {
      const c = this.config;
      const features = new Set(c.features);
      if (enabled) features.add(rights.parse(flag));
      else features.delete(rights.parse(flag));
      // Once opted in, absence of the authority is a failed scoped check.
      // Keep the marker on suspension so loss of access cannot grant edits.
      if (flag === "coordination" && enabled) {
        const marker = join(this.home, "..", "review-authority");
        if (!existsSync(marker)) writeFileSync(marker, c.issuer, { mode: 0o600, flag: "wx" });
        requireThat(!lstatSync(marker).isSymbolicLink() && readFileSync(marker, "utf8") === c.issuer, "FENCED");
      }
      this.run("UPDATE config SET settings=?, generation=generation+1", stable({ ...c, features: [...features] }));
    });
  }
  bind(input: z.input<typeof session>) {
    const b = session.parse(input);
    requireThat(b.expires > this.clock() && realpathSync(b.worktree) === b.worktree);
    const sid = uuid();
    this.run(
      "INSERT INTO sessions(sid,actor,host,native,child,worktree,expires,binding) VALUES (?,?,?,?,?,?,?,?)",
      sid,
      b.actor,
      b.host,
      b.native,
      b.child,
      b.worktree,
      b.expires,
      stable(b),
    );
    return sid;
  }
  issue(sid: string, principalRole: Role, permissions: Right[], until?: number) {
    const bound = this.bound(sid);
    const token = randomBytes(32).toString("hex");
    this.run(
      "INSERT INTO grants(token,sid,role,rights,until) VALUES(?,?,?,?,?)",
      sha(token),
      bound.sid,
      role.parse(principalRole),
      stable(rights.array().parse(permissions)),
      Math.min(until ?? bound.expires, bound.expires),
    );
    return token;
  }
  revoke(token: string) {
    this.tx(() => {
      this.run("UPDATE grants SET revoked=1 WHERE token=?", sha(token));
    });
  }
  detach(sid: string) {
    this.tx(() => {
      this.run("UPDATE sessions SET revoked=1 WHERE sid=?", sid);
    });
  }
  bound(sid: string): Session {
    const data = this.one<{ binding: string }>(
      "SELECT binding FROM sessions WHERE sid=? AND expires>? AND revoked=0",
      sid,
      this.clock(),
    );
    requireThat(data, "UNAUTHENTICATED");
    return { ...session.parse(JSON.parse(data.binding)), sid };
  }
  auth(token: string, roles: Role[], ...needs: Right[]): Binding {
    const tokenId = sha(token);
    const grant = this.one<{ sid: string; role: Role; rights: string; until: number }>(
      "SELECT * FROM grants WHERE token=? AND revoked=0 AND until>?",
      tokenId,
      this.clock(),
    );
    requireThat(grant && roles.includes(grant.role), "UNAUTHENTICATED");
    const b = this.bound(grant.sid);
    const allowed = rights
      .array()
      .parse(JSON.parse(grant.rights))
      .filter((r) => this.config.features.includes(r));
    if (b.destination === "model") needs.push("model");
    requireThat(
      needs.every((n) => allowed.includes(n)),
      "UNSUPPORTED",
    );
    return { ...b, tokenId, rights: allowed, role: grant.role, until: grant.until };
  }
  /** Only for operational commands. Archive receipts must follow payload withdrawal. */
  command<T>(
    token: string,
    roles: Role[],
    need: Right,
    key: string,
    method: string,
    request: unknown,
    body: (binding: Binding) => T,
  ): T {
    return this.tx(() => {
      const b = this.auth(token, roles, need);
      const fingerprint = opaque(this.config.secret, [b.sid, b.role, method, request]);
      const old = this.one<{ fingerprint: string; result: string }>(
        "SELECT * FROM command WHERE actor=? AND key=?",
        b.actor,
        id.parse(key),
      );
      if (old) {
        requireThat(old.fingerprint === fingerprint, "KEY_REUSED");
        return JSON.parse(old.result) as T;
      }
      const result = body(b);
      this.auth(token, roles, need);
      this.run("INSERT INTO command VALUES (?,?,?,?)", b.actor, key, fingerprint, stable(result));
      return result;
    });
  }
}
