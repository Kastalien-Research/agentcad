import {
  type Attached,
  type Audience,
  type Context,
  advance,
  attach,
  canonical,
  check,
  commit,
  key,
  sha,
  tag,
  uid,
} from "./trust.js";
import { authorizedRun } from "./editions.js";
import {
  type EventInput,
  type Fields,
  type Meta,
  factId,
  identity,
  linksFor,
  mapTargets,
  nativeOrigin,
  prepare,
  remap,
  scope,
} from "./events.js";

export const chunkSize = 65536;
type Saved = {
  fp: string | null;
  ref: string | null;
  origin: string;
  sid: string;
  position: number;
  end: number;
  nonce: string;
};
type Stream = { sid: string; next: number; epoch: number; closed: number | null };
type Prepared = ReturnType<typeof prepare>;
type Receipt = {
  ref: string | null;
  position: number;
  end: number;
  replayed?: boolean;
  withheld?: boolean;
  publication?: string | null;
  quotaWarning?: boolean;
};
const partitionId = (ctx: Context, audience: Audience) =>
  audience === "private" ? tag(ctx.secret, "private", ctx.grant.actor) : "project";
const layout = (prefix: string) =>
  [
    "CREATE TABLE #streams(sid TEXT PRIMARY KEY,actor TEXT,host TEXT,version TEXT,task TEXT,run TEXT,started INTEGER,closed INTEGER,next INTEGER,epoch INTEGER)",
    "CREATE TABLE #receipts(sid TEXT,position INTEGER,end INTEGER,nonce TEXT,origin TEXT,fp TEXT,ref TEXT,PRIMARY KEY(sid,position),UNIQUE(sid,nonce),UNIQUE(origin))",
    "CREATE TABLE #events(seq INTEGER PRIMARY KEY AUTOINCREMENT,ref TEXT UNIQUE,sid TEXT REFERENCES streams(sid),kind TEXT,actor TEXT,host TEXT,ordinal INTEGER,at INTEGER,turn TEXT,step TEXT,call TEXT,action TEXT,fidelity TEXT,role TEXT,scope TEXT,task TEXT,run TEXT,fields TEXT,size INTEGER,digest TEXT,expires INTEGER,epoch INTEGER,media TEXT)",
    "CREATE INDEX #sessionEvents ON events(sid,ordinal)",
    "CREATE INDEX #eventExpiry ON events(expires)",
    "CREATE TABLE #chunks(ref TEXT REFERENCES events(ref) ON DELETE CASCADE,part INTEGER,bytes BLOB,PRIMARY KEY(ref,part))",
    "CREATE TABLE #links(source TEXT REFERENCES events(ref) ON DELETE CASCADE,relation TEXT,target TEXT REFERENCES events(ref) ON DELETE CASCADE,PRIMARY KEY(source,relation,target))",
    "CREATE INDEX #reverseLinks ON links(target,source)",
    "CREATE TABLE #veto(ref TEXT PRIMARY KEY,reason TEXT,basis TEXT)",
    "CREATE TABLE #barrier(epoch INTEGER)",
    "INSERT INTO #barrier VALUES(0)",
    "CREATE TABLE #feeds(feed TEXT PRIMARY KEY,fence INTEGER,after INTEGER,cut INTEGER,started INTEGER)",
    "CREATE TABLE #views(id TEXT PRIMARY KEY,reader TEXT,op TEXT,filter TEXT,cut INTEGER,epoch INTEGER,expires INTEGER,offset INTEGER,selected TEXT)",
    "CREATE TABLE #exposures(packet TEXT,reader TEXT,stage TEXT,at INTEGER,attempt TEXT,PRIMARY KEY(packet,reader,attempt,stage))",
    "CREATE VIRTUAL TABLE #search USING fts5(body,tokenize='unicode61')",
    "INSERT INTO #search(search,rank) VALUES('secure-delete',1)",
  ]
    .join(";")
    .replaceAll("#", prefix + ".");

export function partition(ctx: Context, audience: Audience, secondary = false) {
  return attach(ctx, secondary ? "team" : "v", partitionId(ctx, audience));
}

export class Vault {
  readonly ctx: Context;
  readonly part: Attached;
  readonly audience: Audience;
  readonly name: string;
  readonly base: string;
  readonly sid: string;
  changed = false;
  current = true;
  earliest = Number.MAX_SAFE_INTEGER;
  constructor(ctx: Context, part: Attached, audience: Audience) {
    this.ctx = ctx;
    this.part = part;
    this.name = part.alias;
    this.audience = audience;
    this.base = ["ucmem:/", ctx.issuer, ctx.project, part.id, part.incarnation].join("/");
    this.sid = tag(ctx.secret, "stream", part.id, ...identity(ctx));
    if (part.fresh) ctx.db.db.exec(layout(this.name));
  }
  event(reference: string): Meta {
    check(reference.startsWith(this.base + "/e/"), "UNAVAILABLE");
    const row = this.ctx.db.one<Meta>(
      "SELECT *,seq AS rowid FROM " + this.name + ".events WHERE ref=? AND expires>?",
      reference,
      this.ctx.now()
    );
    check(row, "UNAVAILABLE");
    this.earliest = Math.min(this.earliest, row.expires);
    return row;
  }
  bytes(event: Meta) {
    check(event.size !== null && event.digest, "UNAVAILABLE");
    const chunks = this.ctx.db.all<{ part: number; bytes: Uint8Array }>(
      "SELECT part,bytes FROM " + this.name + ".chunks WHERE ref=? ORDER BY part",
      event.ref
    );
    check(chunks.length === Math.ceil(event.size / chunkSize), "UNAVAILABLE");
    chunks.forEach((chunk, i) =>
      check(
        chunk.part === i && chunk.bytes.length === Math.min(chunkSize, event.size! - i * chunkSize),
        "UNAVAILABLE"
      )
    );
    const body = Buffer.concat(chunks.map((chunk) => chunk.bytes));
    check(body.length === event.size && sha(body) === event.digest, "UNAVAILABLE");
    return body;
  }
  denied(origin: string) {
    return Boolean(this.ctx.db.one("SELECT 1 FROM denied WHERE vault=? AND origin=?", this.part.id, origin));
  }
  veto(reference: string, reason: string, basis: string) {
    const { db } = this.ctx;
    const table = this.name;
    db.run("INSERT INTO " + table + ".veto VALUES(?,?,?) ON CONFLICT DO NOTHING", reference, reason, basis);
    db.run(
      "WITH RECURSIVE downstream(ref) AS (SELECT ? UNION SELECT l.source FROM " +
        table +
        ".links l JOIN downstream d ON l.target=d.ref WHERE relation NOT IN ('supersedes','challenges')) " +
        "INSERT INTO " +
        table +
        ".veto SELECT ref,?,? FROM downstream WHERE ref!=? ON CONFLICT DO NOTHING",
      reference,
      reason === "conflict" ? "conflict" : "stale",
      basis,
      reference
    );
  }
  validate(fields: Fields, kind: string) {
    for (const link of linksFor(fields)) {
      const target = this.event(link.ref);
      if (link.relation === "challenges" || (link.relation === "supersedes" && kind === "claim")) {
        check(target.kind === "claim" && target.scope === scope(this.ctx), "UNAVAILABLE");
      }
    }
    for (const item of fields.claim?.evidence ?? []) {
      const e = this.event(item.ref);
      if (item.range) check(e.size !== null && item.range[0] <= item.range[1] && item.range[1] <= e.size);
    }
  }
  // A disagreement must survive a narrower query or expiry of its other side.
  // Only current support paths in this same vault and scope can create one.
  private activePath(ref: string, eventScope: string, now: number) {
    const prefix = this.name + ".";
    return !this.ctx.db.one(
      "WITH RECURSIVE evidence(ref) AS (SELECT ? UNION SELECT l.target FROM " +
        prefix +
        "links l JOIN evidence p ON l.source=p.ref WHERE relation NOT IN ('supersedes','challenges')) " +
        "SELECT 1 FROM evidence p LEFT JOIN " +
        prefix +
        "events e ON p.ref=e.ref " +
        "LEFT JOIN " +
        prefix +
        "veto v ON p.ref=v.ref " +
        "WHERE e.ref IS NULL OR e.scope!=? OR e.expires<=? OR e.kind='gap' OR v.ref IS NOT NULL " +
        "OR (e.kind='claim' AND coalesce(json_extract(e.fields,'$.evidenceExpires'),0)<=?) LIMIT 1",
      ref,
      eventScope,
      now,
      now
    );
  }
  private invalidate(ref: string, fields: Fields, eventScope: string) {
    const { db } = this.ctx;
    if (fields.objection) this.veto(fields.objection.claim, "questioned", ref);
    if (fields.claim?.supersedes) this.veto(fields.claim.supersedes, "superseded", ref);
    if (!fields.measure && !fields.claim) return;
    const target = fields.claim ?? fields.measure!;
    const conflicts: string[] = [];
    for (const row of db.all<{ fields: string; ref: string }>(
      "SELECT fields,ref FROM " + this.name + ".events WHERE scope=? AND kind IN ('claim',?) AND ref!=?",
      eventScope,
      fields.claim ? "measurement" : "claim",
      ref
    )) {
      const other: Fields = JSON.parse(row.fields);
      const fact = other.measure ?? other.claim;
      if (!fact || factId(fact) !== factId(target) || fact.value === target.value) continue;
      if (fields.claim && other.claim) conflicts.push(row.ref);
      else this.veto(fields.claim ? ref : row.ref, "refuted", fields.claim ? row.ref : ref);
    }
    const now = this.ctx.now();
    if (!conflicts.length || !this.activePath(ref, eventScope, now)) return;
    const others = conflicts.filter((id) => this.activePath(id, eventScope, now));
    if (!others.length) return;
    this.veto(ref, "conflict", others[0]);
    for (const id of others) this.veto(id, "conflict", ref);
  }
  append(
    input: EventInput,
    nonce: string,
    witness: string,
    opts: { replica?: Prepared; origin?: string; expires?: number; sid?: string } = {}
  ): Receipt {
    const { ctx, name: v } = this;
    const { grant, db, policy } = ctx;
    const sid = opts.sid ?? this.sid;
    const origin = opts.origin ?? nativeOrigin(ctx, input.native);
    const prepared = opts.replica ?? prepare(ctx, input);
    const { bytes, media, fidelity, fields } = prepared;
    const fp = tag(
      ctx.secret,
      "envelope:1",
      sid,
      origin,
      witness,
      input,
      opts.replica && [fields, bytes && sha(bytes), fidelity]
    );
    const prior = db.all<Saved>(
      "SELECT * FROM " + v + ".receipts WHERE origin=? OR (sid=? AND (nonce=? OR position=?))",
      origin,
      sid,
      nonce,
      input.position ?? null
    );
    const suppressed = this.denied(origin);
    if (prior.length) {
      check(prior.length === 1 && prior[0].origin === origin, "KEY_REUSED");
      const row = prior[0];
      if (suppressed || !row.fp) return { ref: null, position: row.position, end: row.end, withheld: true };
      check(row.fp === fp, "KEY_REUSED");
      check(row.ref, "UNAVAILABLE");
      this.event(row.ref);
      return { ref: row.ref, position: row.position, end: row.end, replayed: true };
    }
    const now = ctx.now();
    this.changed = true;
    db.run(
      "INSERT INTO " + v + ".streams VALUES(?,?,?,?,?,?,?,NULL,1,0) ON CONFLICT DO NOTHING",
      sid,
      grant.actor,
      grant.host,
      grant.version,
      grant.task ?? null,
      grant.run ?? null,
      now
    );
    const stream = db.one<Stream>("SELECT * FROM " + v + ".streams WHERE sid=?", sid)!;
    const position = input.position ?? stream.next;
    check(position === stream.next, "RESYNC");
    if (stream.closed !== null) check(input.kind === "resumed" || opts.replica, "FENCED");
    const end = position + (input.gapSize ?? 1) - 1;
    check(Number.isSafeInteger(end + 1), "LIMIT");
    const epoch = stream.epoch + (input.kind === "compacted" || input.kind === "resumed" ? 1 : 0);
    const closed = ["closed", "aborted"].includes(input.kind) ? now : null;
    db.run("UPDATE " + v + ".streams SET next=?,closed=?,epoch=? WHERE sid=?", end + 1, closed, epoch, sid);
    const usage = Number(
      db.one("SELECT coalesce(sum(coalesce(size,0)+length(fields)+384),0) AS n FROM " + v + ".events")?.n
    );
    const used = usage + (bytes?.length ?? 0) + Buffer.byteLength(canonical(fields)) + 384;
    const atQuota = used > policy.quota;
    const withheld = suppressed || atQuota;
    const ref = withheld ? null : this.base + "/e/" + uid() + "/r1";
    db.run(
      "INSERT INTO " + v + ".receipts VALUES(?,?,?,?,?,?,?)",
      sid,
      position,
      end,
      nonce,
      origin,
      withheld ? null : fp,
      ref
    );
    if (!ref) {
      if (atQuota) db.run("INSERT INTO denied VALUES(?,?) ON CONFLICT DO NOTHING", this.part.id, origin);
      return { ref, position, end, withheld: true, quotaWarning: atQuota };
    }
    this.validate(fields, input.kind);
    if (!opts.replica && input.targets?.length) fields.mapping = mapTargets(ctx, input.targets);
    if (fields.measure && !opts.replica)
      fields.root = tag(ctx.secret, "measurement", this.part.id, fields.measure.origin);
    if (fields.claim)
      fields.evidenceExpires = opts.replica?.fields.evidenceExpires ?? now + fields.claim.validForSeconds * 1000;
    const expires = Math.min(opts.expires ?? Number.MAX_SAFE_INTEGER, now + policy.retainMs);
    check(expires > now, "UNAVAILABLE");
    const eventScope = scope(ctx);
    const { lastInsertRowid } = db.run(
      "INSERT INTO " +
        v +
        ".events(ref,sid,kind,actor,host,ordinal,at,turn,step,call,action,fidelity,role,scope,task,run,fields,size,digest,expires,epoch,media)" +
        " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      ref,
      sid,
      input.kind,
      grant.actor,
      grant.host,
      position,
      now,
      fields.turn ?? null,
      fields.step ?? null,
      fields.call ?? null,
      fields.action ?? null,
      fidelity,
      witness,
      eventScope,
      grant.task ?? null,
      grant.run ?? null,
      canonical(fields),
      bytes?.length ?? null,
      bytes ? sha(bytes) : null,
      expires,
      epoch,
      media
    );
    if (bytes) {
      for (let i = 0; i < bytes.length; i += chunkSize)
        db.run("INSERT INTO " + v + ".chunks VALUES(?,?,?)", ref, i / chunkSize, bytes.subarray(i, i + chunkSize));
    }
    const doc =
      media !== "binary" && bytes
        ? bytes.toString()
        : fields.claim
          ? [fields.claim.subject, fields.claim.predicate, fields.claim.value].join(" ")
          : null;
    if (doc) db.run("INSERT INTO " + v + ".search(rowid,body) VALUES(?,?)", lastInsertRowid, doc);
    for (const link of linksFor(fields))
      db.run("INSERT INTO " + v + ".links VALUES(?,?,?) ON CONFLICT DO NOTHING", ref, link.relation, link.ref);
    this.invalidate(ref, fields, eventScope);
    return { ref, position, end, quotaWarning: used >= policy.quota * 0.8 };
  }
  /** Close dependencies first, including derived records. A disproof veto is never erased with its basis. */
  erase(reference: string) {
    const { ctx, name: v } = this;
    const db = ctx.db;
    const rows = db.all<{ ref: string; origin: string; seq: number }>(
      "WITH RECURSIVE closure(ref) AS (SELECT ? UNION SELECT source FROM " +
        v +
        ".links l JOIN closure c ON l.target=c.ref) SELECT e.seq,e.ref,r.origin FROM closure c JOIN " +
        v +
        ".events e ON c.ref=e.ref JOIN " +
        v +
        ".receipts r ON e.ref=r.ref",
      reference
    );
    for (const row of rows) {
      db.run("INSERT INTO denied VALUES(?,?) ON CONFLICT DO NOTHING", this.part.id, row.origin);
      db.run("UPDATE " + v + ".receipts SET fp=NULL,ref=NULL WHERE ref=?", row.ref);
      db.run("DELETE FROM " + v + ".search WHERE rowid=?", row.seq);
      db.run("DELETE FROM " + v + ".events WHERE ref=?", row.ref);
      db.run("UPDATE " + v + ".veto SET basis=NULL WHERE basis=?", row.ref);
    }
    if (rows.length) {
      db.run("UPDATE " + v + ".barrier SET epoch=epoch+1");
      db.run("DELETE FROM " + v + ".views");
      db.run("DELETE FROM " + v + ".exposures");
      this.changed = true;
    }
    return rows.map((row) => row.ref);
  }
  expire() {
    const { db } = this.ctx;
    for (const row of db.all<{ ref: string }>(
      "SELECT ref FROM " + this.name + ".events WHERE expires<=?",
      this.ctx.now()
    ))
      this.erase(row.ref);
    const deadline = db.one("SELECT min(expires) AS until FROM " + this.name + ".events")?.until;
    if (typeof deadline === "number") this.earliest = deadline;
  }
  barrier() {
    return this.ctx.db.one("SELECT epoch FROM " + this.name + ".barrier")?.epoch;
  }
}

export function share(source: Vault, team: Vault, reference: string) {
  const { ctx } = source;
  const { db, grant } = ctx;
  const e = source.event(reference);
  check(e.actor === grant.actor && e.sid === source.sid && e.scope === scope(ctx), "UNAVAILABLE");
  const prior = db.one<{ copy: string }>("SELECT copy FROM releases WHERE origin=?", reference);
  if (prior) return team.event(prior.copy).ref;
  const fields = remap(JSON.parse(e.fields), (id) => {
    const link = db.one<{ copy: string }>("SELECT copy FROM releases WHERE origin=?", id);
    check(link, "INCOMPLETE");
    return team.event(link.copy).ref;
  });
  if (fields.measure) fields.root = tag(ctx.secret, "measurement", team.part.id, fields.measure.origin);
  const media = e.media;
  if (media)
    check(
      ctx.policy.classes.includes(media) && grant.classes.includes(media) && ctx.policy.features.includes("bodies"),
      "WITHHELD"
    );
  const bytes = e.size === null ? null : source.bytes(e);
  const origin = tag(ctx.secret, "offer", reference);
  const copy = team.append({ native: origin, kind: fields.kind }, origin, e.role, {
    replica: { fields, bytes, media, fidelity: e.fidelity },
    origin,
    expires: e.expires,
  });
  if (copy.ref) db.run("INSERT INTO releases VALUES(?,?)", reference, copy.ref);
  return copy.ref;
}
export function withVault<T>(
  ctx: Context,
  audience: Audience,
  second: boolean,
  run: (vault: Vault, team?: Vault) => T,
  liveState = false
) {
  check(ctx.grant.audiences.includes(audience), "UNAVAILABLE");
  if (audience === "project") check(ctx.policy.features.includes("team"), "UNSUPPORTED");
  const a = partition(ctx, audience);
  const b = second && audience === "private" ? partition(ctx, "project", true) : undefined;
  const registry =
    liveState && ctx.grant.run && ctx.policy.features.includes("coordination")
      ? attach(ctx, "r", "registry")
      : undefined;
  const parts = b ? [a, b] : [a];
  if (registry) parts.push(registry);
  return commit(ctx, parts, () => {
    const v = new Vault(ctx, a, audience);
    if (liveState && ctx.grant.run) {
      check(!registry?.fresh, "FENCED");
      v.current = Boolean(registry && authorizedRun(ctx));
    }
    const team = b && new Vault(ctx, b, "project");
    v.expire();
    team?.expire();
    const result = run(v, team);
    if (registry && v.current) check(authorizedRun(ctx), "STALE_VIEW");
    check(ctx.now() < Math.min(v.earliest, team?.earliest ?? Number.MAX_SAFE_INTEGER), "STALE_VIEW");
    if (v.changed) advance(ctx, a);
    if (team?.changed) advance(ctx, team.part);
    return result;
  });
}
