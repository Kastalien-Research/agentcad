/**
 * No per-user WHERE clause on a project index. Private and shared files get
 * independent IDs, order, searchable rows and controls. SQLite's rollback
 * journal atomically commits the vault(s) and their external authority stamps.
 */
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import {
  type Context,
  bodyAllowed,
  canonical,
  fingerprint,
  hash,
  one,
  requireThat,
  rows,
  uid,
} from "./authority.js";
import { type Edge, type Event, type EventRow, type Fields, agrees, equivalent } from "./events.js";

export type Audience = "personal" | "project";
export type Vault = {
  alias: Audience;
  vault: string;
  audience: string;
  authority: string;
  hidden: Set<string>;
};
type Anchor = { vault: string; stamp: string };
type Receipt = { ref: string; signature: string; source: string; pos: number };
type Admission = {
  source: string;
  key: string;
  session: string;
  provenance: string;
  kind: string;
  turn?: string;
  position?: number;
  observed?: number;
  data: Fields;
  bytes?: Buffer;
  fidelity?: string;
  scope?: string;
  until?: number;
  links?: Omit<Edge, "source">[];
};
export function attach(ctx: Context, alias: Audience, actor = ctx.grant.actor): Vault {
  requireThat(alias === "personal" || alias === "project");
  const audience = alias === "personal" ? "private:" + actor : "project";
  const saved = one<Anchor>(ctx.db, "SELECT * FROM vaults WHERE audience=?", audience);
  const { vault, stamp } = saved ?? { vault: uid(), stamp: uid() };
  const file = join(ctx.dir, vault + ".sqlite");
  requireThat(!saved || (existsSync(file) && lstatSync(file).isFile()), "FENCED");
  const db = ctx.db;
  db.prepare(`ATTACH DATABASE ? AS ${alias}`).run(file);
  db.exec(`PRAGMA ${alias}.secure_delete=ON;`);
  if (!saved) {
    db.exec(`CREATE TABLE ${alias}.watermark (stamp TEXT, incarnation TEXT,epoch INTEGER);
      CREATE TABLE ${alias}.streams (session TEXT PRIMARY KEY,next INTEGER,epoch INTEGER);
      CREATE TABLE ${alias}.receipt (source TEXT PRIMARY KEY,k TEXT UNIQUE,session TEXT,pos INTEGER,ref TEXT UNIQUE,signature TEXT,
        UNIQUE(session,pos));
      CREATE TABLE ${alias}.event (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,ref TEXT UNIQUE,source TEXT UNIQUE,session TEXT,actor TEXT,host TEXT,child TEXT,
        turn TEXT,native_position INTEGER,observed INTEGER,admitted INTEGER,expires INTEGER,kind TEXT,provenance TEXT,
        fidelity TEXT,task TEXT,scope TEXT,run TEXT,fields TEXT,size INTEGER,digest TEXT,payload BLOB);
      CREATE INDEX ${alias}.event_lookup ON event(session,turn,seq);
      CREATE INDEX ${alias}.expiry ON event(expires);
      CREATE TABLE ${alias}.edge (source TEXT,relation TEXT,target TEXT,PRIMARY KEY(source,relation,target));
      CREATE INDEX ${alias}.reverse ON edge(target);
      CREATE TABLE ${alias}.veto (ref TEXT PRIMARY KEY,status TEXT);
      CREATE TABLE ${alias}.journal (stream TEXT PRIMARY KEY,cursor INTEGER,lease INTEGER,expires INTEGER);
      CREATE TABLE ${alias}.journal_seen (stream TEXT,sequence INTEGER,digest TEXT,PRIMARY KEY(stream,sequence));
      CREATE TABLE ${alias}.views (token TEXT PRIMARY KEY,identity TEXT,epoch INTEGER,retention INTEGER,expires INTEGER,
        cut INTEGER,scope TEXT,op TEXT,query TEXT,position INTEGER,refs TEXT);
    `);
    db.prepare(`INSERT INTO ${alias}.watermark VALUES(?,?,0)`).run(stamp, uid());
    db.prepare("INSERT INTO vaults VALUES(?,?,?)").run(audience, vault, stamp);
  }
  const record = one<{ stamp: string; incarnation: string }>(db, `SELECT * FROM ${alias}.watermark`);
  requireThat(record?.stamp === stamp, "FENCED");
  const v = { alias, vault, audience, authority: record.incarnation, hidden: new Set<string>() };
  const expired = rows<{ source: string }>(db, `SELECT source FROM ${alias}.event WHERE expires<=?`, ctx.now);
  if (expired.length)
    remove(
      ctx,
      v,
      expired.map((e) => e.source),
    );
  // Recompute eligibility before projecting, indexing or following links.
  // Withdrawing body access also withholds every record derived from it.
  const records = rows<Pick<EventRow, "ref" | "kind" | "provenance" | "size" | "fields">>(
    db,
    `SELECT ref,kind,provenance,size,fields FROM ${alias}.event`,
  );
  for (const row of records) {
    const data: Fields = JSON.parse(row.fields);
    if (
      ((row.size !== null || data.fact) && !bodyAllowed(ctx, row.kind, row.provenance)) ||
      (data.grounding && !bodyAllowed(ctx, "", "reported")) ||
      (data.binary && !ctx.policy.binary)
    )
      v.hidden.add(row.ref);
  }
  for (const target of v.hidden) {
    for (const { source } of rows<Edge>(db, `SELECT source FROM ${alias}.edge WHERE target=?`, target))
      v.hidden.add(source);
  }
  return v;
}
export function seal(ctx: Context, v: Vault) {
  const stamp = uid();
  ctx.db.prepare(`UPDATE ${v.alias}.watermark SET stamp=?`).run(stamp);
  ctx.db.prepare("UPDATE vaults SET stamp=? WHERE vault=?").run(stamp, v.vault);
}

export function remove(ctx: Context, v: Vault, sources: string[]) {
  const a = v.alias;
  const db = ctx.db;
  const removed = new Set<string>();
  for (const source of sources) {
    const rec = one<{ ref: string }>(db, `SELECT ref FROM ${a}.receipt WHERE source=?`, source);
    if (rec) removed.add(rec.ref);
  }
  if (!removed.size) return;
  // Retire reverse dependencies before deleting a single supporting link.
  for (const ref of removed) {
    for (const edge of rows<Edge>(db, `SELECT * FROM ${a}.edge WHERE target=?`, ref))
      removed.add(edge.source);
    requireThat(removed.size < 100000, "LIMIT");
  }
  for (const ref of removed) {
    const rec = one<Receipt>(db, `SELECT * FROM ${a}.receipt WHERE ref=?`, ref);
    if (rec)
      ctx.db
        .prepare("INSERT INTO barriers VALUES(?) ON CONFLICT DO NOTHING")
        .run(fingerprint([v.vault, rec.source]));
    db.prepare(`DELETE FROM ${a}.event WHERE ref=?`).run(ref);
    db.prepare(`DELETE FROM ${a}.edge WHERE source=? OR target=?`).run(ref, ref);
    db.prepare(`UPDATE ${a}.receipt SET signature=NULL WHERE ref=?`).run(ref);
  }
  db.exec(`DELETE FROM ${a}.views; UPDATE ${a}.watermark SET epoch=epoch+1;`);
  seal(ctx, v);
}
const fields =
  "seq,ref,source,session,actor,host,child,turn,native_position,observed,admitted,expires,kind,provenance,fidelity,task,scope,run,fields,size,digest";
export function events(ctx: Context, v: Vault, cut = Number.MAX_SAFE_INTEGER) {
  return rows<EventRow>(ctx.db, `SELECT ${fields} FROM ${v.alias}.event WHERE seq<=? ORDER BY seq`, cut)
    .filter((row) => !v.hidden.has(row.ref))
    .map(({ fields: json, ...rest }): Event => ({ ...rest, data: JSON.parse(json) }));
}
export function event(ctx: Context, v: Vault, ref: string) {
  const row = one<EventRow>(
    ctx.db,
    `SELECT ${fields} FROM ${v.alias}.event WHERE ref=? AND expires>?`,
    ref,
    ctx.now,
  );
  requireThat(row && !v.hidden.has(row.ref), "UNAVAILABLE");
  const { fields: json, ...rest } = row;
  return { ...rest, data: JSON.parse(json) } as Event;
}
export function exact(ctx: Context, v: Vault, row: Event) {
  requireThat(!v.hidden.has(row.ref) && bodyAllowed(ctx, row.kind, row.provenance), "UNAVAILABLE");
  const record = one<{ payload: Uint8Array | null }>(
    ctx.db,
    `SELECT payload FROM ${v.alias}.event WHERE ref=?`,
    row.ref,
  );
  requireThat(
    record?.payload !== null &&
      record?.payload !== undefined &&
      record.payload.length === row.size &&
      hash(record.payload) === row.digest &&
      row.expires > ctx.clock(),
    "UNAVAILABLE",
  );
  return Buffer.from(record.payload);
}
export function session(ctx: Context, v: Vault) {
  const { actor, session: native, host, child, tree } = ctx.grant;
  return fingerprint([v.vault, actor, native, host, child, tree]);
}
export function nativeSource(ctx: Context, native: string, kind: string) {
  const g = ctx.grant;
  return fingerprint([ctx.project.id, g.actor, g.host, g.session, g.child, native, kind]);
}
function veto(ctx: Context, v: Vault, ref: string, status: string) {
  const pending = new Set([ref]);
  for (const target of pending) {
    ctx.db
      .prepare(
        `INSERT INTO ${v.alias}.veto VALUES(?,?) ON CONFLICT(ref) DO UPDATE SET status=excluded.status WHERE status=\'questioned\' AND excluded.status<>\'questioned\'`,
      )
      .run(target, target === ref ? status : "questioned");
    for (const row of rows<Edge>(
      ctx.db,
      `SELECT * FROM ${v.alias}.edge WHERE target=? AND relation='based_on'`,
      target,
    ))
      pending.add(row.source);
  }
}
function validateClaims(ctx: Context, v: Vault, input: Admission, ref: string) {
  const data = input.data;
  if (data.target && input.kind === "challenge") veto(ctx, v, data.target, "questioned");
  if (data.supersedes) veto(ctx, v, data.supersedes, "superseded");
  if (!data.fact && !data.claim) return;
  const current = data.fact ?? data.claim!;
  for (const e of events(ctx, v)) {
    if (e.ref === ref || e.scope !== input.scope || e.task !== ctx.grant.task || !e.scope) continue;
    if (e.data.claim && data.fact && equivalent(e.data.claim, current) && !agrees(e.data.claim, current))
      veto(ctx, v, e.ref, input.provenance === "executor" ? "refuted" : "questioned");
    if (
      e.data.fact &&
      data.claim &&
      e.provenance === "executor" &&
      equivalent(e.data.fact, current) &&
      !agrees(e.data.fact, current)
    )
      veto(ctx, v, ref, "refuted");
  }
}
export function admit(ctx: Context, v: Vault, input: Admission) {
  const a = v.alias;
  const db = ctx.db;
  const { source, key, session: sid, kind, provenance } = input;
  const signature = fingerprint({ ...input, bytes: input.bytes && hash(input.bytes) });
  const k = fingerprint([sid, key]);
  requireThat(
    !one(db, "SELECT 1 FROM barriers WHERE source=?", fingerprint([v.vault, source])),
    "UNAVAILABLE",
  );
  const prior = rows<Receipt>(db, `SELECT * FROM ${a}.receipt WHERE source=? OR k=?`, source, k);
  if (prior.length) {
    requireThat(
      prior.length === 1 && prior[0].source === source && signature === prior[0].signature,
      "KEY_REUSED",
    );
    requireThat(event(ctx, v, prior[0].ref).expires > ctx.clock(), "UNAVAILABLE");
    return { ref: prior[0].ref };
  }
  const stream = one<{ next: number; epoch: number }>(
    db,
    `SELECT * FROM ${a}.streams WHERE session=?`,
    sid,
  ) ?? { next: 1, epoch: 0 };
  if (input.position !== undefined) requireThat(input.position === stream.next, "RESYNC");
  const ref = `ucmem://${v.authority}/${ctx.project.id}/${v.vault}/e/${uid()}/r1`;
  const epoch = stream.epoch + Number(kind === "reset");
  const data = canonical({ ...input.data, epoch });
  const size = input.bytes?.length ?? null;
  const usage = one<{ total: number }>(
    db,
    `SELECT coalesce(sum(coalesce(size,0)+length(fields)+512),0) AS total FROM ${a}.event`,
  )!;
  requireThat(usage.total + (size ?? 0) + Buffer.byteLength(data) + 512 <= ctx.policy.capacity, "QUOTA");
  const g = ctx.grant;
  let expires = Math.min(ctx.now + ctx.policy.retentionMs, input.until ?? Number.MAX_SAFE_INTEGER);
  for (const link of input.links ?? []) {
    const linked = event(ctx, v, link.target);
    expires = Math.min(expires, linked.expires);
    db.prepare(`INSERT INTO ${a}.edge VALUES(?,?,?) ON CONFLICT DO NOTHING`).run(
      ref,
      link.relation,
      link.target,
    );
  }
  requireThat(expires > ctx.clock(), "UNAVAILABLE");
  db.prepare(`INSERT INTO ${a}.receipt VALUES(?,?,?,?,?,?)`).run(source, k, sid, stream.next, ref, signature);
  db.prepare(`INSERT INTO ${a}.event VALUES(NULL,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    ref,
    source,
    sid,
    g.actor,
    g.host,
    g.child ? fingerprint([sid, g.child]) : null,
    input.turn ?? null,
    stream.next,
    input.observed ?? ctx.now,
    ctx.now,
    expires,
    kind,
    provenance,
    input.bytes ? (input.fidelity ?? "exact") : "metadata",
    g.task ?? null,
    input.scope ?? null,
    g.run ?? null,
    data,
    size,
    input.bytes ? hash(input.bytes) : null,
    input.bytes ?? null,
  );
  db.prepare(
    `INSERT INTO ${a}.streams VALUES(?,?,?) ON CONFLICT(session) DO UPDATE SET next=excluded.next,epoch=excluded.epoch`,
  ).run(sid, stream.next + (input.data.omitted ?? 1), epoch);
  validateClaims(ctx, v, input, ref);
  seal(ctx, v);
  return { ref };
}
