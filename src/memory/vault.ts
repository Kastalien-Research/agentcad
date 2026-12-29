import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { canonical, expect, Fault, hash, mac, natural, parse, required, row, rows, run, uid } from "./kernel.js";
import { type Context } from "./authority.js";

export const pageSize = 65536;
export const maxBytes = 8 * 1024 * 1024;
export const audience = z.enum(["owner", "project"]);
export type Audience = z.infer<typeof audience>;
export type Vault = {
  name: string;
  incarnation: string;
  cut: number;
  epoch: number;
  stamp: string;
  alias: "personal" | "team";
  audience: string;
  prefix: string;
};
export interface Event {
  seq: number;
  eid: string;
  source: string;
  sid: string;
  pos: number;
  end: number;
  stamp: string;
  fingerprint: string;
  nonce: string;
  actor: string;
  kind: string;
  fidelity: string;
  witness: string;
  turn: string | null;
  step: string | null;
  action: string | null;
  call: string | null;
  observed: number;
  admitted: number;
  expires: number;
  format: string;
  nbytes: number | null;
  sha: string | null;
  scope: string;
  task: string | null;
  run: string | null;
  meta: string;
  context: number;
}
export interface Link {
  source: string;
  relation: string;
  target: string;
}
export const refSchema = z
  .string()
  .max(512)
  .regex(/^ucmem:\/\/[a-z0-9-]+\/[a-zA-Z0-9_.:-]+\/[a-z0-9-]+\/[a-z0-9-]+\/e\/[a-z0-9-]+\/r1$/);

function create(ctx: Context, v: Vault) {
  const a = v.alias;
  ctx.db.exec(
    [
      "CREATE TABLE " + a + ".seal(stamp TEXT)",
      "CREATE TABLE " +
        a +
        ".streams(sid TEXT PRIMARY KEY,actor TEXT,host TEXT,snapshot TEXT,task TEXT,run TEXT,child INTEGER,next INTEGER,epoch INTEGER,closed INTEGER,adapter TEXT,partial INTEGER DEFAULT 0)",
      "CREATE TABLE " +
        a +
        ".events(seq INTEGER PRIMARY KEY AUTOINCREMENT,eid TEXT UNIQUE,source TEXT UNIQUE,sid TEXT REFERENCES streams(sid),pos INTEGER,end INTEGER,fingerprint TEXT,nonce TEXT,actor TEXT,kind TEXT,fidelity TEXT,witness TEXT,turn TEXT,step TEXT,action TEXT,call TEXT,observed INTEGER,admitted INTEGER,expires INTEGER,format TEXT,nbytes INTEGER,sha TEXT,scope TEXT,task TEXT,run TEXT,meta TEXT,context INTEGER,UNIQUE(sid,pos),UNIQUE(sid,nonce))",
      "CREATE INDEX " + a + ".expiration ON events(expires)",
      "CREATE TABLE " +
        a +
        ".chunks(eid TEXT REFERENCES events(eid) ON DELETE CASCADE,part INTEGER,bytes BLOB,PRIMARY KEY(eid,part)) WITHOUT ROWID",
      "CREATE TABLE " +
        a +
        ".edges(source TEXT REFERENCES events(eid) ON DELETE CASCADE,relation TEXT,target TEXT REFERENCES events(eid) ON DELETE CASCADE, PRIMARY KEY(source,relation,target)) WITHOUT ROWID",
      "CREATE INDEX " + a + ".reverse ON edges(target)",
      "CREATE TABLE " + a + ".veto(eid TEXT PRIMARY KEY,status TEXT)",
      "CREATE TABLE " +
        a +
        ".leases(id TEXT PRIMARY KEY,principal TEXT,query TEXT,epoch INTEGER,cut INTEGER,items TEXT,expires INTEGER)",
      "CREATE TABLE " +
        a +
        ".cursors(id TEXT PRIMARY KEY,lease TEXT REFERENCES leases(id) ON DELETE CASCADE,offset INTEGER)",
      "CREATE TABLE " +
        a +
        ".imports(source TEXT PRIMARY KEY,epoch TEXT,position INTEGER,lease INTEGER,until INTEGER)",
      "CREATE TABLE " +
        a +
        ".exposure(packet TEXT,principal TEXT,cut INTEGER,phase TEXT,at INTEGER,PRIMARY KEY(packet,principal,phase))",
      "CREATE VIRTUAL TABLE " + a + ".search USING fts5(text,tokenize='unicode61')",
      "INSERT INTO " + a + ".search(search,rank) VALUES('secure-delete',1)",
    ].join(";\n"),
  );
  run(ctx.db, "INSERT INTO " + a + ".seal VALUES(?)", v.stamp);
}

// A local authority serializes indexed history and sharing with SQLite's
// multi-file rollback journal. No WAL, secondary replica, or transport gap.
export function attach(ctx: Context, target: Audience, allowCreate: boolean): Vault {
  const { db, project, access, home } = ctx;
  const alias = target === "owner" ? "personal" : "team";
  const principal = target === "owner" ? mac(project.key, ["reader", access.actor]) : "project";
  let stored = row<Vault>(db, "SELECT * FROM vaults WHERE audience=?", principal);
  const fresh = !stored;
  if (!stored) {
    expect(allowCreate, "UNAVAILABLE");
    run(db, "INSERT INTO vaults VALUES(?,?,?,0,1,?)", principal, uid(), uid(), uid());
    stored = required<Vault>(db, "SELECT * FROM vaults WHERE audience=?", principal);
  }
  const file = join(home, stored.name + ".sqlite");
  expect(fresh ? !existsSync(file) : lstatSync(file, { throwIfNoEntry: false })?.isFile(), "UNAVAILABLE");
  run(db, "ATTACH DATABASE ? AS " + alias, file);
  db.exec("PRAGMA " + alias + ".secure_delete=ON");
  expect(db.prepare("PRAGMA " + alias + ".journal_mode").get()?.journal_mode === "delete", "UNAVAILABLE");
  const v: Vault = {
    ...stored,
    alias,
    prefix: "ucmem://" + [project.authority, project.project, stored.name, stored.incarnation].join("/") + "/e/",
  };
  if (fresh) create(ctx, v);
  expect(row<{ stamp: string }>(db, "SELECT stamp FROM " + alias + ".seal")?.stamp === v.stamp, "FENCED");
  return v;
}

export function advance(ctx: Context, v: Vault, retire = false) {
  const { db } = ctx;
  const stamp = uid();
  const cut = Number(db.prepare("SELECT coalesce(max(seq),0) AS n FROM " + v.alias + ".events").get()?.n);
  if (retire) {
    v.epoch++;
    db.exec("DELETE FROM " + v.alias + ".leases; DELETE FROM " + v.alias + ".exposure");
  }
  expect(
    run(
      db,
      "UPDATE vaults SET stamp=?,cut=?,epoch=? WHERE audience=? AND stamp=?",
      stamp,
      cut,
      v.epoch,
      v.audience,
      v.stamp,
    ).changes,
    "FENCED",
  );
  run(db, "UPDATE " + v.alias + ".seal SET stamp=?", stamp);
  v.stamp = stamp;
  v.cut = cut;
}
export const cite = (v: Vault, eid: string) => v.prefix + eid + "/r1";
export function lookup(ctx: Context, v: Vault, ref: string): Event {
  expect(ref.startsWith(v.prefix) && ref.endsWith("/r1"), "UNAVAILABLE");
  const e = required<Event>(
    ctx.db,
    "SELECT * FROM " + v.alias + ".events WHERE eid=? AND expires>?",
    ref.slice(v.prefix.length, -3),
    ctx.now,
  );
  expect(!row(ctx.db, "SELECT 1 FROM denied WHERE audience=? AND source=?", v.audience, e.source), "UNAVAILABLE");
  return e;
}
export function bytes(ctx: Context, v: Vault, e: Event): Buffer {
  expect(e.sha !== null && e.nbytes !== null, "UNAVAILABLE");
  const chunks = rows<{ part: number; bytes: Uint8Array }>(
    ctx.db,
    "SELECT part,bytes FROM " + v.alias + ".chunks WHERE eid=? ORDER BY part",
    e.eid,
  );
  expect(chunks.length === Math.ceil(e.nbytes / pageSize), "INCOMPLETE");
  for (const [i, chunk] of chunks.entries()) {
    expect(chunk.part === i && chunk.bytes.length === Math.min(pageSize, e.nbytes - i * pageSize), "INCOMPLETE");
  }
  const data = Buffer.concat(chunks.map((c) => c.bytes));
  expect(data.length === e.nbytes && hash(data) === e.sha, "INCOMPLETE");
  return data;
}

function textSlice(data: Buffer, lo: number, hi: number) {
  let full: string;
  try {
    full = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    throw new Fault("BYTE_BOUNDARY");
  }
  // Check both endpoints against the complete representation, including
  // zero-length spans. UTF-16 offsets, scalar boundaries and grapheme breaks
  // are three distinct units.
  let offset = 0;
  let validEnd = hi === 0,
    validStart = lo === 0;
  const segmenter = new Intl.Segmenter("und", { granularity: "grapheme" });
  for (const { segment } of segmenter.segment(full)) {
    if (offset >= hi) break;
    offset += Buffer.byteLength(segment);
    validStart ||= offset === lo;
    validEnd ||= offset === hi;
  }
  expect(validStart && validEnd, "BYTE_BOUNDARY");
  return data.subarray(lo, hi).toString("utf8");
}
export const readParams = z
  .object({
    ref: refSchema,
    lo: natural.default(0),
    hi: natural.optional(),
    encoding: z.enum(["base64", "text"]).default("base64"),
  })
  .strict();

export function evidence(ctx: Context, v: Vault, input: unknown) {
  const { ref, lo, hi: requested, encoding } = parse(readParams, input);
  expect(requested == null || requested >= lo);
  expect(requested == null || requested - lo <= pageSize, "LIMIT");
  const e = lookup(ctx, v, ref);
  const data = bytes(ctx, v, e);
  const hi = requested ?? Math.min(data.length, lo + pageSize);
  expect(lo <= hi && hi <= data.length);
  const slice = data.subarray(lo, hi);
  const content = encoding === "text" ? textSlice(data, lo, hi) : slice.toString("base64");
  return {
    ref,
    range: [lo, hi],
    encoding,
    content,
    sha256: e.sha,
    spanDigest: hash(slice),
    size: data.length,
    more: hi < data.length,
    kind: e.kind,
    scope: e.scope,
    provenance: e.witness,
    fidelity: e.fidelity,
    actor: e.actor,
    observed: e.observed,
    run: e.run,
    meta: JSON.parse(e.meta),
    links: rows<Link>(ctx.db, "SELECT relation,target FROM " + v.alias + ".edges WHERE source=?", e.eid).map(
      (l) => ({ relation: l.relation, ref: cite(v, l.target) }),
    ),
  };
}

export function block(ctx: Context, v: Vault, source: string) {
  run(ctx.db, "INSERT INTO denied VALUES(?,?) ON CONFLICT DO NOTHING", v.audience, source);
}
export function remove(ctx: Context, v: Vault, shared: Vault | undefined, targets: string[]) {
  if (!targets.length) return;
  const { db } = ctx;
  const a = v.alias;
  const closure = new Set(targets);
  for (const key of closure) {
    for (const edge of rows<Link>(db, "SELECT source FROM " + a + ".edges WHERE target=?", key))
      closure.add(edge.source);
  }
  const copies: string[] = [];
  for (const key of closure) {
    const e = row<Event>(db, "SELECT * FROM " + a + ".events WHERE eid=?", key);
    if (!e) continue;
    const copy = row<{ shared: string }>(
      db,
      "SELECT shared FROM released WHERE owner=? AND local=?",
      v.audience,
      key,
    );
    if (copy) {
      expect(shared, "FENCED");
      copies.push(copy.shared);
      run(db, "DELETE FROM released WHERE owner=? AND local=?", v.audience, key);
    }
    block(ctx, v, e.source);
    block(ctx, v, "nonce:" + e.sid + ":" + e.nonce);
    run(db, "UPDATE " + a + ".streams SET partial=1 WHERE sid=?", e.sid);
    run(db, "DELETE FROM " + a + ".search WHERE rowid=?", e.seq);
    run(db, "DELETE FROM " + a + ".events WHERE eid=?", key);
    run(db, "DELETE FROM " + a + ".veto WHERE eid=?", key);
  }
  run(
    db,
    "DELETE FROM " + a + ".streams WHERE NOT EXISTS(SELECT 1 FROM " + a + ".events e WHERE e.sid=streams.sid)",
  );
  advance(ctx, v, true);
  if (shared) remove(ctx, shared, undefined, copies);
}
export function sweep(ctx: Context, v: Vault, shared?: Vault) {
  const targets = rows<Event>(ctx.db, "SELECT eid FROM " + v.alias + ".events WHERE expires<=?", ctx.now).map(
    (e) => e.eid,
  );
  remove(ctx, v, shared, targets);
  run(ctx.db, "DELETE FROM " + v.alias + ".leases WHERE expires<=?", ctx.now);
  run(ctx.db, "DELETE FROM " + v.alias + ".exposure WHERE at<=?", ctx.now - 7 * 86400000);
}
export function rebuild(ctx: Context, v: Vault, rotate = false) {
  const a = v.alias,
    db = ctx.db;
  expect(!db.prepare("PRAGMA " + a + ".foreign_key_check").get(), "INCOMPLETE");
  expect(db.prepare("PRAGMA " + a + ".quick_check").get()?.quick_check === "ok", "INCOMPLETE");
  db.exec("DELETE FROM " + a + ".search");
  let count = 0;
  for (const e of rows<Event>(db, "SELECT * FROM " + a + ".events ORDER BY seq")) {
    lookup(ctx, v, cite(v, e.eid));
    if (!e.sha) continue;
    const data = bytes(ctx, v, e);
    if (e.format === "text")
      run(db, "INSERT INTO " + a + ".search(rowid,text) VALUES(?,?)", e.seq, data.toString("utf8"));
    count++;
  }
  if (rotate) run(db, "UPDATE vaults SET incarnation=? WHERE audience=?", uid(), v.audience);
  advance(ctx, v, true);
  return { reindexed: count, retired: rotate };
}
