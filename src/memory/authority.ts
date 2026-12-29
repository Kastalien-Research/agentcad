import { realpathSync } from "node:fs";
import { join } from "node:path";
import { Store, type Data, canonical, hash, key, privateRoot, random, secret, integer, id, oneOf, list, object, treeIdentity, requireThat } from "./kernel.js";
import { registrySchema } from "./registry-schema.js";

export const features = "contacts registry capture bodies import publish team sql state inject evidence tools topics";
const rights = "contacts registry publish seal consume verify capture executor import read report export witness";
const roles: Record<string, string> = {
  agent: "contacts registry publish seal read report",
  host: "capture consume witness",
  executor: "executor consume",
  importer: "import",
  verifier: "verify",
  reader: "read export",
};
export const fileName = "authority.sqlite";
export type Clock = () => number;
export interface Grant {
  role: string; actor: string; tree: string; host: string; native: string;
  child?: string; rights: string[]; expires: number;
  audience?: string; task?: string; run?: string;
  environment?: string; snapshot?: string; destination?: string;
}

const schema = `
CREATE TABLE control(
  id INTEGER PRIMARY KEY CHECK(id=1), uid TEXT UNIQUE, project TEXT, salt TEXT,
  features TEXT, epoch INTEGER, interval_ms INTEGER, window_ms INTEGER, version INTEGER
);
CREATE TABLE grants(
  digest TEXT PRIMARY KEY, actor TEXT, role TEXT, tree TEXT, tree_id TEXT,
  host TEXT, native TEXT, child TEXT, rights TEXT, expires INTEGER, revoked INTEGER DEFAULT 0,
  audience TEXT, task TEXT, run TEXT, environment TEXT, snapshot TEXT, destination TEXT
);
CREATE TABLE receipts(
  principal TEXT, request TEXT, digest TEXT, op TEXT, response TEXT,
  PRIMARY KEY(principal,request)
);
CREATE TABLE vaults(
  id TEXT PRIMARY KEY, alias TEXT UNIQUE, owner TEXT, incarnation TEXT UNIQUE,
  generation INTEGER, cut INTEGER, policy TEXT, suppression INTEGER, paused INTEGER DEFAULT 0
);
CREATE TABLE fences(vault TEXT, mark TEXT, PRIMARY KEY(vault,mark));
CREATE TABLE publications(source TEXT, target TEXT, sid TEXT, tid TEXT,
  PRIMARY KEY(source,target,sid), UNIQUE(target,tid));
CREATE TABLE approvals(source TEXT, target TEXT, kinds TEXT, expires INTEGER,
  PRIMARY KEY(source,target));
CREATE TABLE catalog(name TEXT PRIMARY KEY, description TEXT, tags TEXT, version TEXT, is_check INTEGER);
CREATE TABLE watch(source TEXT PRIMARY KEY, producer TEXT, path TEXT, digest TEXT, checked INTEGER);
CREATE TABLE exposure(
  id TEXT PRIMARY KEY, principal TEXT, vault TEXT, cut INTEGER, epoch INTEGER,
  scope TEXT, digest TEXT, stage TEXT, details TEXT, expires INTEGER
);
` + registrySchema;

export class Authority {
  readonly root: string;
  readonly db: Store;
  readonly now: Clock;
  constructor(directory: string, now: Clock = Date.now) {
    this.root = privateRoot(directory);
    this.db = new Store(join(this.root, fileName));
    this.now = now;
    this.control();
  }
  control() {
    const row = this.db.one("SELECT * FROM control WHERE id=1");
    requireThat(row && row.version === 1, "UNAVAILABLE");
    return row;
  }
  enabled(flag: string) { return this.control().features.split(",").includes(flag); }
  require(flag: string) { requireThat(this.enabled(flag), "UNSUPPORTED"); }
  close() { this.db.close(); }
  session(token: string, cwd: string) {
    const digest = hash(token);
    const principal = this.authenticate(digest, cwd);
    return new Session(this, principal, cwd);
  }
  authenticate(digest: string, cwd: string) {
    const row = this.db.one("SELECT * FROM grants WHERE digest=? AND revoked=0 AND expires>?", digest, this.now());
    requireThat(row && row.tree_id === treeIdentity(cwd), "UNAUTHENTICATED");
    return row;
  }
  bump() { this.db.run("UPDATE control SET epoch=epoch+1"); }
}

// Only the owner-side launcher can invoke this interface. Do not forward it
// to either protocol router, including on an administrative session.
export class Owner extends Authority {
  static initialize(directory: string, project: string, flags: string[] = [], intervalMs = 30_000, windowMs = 120_000) {
    const enabled = list(flags, f => oneOf(f, features)).join(",");
    id(project);
    integer(intervalMs, 100);
    integer(windowMs, intervalMs);
    const root = privateRoot(directory, true);
    const db = new Store(join(root, fileName), true);
    const uid = random();
    try {
      db.transaction(() => {
        db.db.exec(schema);
        db.run("INSERT INTO control VALUES (1,?,?,?,?,1,?,?,1)", uid, project, secret(), enabled, intervalMs, windowMs);
      });
    } finally { db.close(); }
    return uid;
  }
  configure(flags: string[]) {
    const enabled = list(flags, f => oneOf(f, features)).join(",");
    this.db.run("UPDATE control SET features=?, epoch=epoch+1", enabled);
  }
  issue(input: Grant) {
    object(input, "role actor tree host native child rights expires audience task run environment snapshot destination");
    const token = secret();
    const tree = realpathSync(input.tree);
    const role = oneOf(input.role, Object.keys(roles).join(" "));
    const supplied = list(input.rights, r => oneOf(oneOf(r, rights), roles[role]));
    const who = [tree, id(input.host), id(input.native), input.child ? id(input.child) : ""];
    const actor = id(input.actor);
    requireThat(actor !== "workspace");
    const expires = integer(input.expires, this.now() + 1);
    const aid = input.audience ? id(input.audience) : null;
    this.db.transaction(() => {
      const prior = this.db.one("SELECT actor FROM grants WHERE tree=? AND host=? AND native=? AND child=? AND actor<>?", ...who, actor);
      requireThat(!prior, "FENCED");
      const audience = aid && this.db.one("SELECT * FROM vaults WHERE alias=?", aid);
      requireThat(!aid || (audience && (!audience.owner || audience.owner === actor)), "UNAVAILABLE");
      if (supplied.includes("export")) requireThat(input.destination === "export", "UNAUTHENTICATED");
      if (supplied.some(r => ["capture", "executor", "report", "import", "read", "export", "witness"].includes(r))) {
        requireThat(audience, "UNAVAILABLE");
      }
      this.db.run(`INSERT INTO grants
        (digest,actor,role,tree,tree_id,host,native,child,rights,expires,audience,task,run,environment,snapshot,destination)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, hash(token), actor, role, tree, treeIdentity(tree), ...who.slice(1),
      supplied.join(","), expires, aid, ...[input.task, input.run, input.environment, input.snapshot].map(v => v ? id(v) : null),
      oneOf(input.destination ?? "local", "local model export"));
    });
    return token;
  }
  revoke(digest: string) {
    this.db.transaction(() => {
      requireThat(this.db.run("UPDATE grants SET revoked=1 WHERE digest=?", digest).changes, "UNAVAILABLE");
      this.db.run("DELETE FROM exposure WHERE principal=?", digest);
      this.bump();
    });
  }
}

export class Session {
  readonly authority: Authority;
  readonly principal: Data;
  readonly cwd: string;
  constructor(authority: Authority, principal: Data, cwd: string) {
    this.authority = authority;
    this.principal = principal;
    this.cwd = cwd;
  }
  get now() { return this.authority.now(); }
  get db() { return this.authority.db; }
  get actor(): string { return this.principal.actor; }
  can(right: string) { return this.principal.rights.split(",").includes(right); }
  check(right: string) {
    this.authority.authenticate(this.principal.digest, this.cwd);
    requireThat(this.can(right), "UNAUTHENTICATED");
  }
  // Receipts in this database are exclusively for retained coordination
  // records. History receipts and equality keys live and die with their view.
  change(name: string, request: string, data: Data, right: string, apply: () => Data) {
    return this.db.transaction(() => {
      this.check(right);
      const args = [this.principal.digest, id(request)];
      const digest = key(this.authority.control().salt, [name, data]);
      const previous = this.db.one("SELECT * FROM receipts WHERE principal=? AND request=?", ...args);
      if (previous) {
        requireThat(previous.digest === digest, "KEY_REUSED");
        return JSON.parse(previous.response);
      }
      const response = apply();
      this.check(right);
      this.db.run("INSERT INTO receipts VALUES (?,?,?,?,?)", ...args, digest, name, JSON.stringify(response));
      return response;
    });
  }
}
