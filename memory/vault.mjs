import { createHmac } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { canonical, check, get, hash, open, rows, run, uuid } from "./primitives.mjs";

const ddl = [
  "TABLE @.meta(incarnation TEXT PRIMARY KEY, watermark INTEGER, stamp TEXT, retention INTEGER)",
  "TABLE @.streams(sid TEXT PRIMARY KEY, source TEXT UNIQUE, actor TEXT, host TEXT, session TEXT, child TEXT, profile TEXT, opened INTEGER, closed INTEGER, next INTEGER, context INTEGER)",
  "TABLE @.events(seq INTEGER PRIMARY KEY AUTOINCREMENT,eid TEXT UNIQUE,ref TEXT UNIQUE,sid TEXT REFERENCES streams," +
    "pos INTEGER,last INTEGER,source TEXT UNIQUE,nonce TEXT,fingerprint TEXT,kind TEXT,origin TEXT,turn TEXT," +
    "step TEXT,action TEXT,call TEXT,observed INTEGER,admitted INTEGER,expires INTEGER,scope TEXT," +
    "proof TEXT,fidelity TEXT,media TEXT,bytes INTEGER,digest TEXT,fields TEXT,UNIQUE(sid,pos),UNIQUE(sid,nonce))",
  "INDEX @.by_session ON events(sid,pos)",
  "INDEX @.by_expiry ON events(expires)",
  "TABLE @.chunks(eid TEXT REFERENCES events(eid) ON DELETE CASCADE,part INTEGER,body BLOB,PRIMARY KEY(eid,part))",
  "TABLE @.edges(source TEXT REFERENCES events(ref) ON DELETE CASCADE,relation TEXT,target TEXT REFERENCES events(ref) ON DELETE CASCADE,PRIMARY KEY(source,relation,target))",
  "INDEX @.reverse ON edges(target)",
  "TABLE @.fences(ref TEXT PRIMARY KEY,status TEXT)",
  "TABLE @.gaps(sid TEXT, pos INTEGER, last INTEGER, PRIMARY KEY(sid,pos))",
  "TABLE @.cursors(name TEXT PRIMARY KEY, position INTEGER, fence INTEGER, epoch TEXT, head INTEGER, owner TEXT)",
  "TABLE @.offered(source TEXT PRIMARY KEY, destination TEXT, alias TEXT)",
  "TABLE @.exposure(id TEXT,stage TEXT,packet TEXT,time INTEGER,PRIMARY KEY(id,stage))",
  "VIRTUAL TABLE @.search USING fts5(text,tokenize='unicode61')",
];
export const CHUNK = 65536;
export const MAX = 8 * 1024 * 1024;
export function verifiedBytes(row, chunks) {
  check(row.digest && row.bytes <= MAX && row.bytes >= 0, "UNAVAILABLE");
  check(chunks.length === Math.ceil(row.bytes / CHUNK), "UNAVAILABLE");
  for (const [index, chunk] of chunks.entries()) {
    check(chunk.part === index && chunk.body.length === Math.min(CHUNK, row.bytes - index * CHUNK), "UNAVAILABLE");
  }
  const body = Buffer.concat(chunks.map((item) => item.body));
  check(body.length === row.bytes && hash(body) === row.digest, "UNAVAILABLE");
  return body;
}
export function keyed(ctx, ...value) {
  return createHmac("sha256", ctx.namespace).update(canonical(value)).digest("hex");
}
export function streamKey(ctx) {
  return keyed(
    ctx,
    "native/1",
    ctx.actor,
    ctx.host,
    ctx.session,
    ctx.child ?? null,
    ctx.producer,
    ctx.epoch,
    ctx.treeId,
    ctx.workspace ?? null,
    ctx.issuer ?? null,
  );
}

// All writes are in one SQLite transaction with the authority. The independent
// watermark rejects an older vault copy, even when it still has valid contents.
// Only two fixed aliases ever enter SQL. Each file has its own FTS statistics.
export class Vault {
  constructor(db, home, ctx, audience) {
    this.db = db;
    this.ctx = ctx;
    this.audience = audience;
    this.id = keyed(ctx, "vault/1", ctx.projectId, ctx.group, audience, audience === "private" ? ctx.actor : null);
    this.alias = audience === "private" ? "personal" : "team";
    const file = join(home, this.id + ".sqlite");
    const old = get(db, "SELECT * FROM vaults WHERE id=?", this.id);
    check(
      old
        ? existsSync(file) && lstatSync(file).isFile()
        : !existsSync(file) || (lstatSync(file).isFile() && lstatSync(file).size === 0),
      "FENCED",
    );
    run(db, "ATTACH DATABASE ? AS " + this.alias, file);
    db.exec("PRAGMA " + this.alias + ".secure_delete=ON");
    check(get(db, "PRAGMA " + this.alias + ".journal_mode").journal_mode === "delete", "FENCED");
    if (!old) {
      for (const line of ddl) db.exec("CREATE " + this.sql(line));
      this.run("INSERT INTO @.search(search,rank) VALUES('secure-delete',1)");
      const incarnation = uuid();
      const stamp = uuid();
      this.run("INSERT INTO @.meta VALUES(?,0,?,0)", incarnation, stamp);
      run(db, "INSERT INTO vaults VALUES(?,?,0,?)", this.id, incarnation, stamp);
    }
    this.meta = this.get("SELECT * FROM @.meta");
    check(
      this.meta &&
        (!old ||
          (old.incarnation === this.meta.incarnation &&
            old.watermark === this.meta.watermark &&
            old.stamp === this.meta.stamp)),
      "FENCED",
    );
    this.prefix = "ucmem://local/" + ctx.projectId + "/" + this.id + "/" + this.meta.incarnation + "/e/";
    this.expire();
  }
  sql(sql) {
    return sql.replaceAll("@.", this.alias + ".");
  }
  run(sql, ...params) {
    return run(this.db, this.sql(sql), ...params);
  }
  get(sql, ...params) {
    return get(this.db, this.sql(sql), ...params);
  }
  rows(sql, ...params) {
    return rows(this.db, this.sql(sql), ...params);
  }
  changed(retention = false) {
    const stamp = uuid();
    this.run("UPDATE @.meta SET watermark=watermark+1,stamp=?,retention=retention+?", stamp, Number(retention));
    run(this.db, "UPDATE vaults SET watermark=watermark+1,stamp=? WHERE id=?", stamp, this.id);
    this.meta = this.get("SELECT * FROM @.meta");
  }
  event(ref) {
    check(typeof ref === "string" && ref.startsWith(this.prefix), "UNAVAILABLE");
    const result = this.get("SELECT * FROM @.events WHERE ref=? AND expires>?", ref, this.ctx.time);
    check(result && result.ref === this.prefix + result.eid + "/r1", "UNAVAILABLE");
    return result;
  }
  denied(source) {
    return !!get(this.db, "SELECT 1 FROM blocks WHERE id=? AND source=?", this.id, source);
  }
  currentDeclarations(action = null) {
    // A withdrawn correction leaves its predecessor in history, never current again.
    const declarations = this.rows(
      "SELECT e.action,e.ref FROM @.events e WHERE (? IS NULL OR e.action=?)" +
        " AND (e.kind='ground' OR e.kind='proposal'" +
        " AND json_type(e.fields,'$.grounding') IS NOT NULL)" +
        " AND NOT EXISTS (SELECT 1 FROM @.fences WHERE ref=e.ref AND status='superseded')" +
        " ORDER BY e.seq",
      action,
      action,
    );
    return new Map(declarations.map((row) => [row.action, row.ref]));
  }
  block(source) {
    run(this.db, "INSERT INTO blocks VALUES(?,?) ON CONFLICT DO NOTHING", this.id, source);
  }
  stream(stable, profile) {
    const source = keyed(this.ctx, this.id, stable);
    let stream = this.get("SELECT * FROM @.streams WHERE source=?", source);
    if (!stream) {
      const { actor, host, session, child, time } = this.ctx;
      const sid = uuid();
      this.run(
        "INSERT INTO @.streams VALUES(?,?,?,?,?,?,?,?,NULL,1,0)",
        sid,
        source,
        actor,
        host,
        keyed(this.ctx, this.id, host, session),
        child ? keyed(this.ctx, this.id, host, session, child) : null,
        profile,
        time,
      );
      stream = this.get("SELECT * FROM @.streams WHERE sid=?", sid);
      this.changed();
    }
    return stream;
  }
  payload(row) {
    return verifiedBytes(row, this.rows("SELECT part,body FROM @.chunks WHERE eid=? ORDER BY part", row.eid));
  }
  saveBody(eid, body, media, seq) {
    for (let pos = 0; pos < body.length; pos += CHUNK) {
      this.run("INSERT INTO @.chunks VALUES(?,?,?)", eid, pos / CHUNK, body.subarray(pos, pos + CHUNK));
    }
    if (media === "text/plain")
      this.run("INSERT INTO @.search(rowid,text) VALUES(?,?)", seq, body.toString("utf8"));
  }
  expire() {
    const expired = this.rows("SELECT ref FROM @.events WHERE expires<=?", this.ctx.time);
    if (expired.length) this.erase(expired.map((e) => e.ref));
  }
  rebuild() {
    // Only ever repair a live, matching incarnation. No stale backup or
    // authority override is accepted by this routine.
    check(
      this.get("PRAGMA " + this.alias + ".integrity_check").integrity_check === "ok" &&
        !this.get("PRAGMA " + this.alias + ".foreign_key_check"),
      "FENCED",
    );
    this.run("DROP TABLE IF EXISTS @.search");
    this.run("CREATE VIRTUAL TABLE @.search USING fts5(text,tokenize='unicode61')");
    this.run("INSERT INTO @.search(search,rank) VALUES('secure-delete',1)");
    let events = 0;
    let text = 0;
    for (const { ref } of this.rows("SELECT ref FROM @.events ORDER BY seq")) {
      const row = this.event(ref);
      check(!this.denied(row.source), "FENCED");
      if (row.digest) {
        const body = this.payload(row);
        if (row.media === "text/plain") {
          this.run("INSERT INTO @.search(rowid,text) VALUES(?,?)", row.seq, body.toString("utf8"));
          text++;
        }
      }
      events++;
    }
    this.run("INSERT INTO @.search(search) VALUES('integrity-check')");
    this.changed(true);
    return { events, text };
  }
  erase(refs) {
    this.run("DELETE FROM @.exposure");
    // Walk reverse derivations before deleting anything. Challenges point at
    // their subject, so removing a disproof never deletes that subject's veto.
    const pending = new Set(refs);
    for (const ref of pending) {
      for (const edge of this.rows("SELECT source FROM @.edges WHERE target=?", ref)) pending.add(edge.source);
    }
    for (const ref of pending) {
      const row = this.get("SELECT * FROM @.events WHERE ref=?", ref);
      if (!row) continue;
      this.block(row.source);
      this.block(keyed(this.ctx, "nonce", row.sid, row.nonce));
      this.run("INSERT INTO @.gaps VALUES(?,?,?) ON CONFLICT DO NOTHING", row.sid, row.pos, row.last);
      this.run("DELETE FROM @.search WHERE rowid=?", row.seq);
      this.run("DELETE FROM @.offered WHERE source=?", row.source);
      this.run("DELETE FROM @.events WHERE ref=?", ref);
    }
    this.changed(true);
  }
  veto(ref, status) {
    // Every required dependency is checked on every read. Persist disqualifications
    // too, so expiry of the triggering observation cannot restore a claim.
    const queued = new Set([ref]);
    for (const key of queued) {
      this.run(
        "INSERT INTO @.fences VALUES(?,?) ON CONFLICT(ref) DO UPDATE SET status=" +
          "CASE WHEN excluded.status IN ('refuted','superseded') THEN excluded.status ELSE status END",
        key,
        key === ref ? status : "stale",
      );
      for (const row of this.rows("SELECT source FROM @.edges WHERE target=? AND relation='based_on'", key)) {
        queued.add(row.source);
      }
    }
  }
  find(terms, limit, options = {}) {
    if (!terms.length) return [];
    const literal = matchExpression(terms);
    const where = [];
    const params = [literal];
    if (options.kinds?.length) {
      where.push("e.kind IN (" + options.kinds.map(() => "?").join(",") + ")");
      params.push(...options.kinds);
    }
    if (options.excludeReports) where.push("e.kind NOT IN ('report','challenge','ground','curate')");
    for (const [key, column] of [
      ["session", "e.sid"],
      ["scope", "e.scope"],
      ["run", "json_extract(e.fields,'$.run')"],
    ]) {
      if (options[key]) {
        where.push(column + "=?");
        params.push(options[key]);
      }
    }
    if (options.selected) {
      if (!options.selected.length) return [];
      where.push("e.ref IN (" + options.selected.map(() => "?").join(",") + ")");
      params.push(...options.selected);
    }
    return this.rows(
      "SELECT e.*,bm25(search) score," +
        matchOffset +
        " hit" +
        " FROM @.search JOIN @.events e ON e.seq=search.rowid" +
        " WHERE search MATCH ?" +
        (where.length ? " AND " + where.join(" AND ") : "") +
        " ORDER BY score,e.ref LIMIT ?",
      ...params,
      limit,
    );
  }
}

function boundary(text, bytes, offset) {
  if (!offset || offset === bytes.length) return true;
  if ((bytes[offset] & 0xc0) === 0x80) return false;
  const index = bytes.subarray(0, offset).toString("utf8").length;
  return new Intl.Segmenter("und", { granularity: "grapheme" }).segment(text).containing(index)?.index === index;
}
export function readSpan(vault, params) {
  const row = vault.event(params.ref);
  const body = vault.payload(row);
  const limit = params.maxBytes ?? CHUNK;
  const lo = params.lo ?? 0;
  const hi = params.hi ?? Math.min(body.length, lo + limit);
  check(lo <= hi && hi <= body.length);
  check(hi - lo <= limit, "LIMIT");
  const bytes = body.subarray(lo, hi);
  const encoding = params.encoding ?? "base64";
  if (encoding === "text") {
    check(row.media === "text/plain", "BYTE_BOUNDARY");
    const text = body.toString("utf8");
    check(boundary(text, body, lo) && boundary(text, body, hi), "BYTE_BOUNDARY");
  }
  return {
    ref: row.ref,
    kind: row.kind,
    fidelity: row.fidelity,
    proof: row.proof,
    observed: row.observed,
    scope: row.scope,
    total: body.length,
    digest: row.digest,
    range: [lo, hi],
    encoding,
    data: bytes.toString(encoding === "text" ? "utf8" : "base64"),
    excerptDigest: hash(bytes),
    links: vault.rows(
      "SELECT relation,target FROM @.edges WHERE source=? ORDER BY relation,target LIMIT 64",
      row.ref,
    ),
    next: hi < body.length ? hi : undefined,
  };
}

function matchExpression(terms) {
  return terms.map((t) => '"' + t.replaceAll('"', '""') + '"').join(" OR ");
}
// Use the index's actual token match. BLOB instr counts UTF-8 bytes before
// the first marker, even when case or accent folding changes text length.
const matchOffset = "instr(CAST(highlight(search,0,char(1),'') AS BLOB),x'01')-1";

function firstMatch(row, text, terms) {
  if (!terms.length) return 0;
  if (!text.includes("\0") && !text.includes("\u0001")) return row.hit;
  // NUL truncates FTS5 highlights and SOH collides with our marker. Retokenize
  // this document in memory with equivalent single-byte separators. The index
  // on disk, ranks and the approved bytes stay unchanged.
  const db = open(":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE search USING fts5(text,tokenize='unicode61')");
    run(db, "INSERT INTO search(text) VALUES(?)", text.replaceAll("\0", " ").replaceAll("\u0001", " "));
    return get(db, "SELECT " + matchOffset + " hit FROM search WHERE search MATCH ?", matchExpression(terms))?.hit;
  } finally {
    db.close();
  }
}

export function card(vault, row, terms = []) {
  const result = {
    ref: row.ref,
    kind: row.kind,
    session: row.sid,
    turn: row.turn,
    action: row.action,
    proof: row.proof,
    fidelity: row.fidelity,
    observed: row.observed,
    scope: row.scope,
    score: row.score,
  };
  if (row.media !== "text/plain") return result;
  const body = vault.payload(row);
  const text = body.toString("utf8");
  const graphemes = new Intl.Segmenter("und", { granularity: "grapheme" }).segment(text);
  function floor(offset) {
    if (offset === 0 || offset === body.length) return offset;
    while (offset > 0 && (body[offset] & 0xc0) === 0x80) offset--;
    const index = body.subarray(0, offset).toString("utf8").length;
    const start = graphemes.containing(index).index;
    return start === index ? offset : Buffer.byteLength(text.slice(0, start));
  }
  const hit = firstMatch(row, text, terms);
  check(hit >= 0 && hit <= body.length, "UNAVAILABLE");
  const lo = floor(hit);
  const hi = floor(Math.min(body.length, lo + 256));
  return {
    ...result,
    snippet: body.subarray(lo, hi).toString("utf8"),
    range: [lo, hi],
    truncated: hi - lo < body.length,
  };
}
