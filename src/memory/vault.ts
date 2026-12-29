import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Authority, Owner } from "./authority.js";
import { type Data, Store, canonical, hash, id, integer, key, list, object, oneOf, random, requireThat } from "./kernel.js";

export const kinds = [
  "opened", "resumed", "closed", "reset", "input", "answer", "stop", "proposal", "permission",
  "denied", "dispatched", "timeout", "returned", "error", "test_result", "measurement", "effect",
  "report", "claim", "challenge", "ground", "association", "observed_read", "hub_post", "hub_change", "gap",
].join(" ");

const schema = `
CREATE TABLE state(uid TEXT PRIMARY KEY, incarnation TEXT, cut INTEGER, generation INTEGER, suppression INTEGER);
CREATE TABLE sessions(
  sid TEXT PRIMARY KEY, actor TEXT, host TEXT, task TEXT, run TEXT, tree TEXT, child INTEGER,
  opened INTEGER, closed INTEGER, epoch INTEGER DEFAULT 0, capabilities TEXT
);
CREATE TABLE streams(
  stream TEXT PRIMARY KEY, sid TEXT REFERENCES sessions, provenance TEXT, next_pos INTEGER,
  fence INTEGER, expires INTEGER, retired INTEGER DEFAULT 0
);
CREATE TABLE receipt(
  stream TEXT REFERENCES streams, pos INTEGER, last INTEGER, nonce TEXT, native TEXT, digest TEXT, logical TEXT,
  eid TEXT, status TEXT, PRIMARY KEY(stream,pos), UNIQUE(stream,nonce)
);
CREATE TABLE events(
  seq INTEGER PRIMARY KEY, eid TEXT UNIQUE, sid TEXT REFERENCES sessions, stream TEXT REFERENCES streams,
  native TEXT UNIQUE, pos INTEGER, span INTEGER, turn TEXT, step TEXT, action TEXT, call TEXT,
  observed INTEGER, admitted INTEGER, expires INTEGER, epoch INTEGER, kind TEXT, provenance TEXT,
  scope TEXT, task TEXT, run TEXT, origin TEXT, fields TEXT, media TEXT, fidelity TEXT, bytes INTEGER, digest TEXT
);
CREATE INDEX session_order ON events(sid,seq);
CREATE INDEX expiry ON events(expires);
CREATE INDEX by_action ON events(action);
CREATE TABLE parts(eid TEXT REFERENCES events(eid) ON DELETE CASCADE, part INTEGER,
  payload BLOB CHECK(length(payload)<=65536), PRIMARY KEY(eid,part));
CREATE TABLE edges(
  source TEXT REFERENCES events(eid) ON DELETE CASCADE, relation TEXT, target TEXT REFERENCES events(eid) ON DELETE CASCADE,
  PRIMARY KEY(source,relation,target)
);
CREATE INDEX reverse_edge ON edges(target);
CREATE TABLE veto(eid TEXT PRIMARY KEY, status TEXT);
CREATE TABLE imports(workspace TEXT PRIMARY KEY, epoch TEXT, fence INTEGER, start INTEGER, cursor INTEGER, head INTEGER, expires INTEGER);
CREATE TABLE cuts(token TEXT PRIMARY KEY, principal TEXT, cut INTEGER, epoch INTEGER, until INTEGER, kind TEXT, payload TEXT);
CREATE VIRTUAL TABLE docs USING fts5(body, tokenize='unicode61');
INSERT INTO docs(docs,rank) VALUES('secure-delete',1);
`;

export function policy(raw: Data) {
  const p = object(raw, "kinds bodies binary ttlMs quota model labels");
  const allowed = list(p.kinds, k => oneOf(k, kinds));
  requireThat(allowed.length);
  const bodies = list(p.bodies ?? [], k => oneOf(k, allowed.join(" ")));
  const binary = list(p.binary ?? [], k => oneOf(k, bodies.join(" ")));
  const labels = list(p.labels ?? [], v => id(v));
  return { kinds: allowed, bodies, binary, ttlMs: integer(p.ttlMs, 1000, 3660 * 86400000),
    quota: integer(p.quota ?? 64 * 1024 * 1024, 1, 1024 ** 4), model: p.model === true, labels };
}

export function createVault(a: Owner, alias: string, owner: string | null, access: Data) {
  const config = policy(access);
  const uid = random();
  const incarnation = random();
  id(alias);
  if (owner !== null) id(owner);
  const db = new Store(join(a.root, uid + ".sqlite"), true);
  try {
    db.transaction(() => {
      db.db.exec(schema);
      db.run("INSERT INTO state VALUES(?,?,0,1,0)", uid, incarnation);
    });
  } finally { db.close(); }
  a.db.run("INSERT INTO vaults(id,alias,owner,incarnation,generation,cut,policy,suppression) VALUES(?,?,?,?,1,0,?,0)",
    uid, alias, owner, incarnation, canonical(config));
  return { alias, uid };
}

export function grantPublication(a: Owner, from: string, to: string, classes: string[], expires: number) {
  a.require("publish");
  const source = lookup(a, from);
  const target = lookup(a, to);
  requireThat(source.owner && !target.owner && from !== to);
  // Only independently meaningful approved classes can be copied. Derived
  // reports require new citations in the destination audience.
  const approved = list(classes, k => oneOf(k, "opened resumed closed reset proposal denied returned timeout dispatched error test_result measurement effect gap"));
  a.db.transaction(() => {
    requireThat(!a.db.one("SELECT 1 FROM publications WHERE source=? AND target<>?", source.id, target.id), "FENCED");
    a.db.run("DELETE FROM approvals WHERE source=?", source.id);
    a.db.run("INSERT INTO approvals VALUES(?,?,?,?)", source.id, target.id, canonical(approved), integer(expires, a.now() + 1));
    a.bump();
  });
}

function lookup(a: Authority, alias: string) {
  const row = a.db.one("SELECT * FROM vaults WHERE alias=? AND paused=0", id(alias));
  requireThat(row, "UNAVAILABLE");
  return row;
}
export type Slot = "v" | "team";
export class Vault {
  readonly a: Authority;
  readonly slot: Slot;
  readonly meta: Data;
  readonly config: ReturnType<typeof policy>;
  readonly prefix: string;
  constructor(a: Authority, row: Data, slot: Slot) {
    this.a = a;
    this.slot = slot;
    this.meta = row;
    this.config = policy(JSON.parse(row.policy));
    const c = a.control();
    this.prefix = ["ucmem:/" , c.uid, c.project, row.id, row.incarnation, "e", ""].join("/");
  }
  get db() { return this.a.db; }
  ref(eid: string) { return this.prefix + eid + "/r1"; }
  resolve(ref: string) {
    requireThat(typeof ref === "string" && ref.startsWith(this.prefix) && ref.endsWith("/r1"), "UNAVAILABLE");
    const eid = ref.slice(this.prefix.length, -3);
    requireThat(/^[\da-f-]{36}$/.test(eid), "UNAVAILABLE");
    return eid;
  }
  event(ref: string) {
    const row = this.db.one(`SELECT * FROM ${this.slot}.events WHERE eid=? AND expires>?`, this.resolve(ref), this.a.now());
    requireThat(row, "UNAVAILABLE");
    return row;
  }
  sync() {
    const state = this.db.one(`SELECT * FROM ${this.slot}.state`);
    const current = lookup(this.a, this.meta.alias);
    requireThat(state && state.uid === current.id && state.incarnation === current.incarnation
      && state.cut === current.cut && state.generation === current.generation
      && state.suppression === current.suppression && current.incarnation === this.meta.incarnation
      && this.db.one(`SELECT v FROM ${this.slot}.docs_config WHERE k='secure-delete'`)?.v === 1, "FENCED");
    Object.assign(this.meta, current);
  }
  advance(purge = false) {
    const delta = purge ? 1 : 0;
    this.db.run(`UPDATE ${this.slot}.state SET cut=cut+1, generation=generation+?, suppression=suppression+?`, delta, delta);
    this.db.run("UPDATE vaults SET cut=cut+1,generation=generation+?,suppression=suppression+? WHERE id=?", delta, delta, this.meta.id);
    this.db.run(`DELETE FROM ${this.slot}.cuts`);
    this.meta.cut++;
    this.meta.generation += delta;
    this.meta.suppression += delta;
  }
  seal(source: string, value: unknown) { return key(this.a.control().salt, [this.meta.id, source, value]); }
  denied(mark: string) { return Boolean(this.db.one("SELECT 1 FROM fences WHERE vault=? AND mark=?", this.meta.id, mark)); }
  fence(mark: string) { this.db.run("INSERT OR IGNORE INTO fences VALUES(?,?)", this.meta.id, mark); }
  attach() {
    const path = join(this.a.root, id(this.meta.id) + ".sqlite");
    requireThat(existsSync(path), "UNAVAILABLE");
    this.db.run(`ATTACH DATABASE ? AS ${this.slot}`, path);
    this.db.db.exec(`PRAGMA ${this.slot}.secure_delete=ON; PRAGMA ${this.slot}.synchronous=FULL`);
    requireThat(this.db.one(`PRAGMA ${this.slot}.journal_mode`)?.journal_mode === "delete"
      && this.db.one(`PRAGMA ${this.slot}.secure_delete`)?.secure_delete === 1, "UNAVAILABLE");
  }
  readBody(row: Data) {
    requireThat(row.digest && row.bytes !== null, "UNAVAILABLE");
    const parts = this.db.all(`SELECT part,payload FROM ${this.slot}.parts WHERE eid=? ORDER BY part`, row.eid);
    requireThat(parts.length === Math.ceil(row.bytes / 65536) && parts.every((p, i) => p.part === i
      && p.payload.length === Math.min(row.bytes - i * 65536, 65536)), "UNAVAILABLE");
    const bytes = Buffer.concat(parts.map(p => p.payload));
    requireThat(bytes.length === row.bytes && hash(bytes) === row.digest, "UNAVAILABLE");
    return bytes;
  }
  index(row: Data, body: Buffer) {
    if (row.media === "text/plain" && row.digest) {
      this.db.run(`INSERT INTO ${this.slot}.docs(rowid,body) VALUES(?,?)`, row.seq, body.toString("utf8"));
    }
  }
  expire(team?: Vault) {
    const expired = this.db.all(`SELECT eid FROM ${this.slot}.events WHERE expires<=?`, this.a.now()).map(r => r.eid);
    if (expired.length) this.withdraw(expired, team);
  }
  withdraw(ids: string[], team?: Vault) {
    const closure = new Set(ids);
    for (const eid of closure) {
      for (const edge of this.db.all(`SELECT source FROM ${this.slot}.edges WHERE target=?`, eid)) closure.add(edge.source);
    }
    const copies: string[] = [];
    for (const eid of closure) {
      const row = this.db.one(`SELECT native,seq,kind,sid FROM ${this.slot}.events WHERE eid=?`, eid);
      this.fence(eid);
      if (!row) continue;
      this.fence(row.native);
      if (row.kind === "opened" || row.kind === "closed") {
        this.db.run(`UPDATE ${this.slot}.sessions SET ${row.kind}=NULL WHERE sid=?`, row.sid);
      }
      const published = this.db.one("SELECT target,tid FROM publications WHERE source=? AND sid=?", this.meta.id, eid);
      if (published) {
        requireThat(team && published.target === team.meta.id, "FENCED");
        copies.push(published.tid);
      }
      this.db.run(`UPDATE ${this.slot}.receipt SET digest=NULL,logical=NULL,eid=NULL,status='withheld' WHERE eid=? OR native=?`, eid, row.native);
      this.db.run(`DELETE FROM ${this.slot}.docs WHERE rowid=?`, row.seq);
      this.db.run(`DELETE FROM ${this.slot}.events WHERE eid=?`, eid);
    }
    if (copies.length) team!.withdraw(copies);
    this.db.run("DELETE FROM exposure WHERE vault=?", this.meta.id);
    this.advance(true);
  }
}

export function usingVault<T>(a: Authority, alias: string, fn: (v: Vault, team?: Vault) => T, publish: boolean | string = false): T {
  const v = new Vault(a, lookup(a, alias), "v");
  // SQLite's rollback journal commits the independent local files together.
  // No ATTACH address can be supplied over the request protocol.
  const target = typeof publish === "string" ? lookup(a, publish) : publish || v.meta.owner
    ? a.db.one(`SELECT v.* FROM vaults v WHERE v.id IN
        (SELECT target FROM approvals WHERE source=? UNION SELECT target FROM publications WHERE source=?)`,
      v.meta.id, v.meta.id) : undefined;
  requireThat(!target || (v.meta.owner && !target.owner), "FENCED");
  const team = target ? new Vault(a, target, "team") : undefined;
  try {
    v.attach();
    team?.attach();
    const sync = () => {
      v.sync();
      team?.sync();
      // Keep one audience per source in this pilot. Recheck inside the
      // lock in case a publisher changed the grant while opening files.
      const mismatch = a.db.one(`SELECT target FROM
        (SELECT target FROM approvals WHERE source=? UNION SELECT target FROM publications WHERE source=?)
        WHERE target<>?`, v.meta.id, v.meta.id, team?.meta.id ?? "");
      requireThat(!mismatch, "FENCED");
      team?.expire();
      v.expire(team);
    };
    // Keep a failed read of an expired reference from undoing cleanup.
    if (a.db.one("SELECT 1 FROM v.events WHERE expires<=? LIMIT 1", a.now())
      || (team && a.db.one("SELECT 1 FROM team.events WHERE expires<=? LIMIT 1", a.now()))) {
      a.db.transaction(sync);
    }
    return a.db.transaction(() => { sync(); return fn(v, team); });
  } finally {
    for (const item of a.db.all("PRAGMA database_list")) {
      if (item.name === "team" || item.name === "v") a.db.db.exec(`DETACH DATABASE ${item.name}`);
    }
  }
}

export function rebuild(a: Owner, alias: string, rotate = false) {
  return usingVault(a, alias, v => {
    requireThat(v.db.one("PRAGMA v.integrity_check")?.integrity_check === "ok" && !v.db.one("PRAGMA v.foreign_key_check"), "FENCED");
    v.db.run("DELETE FROM v.docs");
    for (const row of v.db.all("SELECT * FROM v.events")) {
      requireThat(!v.denied(row.eid) && !v.denied(row.native), "FENCED");
      if (row.digest) v.index(row, v.readBody(row));
    }
    if (rotate) {
      const inc = random();
      v.db.run("UPDATE v.state SET incarnation=?", inc);
      v.db.run("UPDATE vaults SET incarnation=? WHERE id=?", inc, v.meta.id);
      v.db.run("UPDATE v.streams SET fence=fence+1, retired=1");
      v.db.run("DELETE FROM exposure WHERE vault=?", v.meta.id);
      a.bump();
    }
    v.advance();
    return { rebuilt: true, rotated: rotate };
  });
}
