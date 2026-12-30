import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { check, execute, hash, keyed, requirePermission, row, rows, uid, type Audience, type Session } from "./core.js";
import { safeText, type Admitted, type Edge, type Fields } from "./event.js";
import { excerpt } from "./ranges.js";

export const chunk = 65536;
export interface EventRow {
  seq: number; ref: string; stream: string; actor: string; at: number; expires: number;
  kind: string; provenance: string; fidelity: string; binary: number; nbytes: number | null;
  digest: string | null; data: string; veto: string | null;
}
export interface RecordView extends Omit<EventRow, "data"> { fields: Fields; edges: Edge[]; text?: string }
type Gate = { incarnation: string; watermark: string };

function schema(name: string) {
  return `
    CREATE TABLE ${name}.checkpoint (id INTEGER PRIMARY KEY, incarnation TEXT NOT NULL, watermark TEXT NOT NULL);
    CREATE TABLE ${name}.receipts(native TEXT PRIMARY KEY, stream TEXT, nonce TEXT, position INTEGER,
      end_position INTEGER, ref TEXT UNIQUE, fingerprint TEXT, UNIQUE(stream,nonce), UNIQUE(stream,position));
    CREATE TABLE ${name}.events(seq INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT UNIQUE NOT NULL, stream TEXT,
      actor TEXT, at INTEGER, expires INTEGER, kind TEXT, provenance TEXT, fidelity TEXT, binary INTEGER,
      nbytes INTEGER, digest TEXT, data TEXT, veto TEXT);
    CREATE INDEX ${name}.streams ON events(stream,seq);
    CREATE INDEX ${name}.expiry ON events(expires);
    CREATE TABLE ${name}.chunks(ref TEXT REFERENCES events(ref) ON DELETE CASCADE,
      part INTEGER, bytes BLOB, PRIMARY KEY(ref,part));
    CREATE TABLE ${name}.links(source TEXT REFERENCES events(ref) ON DELETE CASCADE,
      relation TEXT, target TEXT REFERENCES events(ref) ON DELETE CASCADE, PRIMARY KEY(source,relation,target));
    CREATE INDEX ${name}.back ON links(target);
    CREATE VIRTUAL TABLE ${name}.search USING fts5(ref UNINDEXED, body, tokenize='unicode61');
    INSERT INTO ${name}.search(search,rank) VALUES('secure-delete',1);`;
}

interface SearchOptions {
  kinds?: string[]; stream?: string; run?: string; scope?: string; members?: string; offset?: number;
}

export class Vault {
  readonly name: "personal" | "team";
  readonly vault: string;
  readonly identity: string;
  readonly stream: string;
  readonly actor: string;
  private gate: Gate;
  private readonly db;
  constructor(readonly s: Session, readonly audience: Audience) {
    const { binding, db, project } = s;
    this.db = db;
    this.name = audience === "private" ? "personal" : "team";
    this.vault = keyed(project.key, [audience, audience === "private" ? binding.actor : ""]);
    this.actor = keyed(project.key, [this.vault, binding.actor]);
    this.stream = keyed(project.key, [this.vault, binding.actor, binding.host, binding.session, binding.child, binding.treeRef]);
    const file = join(s.dir, this.vault + ".sqlite");
    const saved = row<Gate>(db, "SELECT * FROM gates WHERE vault=?", this.vault);
    // SQLite may leave an empty attachment after the first transaction
    // rolls back. Only an unallocated, zero-length file is safe to reuse.
    if (existsSync(file)) {
      const st = lstatSync(file);
      check(st.isFile() && (saved || st.size === 0), "FENCED");
    } else check(!saved, "FENCED");
    execute(db, "ATTACH DATABASE ? AS " + this.name, file);
    check(db.prepare("PRAGMA " + this.name + ".journal_mode").get()?.journal_mode === "delete", "FENCED");
    db.exec("PRAGMA " + this.name + ".secure_delete=ON");
    this.gate = saved ?? { watermark: uid(), incarnation: uid() };
    if (!saved) {
      db.exec(schema(this.name));
      execute(db, `INSERT INTO ${this.name}.checkpoint VALUES(1,?,?)`, this.gate.incarnation, this.gate.watermark);
      execute(db, "INSERT INTO gates VALUES(?,?,?)", this.vault, this.gate.incarnation, this.gate.watermark);
    }
    const local = row<Gate>(db, `SELECT * FROM ${this.name}.checkpoint WHERE id=1`);
    check(local && local.watermark === this.gate.watermark && local.incarnation === this.gate.incarnation, "FENCED");
    this.identity = `ucmem://${project.authority}/${project.project}/${this.vault}/${this.gate.incarnation}`;
  }

  cut() {
    return keyed(this.s.project.key, [this.s.binding.key, this.identity, this.gate.watermark, this.s.binding.generation]);
  }

  private advance() {
    const marker = uid();
    check(execute(this.db, "UPDATE gates SET watermark=? WHERE vault=? AND watermark=?",
      marker, this.vault, this.gate.watermark).changes, "FENCED");
    execute(this.db, `UPDATE ${this.name}.checkpoint SET watermark=? WHERE id=1`, marker);
    this.gate.watermark = marker;
  }

  requireEvent(ref: string) {
    const e = row<EventRow>(this.db, `SELECT * FROM ${this.name}.events WHERE ref=? AND expires>?`, ref, this.s.now);
    check(e && e.ref.startsWith(this.identity + "/e/"), "UNAVAILABLE");
    return e;
  }

  bytes(e: EventRow) {
    check(e.digest && e.nbytes !== null, "UNAVAILABLE");
    const parts = rows<{ part: number; bytes: Uint8Array }>(this.db,
      `SELECT part,bytes FROM ${this.name}.chunks WHERE ref=? ORDER BY part`, e.ref);
    check(parts.length === Math.ceil(e.nbytes / chunk) && parts.every((p, i) => i === p.part && p.bytes.length ===
      Math.min(chunk, e.nbytes! - i * chunk)), "UNAVAILABLE");
    const bytes = Buffer.concat(parts.map(p => p.bytes));
    check(bytes.length === e.nbytes && hash(bytes) === e.digest, "UNAVAILABLE");
    return bytes;
  }

  links(ref: string) {
    return rows<Edge>(this.db, `SELECT relation,target FROM ${this.name}.links WHERE source=? ORDER BY relation,target`, ref);
  }

  snapshot(): RecordView[] {
    const all = this.db.prepare(`SELECT * FROM ${this.name}.events ORDER BY seq`).iterate();
    return Array.from(all, entry => {
      const { data, ...e } = entry as unknown as EventRow;
      check(e.expires > this.s.now, "STALE_VIEW");
      const text = e.digest && !e.binary ? this.preview(e, 4096).text : undefined;
      return { ...e, fields: JSON.parse(data), edges: this.links(e.ref), text };
    });
  }

  preview(e: Pick<EventRow, "ref" | "nbytes">, max = 256, term?: string) {
    if (term && e.nbytes && e.nbytes > max) {
      const bytes = this.bytes(this.requireEvent(e.ref));
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const hit = new RegExp(escaped, "iu").exec(bytes.toString("utf8"));
      return excerpt(bytes, max, hit ? Buffer.byteLength(hit.input.slice(0, hit.index)) : 0);
    }
    const first = row<{ bytes: Uint8Array }>(this.db,
      `SELECT bytes FROM ${this.name}.chunks WHERE ref=? AND part=0`, e.ref);
    return excerpt(Buffer.from(first?.bytes ?? []), max);
  }

  private matches(terms: string[], options: SearchOptions) {
    const { kinds, stream, run, scope, members } = options;
    check(terms.length > 0 && terms.length <= 16 && terms.every(t => t.trim() && t.length <= 128));
    const parameters = [terms.map(t => '"' + t.replaceAll('"', '""') + '"').join(" AND ")];
    const filters: string[] = [];
    if (kinds?.length) {
      filters.push(`e.kind IN (${kinds.map(() => "?").join(",")})`);
      parameters.push(...kinds);
    }
    if (stream) { filters.push("e.stream=?"); parameters.push(stream); }
    if (run) { filters.push("json_extract(e.data,'$.run')=?"); parameters.push(run); }
    if (scope) { filters.push("json_extract(e.data,'$.scope')=?"); parameters.push(scope); }
    // The server-issued lease stores only references, never bodies.
    // Intersect it before ordering and paging, even when the array is empty.
    if (members !== undefined) {
      filters.push("e.ref IN (SELECT value FROM json_each(?))");
      parameters.push(members);
    }
    const from = `FROM ${this.name}.search JOIN ${this.name}.events e ON search.ref=e.ref
      WHERE search MATCH ? ${filters.length ? "AND " + filters.join(" AND ") : ""}`;
    return { from, parameters };
  }

  selection(terms: string[], options: SearchOptions) {
    const { from, parameters } = this.matches(terms, options);
    return row<{ refs: string }>(this.db, "SELECT json_group_array(e.ref) refs " + from, ...parameters)!.refs;
  }

  search(terms: string[], maximum: number, options: SearchOptions = {}) {
    const { from, parameters } = this.matches(terms, options);
    const found = rows<EventRow & { score: number }>(this.db,
      `SELECT e.*,bm25(search) score ${from} ORDER BY score,e.ref LIMIT ? OFFSET ?`,
      ...parameters, maximum, options.offset ?? 0);
    return found.map(e => ({
      ref: e.ref, session: e.stream, turn: JSON.parse(e.data).turn, run: JSON.parse(e.data).run,
      kind: e.kind, provenance: e.provenance, fidelity: e.fidelity, score: e.score,
      ...this.preview(e, 256, terms[0]),
    }));
  }

  fresh() {
    const expiry = row<{ expires: number | null }>(this.db, `SELECT min(expires) expires FROM ${this.name}.events`);
    check(expiry?.expires == null || expiry.expires > this.s.clock(), "STALE_VIEW");
  }

  expired() {
    return rows<{ ref: string }>(this.db, `SELECT ref FROM ${this.name}.events WHERE expires<=?`, this.s.now).map(x => x.ref);
  }

  private sourceKey(native: string) {
    const b = this.s.binding;
    return keyed(this.s.project.key, [this.vault, b.host, b.actor, b.session, b.child, native]);
  }

  suppress(native: string) {
    const key = this.sourceKey(native);
    const old = row<{ ref: string }>(this.db, `SELECT ref FROM ${this.name}.receipts WHERE native=?`, key);
    execute(this.db, "INSERT OR IGNORE INTO denied VALUES(?,?)", this.vault, key);
    return old?.ref;
  }

  purge(refs: string[]) {
    const removed: string[] = [];
    const pending = new Set(refs);
    for (const ref of pending) {
      const receipt = row<{ native: string; fingerprint: string | null }>(this.db,
        `SELECT native,fingerprint FROM ${this.name}.receipts WHERE ref=?`, ref);
      if (!receipt?.fingerprint) continue;
      const children = rows<{ source: string }>(this.db,
        `SELECT source FROM ${this.name}.links WHERE target=?`, ref);
      for (const c of children) pending.add(c.source);
      // Denials live outside the archive. A stale restored database cannot
      // pass the independently committed watermark check.
      execute(this.db, "INSERT OR IGNORE INTO denied VALUES(?,?)", this.vault, receipt.native);
      execute(this.db, `UPDATE ${this.name}.receipts SET fingerprint=NULL WHERE ref=?`, ref);
      execute(this.db, `DELETE FROM ${this.name}.search WHERE ref=?`, ref);
      execute(this.db, `DELETE FROM ${this.name}.events WHERE ref=?`, ref);
      removed.push(ref);
    }
    if (removed.length) this.advance();
    return removed;
  }

  veto(target: string, reason: string) {
    const pending = new Set([target]);
    for (const ref of pending) {
      execute(this.db, `UPDATE ${this.name}.events SET veto=?
        WHERE ref=? AND (veto IS NULL OR ? IN ('refuted','superseded'))`, reason, ref, reason);
      for (const child of rows<{ source: string }>(this.db,
        `SELECT source FROM ${this.name}.links WHERE target=? AND relation IN ('based_on','derived_from')`, ref)) {
        pending.add(child.source);
      }
    }
  }

  private invalidate(event: Admitted, ref: string) {
    for (const edge of event.edges) {
      if (edge.relation === "challenges" || edge.relation === "contradicts") this.veto(edge.target, "questioned");
      if (edge.relation === "supersedes" || edge.relation === "corrects") this.veto(edge.target, "superseded");
    }
    const claim = event.fields.claim;
    if (claim) {
      // Arrival order must not control whether a disproved hypothesis
      // comes back after its counterexample is erased.
      const contrary = row(this.db, `SELECT ref FROM ${this.name}.events
        WHERE json_extract(data,'$.scope')=? AND json_extract(data,'$.measurement.subject')=?
        AND json_extract(data,'$.measurement.predicate')=?
        AND (json_extract(data,'$.measurement.value')<>? OR coalesce(json_extract(data,'$.measurement.units'),'')<>?)`,
        event.fields.scope!, claim.subject, claim.predicate, claim.value, claim.units ?? "");
      if (contrary) this.veto(ref, "questioned");
    }
    const fact = event.fields.measurement;
    if (!fact) return;
    const candidates = rows<{ ref: string }>(this.db,
      `SELECT ref FROM ${this.name}.events WHERE json_extract(data,'$.scope')=?
        AND json_extract(data,'$.claim.subject')=? AND json_extract(data,'$.claim.predicate')=?
        AND (json_extract(data,'$.claim.value')<>? OR coalesce(json_extract(data,'$.claim.units'),'')<>?)`,
      event.fields.scope!, fact.subject, fact.predicate, fact.value, fact.units ?? "");
    for (const c of candidates) this.veto(c.ref, "questioned");
  }

  append(event: Admitted, native: string, nonce: string, position?: number, through?: number, until?: number) {
    const { db, s, name, actor, stream } = this;
    safeText(JSON.stringify(event.fields));
    const source = this.sourceKey(native);
    check(!row(db, "SELECT 1 FROM denied WHERE vault=? AND native=?", this.vault, source), "UNAVAILABLE");
    const key = keyed(s.project.key, [this.vault, nonce]);
    const data = JSON.stringify(event.fields);
    const fingerprint = keyed(s.project.key, [source, event.kind, event.provenance, event.fidelity, event.fields,
      event.edges, event.binary, event.bytes && hash(event.bytes), position, through]);
    const old = row<{ ref: string; fingerprint: string; stream: string }>(db,
      `SELECT * FROM ${name}.receipts WHERE native=? OR (stream=? AND nonce=?)`, source, stream, key);
    if (old) {
      check(old.fingerprint && old.fingerprint === fingerprint && old.stream === stream, "KEY_REUSED");
      this.requireEvent(old.ref);
      return { ref: old.ref, replayed: true };
    }
    const next = Number(db.prepare(`SELECT coalesce(max(end_position),0)+1 n FROM ${name}.receipts WHERE stream=?`)
      .get(stream)?.n);
    check(position == null || position === next, position && position < next ? "KEY_REUSED" : "RESYNC");
    const ref = this.identity + "/e/" + uid() + "/r1";
    const expires = Math.min(until ?? Infinity, s.now + s.binding.retentionMs);
    const used = Number(db.prepare(`SELECT coalesce(sum(nbytes),0) n FROM ${name}.events WHERE actor=?`).get(actor)?.n);
    const atLimit = used + (event.bytes?.length ?? 0) > s.binding.quota;
    if (atLimit) check(!event.fields.claim && !event.fields.measurement && !event.fields.grounding, "LIMIT");
    const bytes = atLimit ? undefined : event.bytes;
    const fields = atLimit ? JSON.stringify({ ...event.fields, reason: "quota" }) : data;
    for (const link of event.edges) this.requireEvent(link.target);
    execute(db, `INSERT INTO ${name}.receipts VALUES(?,?,?,?,?,?,?)`,
      source, stream, key, next, through ?? next, ref, fingerprint);
    execute(db, `INSERT INTO ${name}.events(ref,stream,actor,at,expires,kind,provenance,fidelity,binary,nbytes,digest,data)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, ref, stream, actor, s.now, expires, event.kind, event.provenance,
      atLimit ? "metadata" : event.fidelity, event.binary ? 1 : 0, bytes?.length ?? null, bytes ? hash(bytes) : null, fields);
    for (const link of event.edges) execute(db, `INSERT OR IGNORE INTO ${name}.links VALUES(?,?,?)`, ref, link.relation, link.target);
    this.invalidate(event, ref);
    if (bytes) {
      for (let at = 0; at < bytes.length; at += chunk) {
        execute(db, `INSERT INTO ${name}.chunks VALUES(?,?,?)`, ref, at / chunk, bytes.subarray(at, at + chunk));
      }
      if (!event.binary) execute(db, `INSERT INTO ${name}.search VALUES(?,?)`, ref, bytes.toString("utf8"));
    }
    this.advance();
    return { ref, replayed: false, fidelity: atLimit ? "metadata" : event.fidelity,
      warning: atLimit ? "quota" : (used + (bytes?.length ?? 0) >= s.binding.quota * 0.8 ? "near quota" : undefined) };
  }

  reconstruct(ref: string): Admitted {
    const e = this.requireEvent(ref);
    return {
      kind: e.kind, fields: JSON.parse(e.data), edges: this.links(ref),
      bytes: e.digest ? this.bytes(e) : undefined, binary: Boolean(e.binary),
      fidelity: e.fidelity as Admitted["fidelity"], provenance: e.provenance as Admitted["provenance"],
    };
  }
}

export class Vaults {
  private open = new Map<Audience, Vault>();
  constructor(readonly s: Session) {}
  use(audience: Audience): Vault {
    const prior = this.open.get(audience);
    if (prior) return prior;
    const vault = new Vault(this.s, audience);
    this.open.set(audience, vault);
    const expired = vault.expired();
    if (expired.length) this.remove(vault, expired);
    return vault;
  }
  read(audience: Audience) {
    requirePermission(this.s, "read");
    if (audience === "project") requirePermission(this.s, "team");
    return this.use(audience);
  }
  remove(vault: Vault, refs: string[]) {
    const removed = vault.purge(refs);
    if (vault.audience !== "private") return;
    const copies = removed.flatMap(ref => rows<{ target: string }>(this.s.db, "SELECT target FROM copies WHERE source=?", ref));
    if (copies.length) this.use("project").purge(copies.map(x => x.target));
  }
  release(source: string) {
    const privateVault = this.use("private");
    const team = this.use("project");
    const local = privateVault.requireEvent(source);
    const prior = row<{ target: string }>(this.s.db, "SELECT target FROM copies WHERE source=?", source);
    if (prior) return team.requireEvent(prior.target).ref;
    const draft = privateVault.reconstruct(source);
    // Explicitly translate every dependency. Never store private locators,
    // ranks, stream positions, review states or receipt IDs in the project log.
    function translate(ref: string) {
      const mapping = row<{ target: string }>(team.s.db, "SELECT target FROM copies WHERE source=?", ref);
      check(mapping, "UNAVAILABLE");
      return team.requireEvent(mapping.target).ref;
    }
    draft.edges = draft.edges.map(link => ({ ...link, target: translate(link.target) }));
    const f = draft.fields;
    if (f.claim) {
      f.claim.evidence = f.claim.evidence.map(c => ({ ...c, ref: translate(c.ref) }));
      if (f.claim.supersedes) f.claim.supersedes = translate(f.claim.supersedes);
    }
    if (f.supersedes) f.supersedes = translate(f.supersedes);
    if (f.review) f.review = translate(f.review);
    if (draft.bytes && !draft.binary) check(!draft.bytes.includes("ucmem://"), "WITHHELD");
    check(!JSON.stringify(draft.fields).includes(privateVault.identity), "WITHHELD");
    const target = team.append(draft, hash(source), hash(source), undefined, undefined, local.expires).ref;
    execute(this.s.db, "INSERT INTO copies VALUES(?,?)", source, target);
    return target;
  }
  fresh() { for (const vault of this.open.values()) vault.fresh(); }
}
