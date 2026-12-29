import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import type { SQLInputValue } from "node:sqlite";
import { canonical, check, int, sha, uid } from "./common.js";
import type { Context } from "./control.js";

export type Audience = "private" | "project";
export type Link = { relation: string; target: string };
export type Event = {
  seq: number;
  eid: string;
  actor: string;
  sid: string;
  kind: string;
  role: string;
  fidelity: string;
  turn: string | null;
  step: string | null;
  action: string | null;
  call: string | null;
  epoch: number;
  task: string | null;
  run: string | null;
  scope: string;
  at: number;
  expires: number;
  payload: string;
  length: number | null;
  digest: string | null;
  source: string;
};
export type Draft = Omit<Event, "seq" | "eid" | "length" | "digest">;
export type Receipt = {
  source: string;
  stream: string;
  pos: number;
  end_pos: number;
  nonce: string;
  fingerprint: string | null;
  eid: string | null;
};
type Control = {
  actor: string;
  vault: string;
  incarnation: string;
  head: number;
  fence: number;
  retention: number;
  witness: string;
};
export const PAGE = 65536;
export const MAX = 8 * 1024 * 1024;

// Each schema alias is hard-coded. Only data from one exact audience enters
// each FTS table. The external control database participates in the same
// rollback-journal commit, including the independent recovery watermark.
const ddl = `
CREATE TABLE v.mark(incarnation TEXT, fence INTEGER, head INTEGER, witness TEXT, secret TEXT, version INTEGER);
CREATE TABLE v.streams(stream TEXT PRIMARY KEY, next INTEGER, sealed INTEGER);
CREATE TABLE v.intake(source TEXT,stream TEXT,pos INTEGER,end_pos INTEGER,nonce TEXT,fingerprint TEXT,eid TEXT,
  PRIMARY KEY(stream,pos),UNIQUE(stream,nonce));
CREATE INDEX v.by_source ON intake(source);
CREATE TABLE v.events(seq INTEGER PRIMARY KEY AUTOINCREMENT,eid TEXT UNIQUE,actor TEXT,sid TEXT,kind TEXT,role TEXT,fidelity TEXT,
  turn TEXT,step TEXT,action TEXT,call TEXT,epoch INTEGER,task TEXT,run TEXT,scope TEXT,at INTEGER,expires INTEGER,
  payload TEXT,length INTEGER,digest TEXT,source TEXT UNIQUE);
CREATE INDEX v.by_session ON events(sid,seq);
CREATE INDEX v.by_action ON events(action,seq);
CREATE INDEX v.by_expiry ON events(expires);
CREATE TABLE v.parts(eid TEXT REFERENCES events(eid) ON DELETE CASCADE,n INTEGER,bytes BLOB,PRIMARY KEY(eid,n));
CREATE TABLE v.links(eid TEXT REFERENCES events(eid) ON DELETE CASCADE,relation TEXT,target TEXT REFERENCES events(eid) ON DELETE CASCADE,
 PRIMARY KEY(eid,relation,target));
CREATE INDEX v.reverse ON links(target);
CREATE TABLE v.veto(eid TEXT PRIMARY KEY,reason TEXT);
CREATE TABLE v.views(token TEXT PRIMARY KEY,grant_id TEXT,method TEXT,fingerprint TEXT,cut INTEGER,retention INTEGER,policy INTEGER,
 expiry INTEGER,offset INTEGER,keys_json TEXT);
CREATE TABLE v.imported(issuer TEXT,pos INTEGER,stamp TEXT,PRIMARY KEY(issuer,pos));
CREATE TABLE v.journals(issuer TEXT PRIMARY KEY,position INTEGER,fence INTEGER,lease INTEGER,holder TEXT);
CREATE TABLE v.exposures(id TEXT PRIMARY KEY,grant_id TEXT,cut INTEGER,policy INTEGER,epoch INTEGER,expires INTEGER,
  fingerprint TEXT,kind TEXT,observed INTEGER);
CREATE VIRTUAL TABLE v.search USING fts5(text,tokenize='unicode61');
INSERT INTO v.search(search,rank) VALUES('secure-delete',1);`;

export class Vault {
  readonly c: Context;
  readonly name: "pv" | "tv";
  readonly mark: Control;
  readonly prefix: string;
  readonly audience: Audience;
  readonly #secret: string;
  constructor(c: Context, audience: Audience, create = false, maintenance = false) {
    this.c = c;
    this.audience = audience;
    this.name = audience === "private" ? "pv" : "tv";
    const actor = audience === "private" ? c.user.actor : "project";
    let mark = c.one<Control>("SELECT * FROM vaults WHERE actor=?", actor);
    const fresh = !mark;
    if (!mark) {
      check(create, "UNAVAILABLE");
      mark = { actor, vault: uid(), incarnation: uid(), head: 0, fence: 1, retention: 1, witness: uid() };
      c.run(
        "INSERT INTO vaults VALUES(?,?,?,?,?,?,?)",
        actor,
        mark.vault,
        mark.incarnation,
        1,
        0,
        1,
        mark.witness,
      );
    }
    this.mark = mark;
    const path = join(c.root, mark.vault + ".sqlite");
    const attached = c.one<{ file: string }>("SELECT file FROM pragma_database_list WHERE name=?", this.name);
    if (!attached) {
      check(fresh ? !existsSync(path) : lstatSync(path).isFile(), "UNAVAILABLE");
      c.run("ATTACH DATABASE ? AS " + this.name, path);
      c.db.exec("PRAGMA " + this.name + ".secure_delete=ON;");
      if (fresh) {
        c.db.exec(ddl.replaceAll("v.", this.name + "."));
        this.run(
          "INSERT INTO v.mark VALUES(?,?,?,?,?,1)",
          mark.incarnation,
          1,
          0,
          mark.witness,
          uid() + uid(),
        );
      }
    }
    const local = this.one<Control & { secret: string; version: number }>("SELECT * FROM v.mark");
    check(
      local?.version === 1 &&
        local.incarnation === mark.incarnation &&
        local.witness === mark.witness &&
        local.head === mark.head &&
        local.fence === mark.fence,
      "FENCED",
    );
    this.#secret = local.secret;
    this.prefix = ["ucmem:/", c.meta.authority, c.meta.project, mark.vault, mark.incarnation, "e", ""].join(
      "/",
    );
    const expired = this.all<{ eid: string }>(
      "SELECT eid FROM v.events WHERE expires<=? LIMIT 4097",
      c.clock(),
    );
    check(maintenance || expired.length <= 4096, "BUSY");
    if (expired.length) this.purge(expired.slice(0, 4096).map((row) => row.eid));
    this.run("DELETE FROM v.views WHERE expiry<=?", c.clock());
    this.run("DELETE FROM v.exposures WHERE expires<=?", c.clock());
  }
  sql(statement: string) {
    return statement.replaceAll("v.", this.name + ".");
  }
  run(sql: string, ...args: SQLInputValue[]) {
    return this.c.run(this.sql(sql), ...args);
  }
  one<T>(sql: string, ...args: SQLInputValue[]) {
    return this.c.one<T>(this.sql(sql), ...args);
  }
  all<T>(sql: string, ...args: SQLInputValue[]) {
    return this.c.all<T>(this.sql(sql), ...args);
  }
  mask(value: unknown) {
    return createHmac("sha256", this.#secret).update(canonical(value)).digest("hex");
  }
  ref(eid: string) {
    return this.prefix + eid + "/r1";
  }
  resolve(ref: string) {
    check(typeof ref === "string" && ref.startsWith(this.prefix) && ref.endsWith("/r1"), "UNAVAILABLE");
    const eid = ref.slice(this.prefix.length, -3);
    check(/^[a-f\d-]{36}$/.test(eid), "UNAVAILABLE");
    return this.event(eid);
  }
  event(eid: string) {
    const row = this.one<Event>("SELECT * FROM v.events WHERE eid=? AND expires>?", eid, this.c.clock());
    check(row, "UNAVAILABLE");
    return row;
  }
  links(eid: string) {
    return this.all<Link>("SELECT relation,target FROM v.links WHERE eid=? ORDER BY relation,target", eid);
  }
  advance(head = this.mark.head) {
    const m = this.mark;
    m.head = head;
    m.witness = uid();
    this.run(
      "UPDATE v.mark SET head=?,witness=?,incarnation=?,fence=?",
      head,
      m.witness,
      m.incarnation,
      m.fence,
    );
    this.c.run(
      "UPDATE vaults SET head=?,witness=?,retention=?,incarnation=?,fence=? WHERE vault=?",
      head,
      m.witness,
      m.retention,
      m.incarnation,
      m.fence,
      m.vault,
    );
  }
  insert(d: Draft, body: Buffer | null, links: Link[], searchable: boolean) {
    check(
      !this.c.one("SELECT 1 FROM suppression WHERE vault=? AND source=?", this.mark.vault, d.source),
      "FENCED",
    );
    const eid = uid();
    const seq = Number(
      this.run(
        `INSERT INTO v.events(eid,actor,sid,kind,role,fidelity,turn,step,action,call,epoch,task,run,scope,at,expires,payload,length,digest,source)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        eid,
        d.actor,
        d.sid,
        d.kind,
        d.role,
        d.fidelity,
        d.turn,
        d.step,
        d.action,
        d.call,
        d.epoch,
        d.task,
        d.run,
        d.scope,
        d.at,
        d.expires,
        d.payload,
        body?.length ?? null,
        body ? sha(body) : null,
        d.source,
      ).lastInsertRowid,
    );
    if (body) {
      for (let offset = 0; offset < body.length; offset += PAGE)
        this.run(
          "INSERT INTO v.parts VALUES(?,?,?)",
          eid,
          offset / PAGE,
          body.subarray(offset, offset + PAGE),
        );
      if (searchable) this.run("INSERT INTO v.search(rowid,text) VALUES(?,?)", seq, body.toString());
    }
    for (const link of links) {
      this.event(link.target);
      this.run("INSERT INTO v.links VALUES(?,?,?) ON CONFLICT DO NOTHING", eid, link.relation, link.target);
    }
    this.advance(seq);
    return this.event(eid);
  }
  bytes(e: Event) {
    check(e.digest && e.length !== null && e.length <= MAX, "UNAVAILABLE");
    const rows = this.all<{ n: number; bytes: Uint8Array }>(
      "SELECT n,bytes FROM v.parts WHERE eid=? ORDER BY n",
      e.eid,
    );
    const size = e.length;
    check(
      rows.length === Math.ceil(size / PAGE) &&
        rows.every((r, i) => r.n === i && r.bytes.length === Math.min(PAGE, size - i * PAGE)),
      "UNAVAILABLE",
    );
    const body = Buffer.concat(rows.map((r) => r.bytes));
    check(body.length === size && sha(body) === e.digest, "UNAVAILABLE");
    return body;
  }
  read(ref: string, lo = 0, hi?: number, encoding: "base64" | "text" = "base64") {
    int.parse(lo);
    if (hi !== undefined) {
      int.parse(hi);
      check(hi >= lo);
      check(hi - lo <= PAGE, "LIMIT");
    }
    check(encoding === "base64" || encoding === "text");
    const event = this.resolve(ref);
    const body = this.bytes(event);
    const end = hi ?? Math.min(body.length, lo + PAGE);
    check(end >= lo && end <= body.length);
    const part = body.subarray(lo, end);
    if (encoding === "text") assertTextBoundary(body, [lo, end]);
    const data = part.toString(encoding === "text" ? "utf8" : "base64");
    check(event.expires > this.c.clock(), "UNAVAILABLE");
    return {
      ref,
      range: [lo, end],
      encoding,
      data,
      length: body.length,
      digest: event.digest,
      rangeDigest: sha(part),
      more: end < body.length,
      kind: event.kind,
      fidelity: event.fidelity,
      scope: event.scope,
      role: event.role,
      run: event.run,
      observedAt: event.at,
      links: this.links(event.eid).map((l) => ({ relation: l.relation, ref: this.ref(l.target) })),
    };
  }
  /** Delete reverse closure before removing any edge, retaining opaque fences only. */
  purge(ids: string[]) {
    const affected = new Set(ids);
    for (const eid of affected) {
      for (const link of this.all<{ eid: string }>("SELECT eid FROM v.links WHERE target=?", eid))
        affected.add(link.eid);
    }
    for (const eid of affected) {
      const event = this.one<Event>("SELECT * FROM v.events WHERE eid=?", eid);
      if (!event) continue;
      this.c.run("INSERT INTO suppression VALUES(?,?) ON CONFLICT DO NOTHING", this.mark.vault, event.source);
      this.run("UPDATE v.intake SET fingerprint=NULL,eid=NULL WHERE eid=?", eid);
      this.run("DELETE FROM v.search WHERE rowid=?", event.seq);
      this.run("DELETE FROM v.events WHERE eid=?", eid);
    }
    this.run("DELETE FROM v.views");
    this.run("DELETE FROM v.exposures");
    this.mark.retention++;
    this.advance();
    return [...affected];
  }
  rotate() {
    this.c.require("owner", "withdraw");
    const result = this.one<{ integrity_check: string }>("PRAGMA v.integrity_check");
    check(result?.integrity_check === "ok" && !this.one("PRAGMA v.foreign_key_check"), "FENCED");
    this.run("DELETE FROM v.search");
    for (const row of this.all<Event>("SELECT * FROM v.events ORDER BY seq")) {
      check(
        !this.c.one("SELECT 1 FROM suppression WHERE vault=? AND source=?", this.mark.vault, row.source),
        "FENCED",
      );
      if (row.digest) {
        const body = this.bytes(row);
        if (JSON.parse(row.payload).media === "text")
          this.run("INSERT INTO v.search(rowid,text) VALUES(?,?)", row.seq, body.toString());
      }
    }
    this.run("DELETE FROM v.views");
    this.run("DELETE FROM v.exposures");
    this.mark.fence++;
    this.mark.incarnation = uid();
    this.mark.retention++;
    this.advance();
    return { incarnation: this.mark.incarnation };
  }
}

// A byte offset must be both a UTF-8 boundary and an extended grapheme
// boundary. Decode without stripping BOM and examine the whole admitted unit.
export function assertTextBoundary(body: Buffer, points: number[]) {
  const s = body.toString();
  check(Buffer.from(s).equals(body), "BYTE_BOUNDARY");
  const segments = new Intl.Segmenter("und", { granularity: "grapheme" }).segment(s);
  for (const point of points) {
    if (point === 0 || point === body.length) continue;
    check((body[point] & 192) !== 128, "BYTE_BOUNDARY");
    const index = body.toString("utf8", 0, point).length;
    check(segments.containing(index)?.index === index, "BYTE_BOUNDARY");
  }
}
