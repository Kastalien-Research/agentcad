import { existsSync, lstatSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Binding, Desk, id, opaque, requireThat, type Right, type Role, sha, Sql, stable, uuid } from "./base.js";
import {
  admitted,
  type Event,
  type Fields,
  type Item,
  type Link,
  type Mapper,
  observed,
  type Observation,
  type RecordRow,
  ref,
  type Scope,
  unpack,
  validateEvent,
  type View,
} from "./events.js";
import { Registry } from "./registry.js";

const layout = `
  PRAGMA user_version=1;
  PRAGMA journal_mode=DELETE;
  CREATE TABLE barrier(stamp TEXT);
  CREATE TABLE streams(sid TEXT PRIMARY KEY, session TEXT UNIQUE, actor TEXT, host TEXT, adapter TEXT, run TEXT,
    first INTEGER, closed INTEGER, next INTEGER, epoch INTEGER, partial INTEGER);
  CREATE TABLE receipts(sid TEXT, pos INTEGER, endPos INTEGER, nonce TEXT, native TEXT UNIQUE, fingerprint TEXT,
    ref TEXT UNIQUE, PRIMARY KEY(sid,pos), UNIQUE(sid,nonce));
  CREATE TABLE events(seq INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT UNIQUE, session TEXT REFERENCES streams(session),
    kind TEXT, ordinal INTEGER, observed INTEGER, admitted INTEGER, turn TEXT, step TEXT, action TEXT, call TEXT,
    run TEXT, task TEXT, fidelity TEXT, provenance TEXT, bytes INTEGER, digest TEXT, expires INTEGER,
    fields TEXT, epoch INTEGER, preview TEXT);
  CREATE INDEX by_session ON events(session,ordinal);
  CREATE INDEX by_expiry ON events(expires);
  CREATE INDEX by_action ON events(action,session);
  CREATE TABLE payload(ref TEXT REFERENCES events(ref) ON DELETE CASCADE, part INTEGER, content BLOB, PRIMARY KEY(ref,part));
  CREATE VIRTUAL TABLE docs USING fts5(text, tokenize='unicode61');
  INSERT INTO docs(docs,rank) VALUES('secure-delete',1);
  CREATE TABLE links(source TEXT REFERENCES events(ref) ON DELETE CASCADE, relation TEXT,
    target TEXT REFERENCES events(ref) ON DELETE CASCADE, lo INTEGER, hi INTEGER);
  CREATE INDEX reverse_edges ON links(target,source);
  CREATE TABLE veto(ref TEXT PRIMARY KEY, status TEXT);
  CREATE TABLE pages(handle TEXT PRIMARY KEY, binding TEXT, kind TEXT, filter TEXT, data TEXT, until INTEGER);
  CREATE TABLE feeds(workspace TEXT PRIMARY KEY, epoch TEXT, startAfter INTEGER, after INTEGER, fence INTEGER,
    source TEXT, sid TEXT, until INTEGER);
  CREATE TABLE journal(workspace TEXT, seq INTEGER, fingerprint TEXT, PRIMARY KEY(workspace,seq));
`;
type VaultRow = { vid: string; incarnation: string; stamp: string; retention: number };
type Stream = {
  sid: string;
  session: string;
  actor: string;
  host: string;
  adapter: string;
  run: string | null;
  first: number;
  closed: number | null;
  next: number;
  epoch: number;
  partial: number;
};
export type Receipt = { ref: string; session: string; fidelity: string; digest: string | null; bytes: number | null };
export const readers: Role[] = ["reader", "reporter", "host", "executor", "evaluator", "importer", "coordinator"];
const writers: Role[] = ["host", "executor", "importer", "coordinator"];
const name = (actor?: string) => (actor === undefined ? "project" : "private:" + id.parse(actor));
const fileFor = (d: Desk, row: VaultRow) => join(d.home, id.parse(row.vid) + ".sqlite");
export const chunkSize = 65536;

export class Archive {
  readonly d: Desk;
  readonly map?: Mapper;
  constructor(d: Desk, map?: Mapper) {
    this.d = d;
    this.map = map;
  }
  /** Owner creates one physical FTS corpus per exact audience. */
  provision(actor?: string) {
    const audience = name(actor);
    return this.d.tx(() => {
      requireThat(!this.d.one("SELECT 1 FROM vaults WHERE audience=?", audience), "KEY_REUSED");
      const row = { vid: uuid(), incarnation: uuid(), stamp: uuid(), retention: 0 };
      const file = fileFor(this.d, row);
      writeFileSync(file, "", { mode: 0o600, flag: "wx" });
      const vault = new Sql(file);
      try {
        vault.exec(layout);
        vault.run("INSERT INTO barrier VALUES(?)", row.stamp);
      } finally {
        vault.close();
      }
      this.d.run("INSERT INTO vaults VALUES(?,?,?,?,0)", audience, row.vid, row.incarnation, row.stamp);
      return row.vid;
    });
  }
  private attach(alias: "v" | "dest", audience: string) {
    const row = this.d.one<VaultRow>("SELECT * FROM vaults WHERE audience=?", audience);
    requireThat(row, "UNAVAILABLE");
    const file = fileFor(this.d, row);
    requireThat(existsSync(file) && !lstatSync(file).isSymbolicLink(), "UNAVAILABLE");
    this.d.run(`ATTACH DATABASE ? AS ${alias}`, file);
    this.d.exec(`PRAGMA ${alias}.synchronous=FULL; PRAGMA ${alias}.secure_delete=ON`);
    return row;
  }
  private check(alias: "v" | "dest", row: VaultRow) {
    const stamp = this.d.one<{ stamp: string }>(`SELECT stamp FROM ${alias}.barrier`)?.stamp;
    const saved = this.d.one<VaultRow>("SELECT * FROM vaults WHERE vid=?", row.vid);
    // The file name is selected before ATTACH. A peer can commit between that
    // lookup and BEGIN IMMEDIATE. Validate both live stamps in the same locked
    // snapshot, preserving the separate file/incarnation and restore fences.
    requireThat(
      saved?.incarnation === row.incarnation &&
        stamp === saved.stamp &&
        this.d.one<{ user_version: number }>(`PRAGMA ${alias}.user_version`)?.user_version === 1,
      "FENCED",
    );
    row.stamp = saved.stamp;
    row.retention = saved.retention;
  }
  private validate(b: Binding, alias: "v" | "dest", row: VaultRow) {
    this.check(alias, row);
    return new Vault(this.d, b, row, alias, this.map);
  }
  access<T>(token: string, which: View, roles: Role[], needs: Right[], body: (v: Vault) => T): T {
    requireThat(which === "private" || which === "project");
    const initial = this.d.auth(token, roles, which, ...needs);
    const row = this.attach("v", name(which === "private" ? initial.actor : undefined));
    try {
      // Expiry must survive a failed read of the very record that expired.
      if (this.d.one("SELECT 1 FROM v.events WHERE expires<=? LIMIT 1", this.d.clock())) {
        this.d.tx(() => this.validate(this.d.auth(token, roles, which, ...needs), "v", row).expire());
      }
      return this.d.tx(() => {
        const b = this.d.auth(token, roles, which, ...needs);
        const v = this.validate(b, "v", row);
        v.expire();
        const result = body(v);
        this.d.auth(token, roles, which, ...needs);
        v.assertFresh();
        return result;
      });
    } finally {
      this.d.exec("DETACH v");
    }
  }
  append(token: string, which: View, events: Observation[], report = false) {
    requireThat(events.length > 0 && events.length <= 128, "LIMIT");
    return this.access(
      token,
      which,
      report ? ["reporter"] : writers,
      which === "project" ? ["capture", "publish"] : ["capture"],
      (v) => events.map((e) => v.append(observed.parse(e), report)),
    );
  }
  /** Only approved, self-contained source observations cross audiences. */
  publish(token: string, key: string, source: string) {
    const initial = this.d.auth(token, ["host", "executor"], "publish", "private", "project", "capture", "bodies");
    const primary = this.attach("v", name(initial.actor));
    try {
      const target = this.attach("dest", name());
      try {
        return this.d.tx(() => {
          const b = this.d.auth(token, ["host", "executor"], "publish", "private", "project", "capture", "bodies");
          const src = this.validate(b, "v", primary);
          const dest = this.validate(b, "dest", target);
          src.expire();
          dest.expire();
          const e = src.get(source);
          requireThat(
            e.fields.actor === b.actor &&
              e.provenance === b.role &&
              e.fidelity === "exact" &&
              e.preview !== null &&
              !e.links.length &&
              !e.fields.grounding &&
              !e.fields.claim &&
              e.session === src.stream()?.session &&
              ["returned", "error", "test_result", "effect"].includes(e.kind),
            "UNAVAILABLE",
          );
          const body = src.bytes(e);
          requireThat(Buffer.from(body.toString()).equals(body));
          const receipt = dest.append(
            observed.parse({
              nonce: key,
              native: opaque(this.d.config.secret, ["release", source]),
              kind: e.kind,
              text: body.toString(),
              observedAt: e.observed ?? e.admitted,
              outcome: e.fields.outcome,
            }),
            false,
            e.expires,
          );
          requireThat(receipt.fidelity === "exact" && receipt.digest === e.digest, "LIMIT");
          this.d.run("INSERT INTO copies VALUES(?,?) ON CONFLICT DO NOTHING", source, receipt.ref);
          return receipt;
        });
      } finally {
        this.d.exec("DETACH dest");
      }
    } finally {
      this.d.exec("DETACH v");
    }
  }
  /** Control path stays available when history is disabled. */
  purge(source: string, actor?: string) {
    return this.withdraw({ source }, actor);
  }
  denyNative(sid: string, native: string, actor?: string) {
    return this.withdraw({ sid, native: id.parse(native) }, actor);
  }
  private withdraw(input: { source: string } | { sid: string; native: string }, actor?: string) {
    const p = this.attach("v", name(actor));
    try {
      const target =
        actor && this.d.one("SELECT 1 FROM vaults WHERE audience='project'") ? this.attach("dest", name()) : undefined;
      try {
        return this.d.tx(() => {
          this.check("v", p);
          const v = new Vault(this.d, undefined, p, "v");
          let source;
          if ("source" in input) source = input.source;
          else {
            const b = this.d.bound(input.sid);
            requireThat(actor === undefined || b.actor === actor);
            const native = nativeKey(this.d, b, input.native);
            this.d.run("INSERT INTO tombstones VALUES(?,?) ON CONFLICT DO NOTHING", p.vid, native);
            source = this.d.one<{ ref: string }>("SELECT ref FROM v.receipts WHERE native=?", native)?.ref;
            if (!source) return { withdrawn: 0 };
          }
          const copy = this.d.one<{ destination: string }>("SELECT destination FROM copies WHERE source=?", source);
          if (copy) {
            requireThat(target, "FENCED");
            this.check("dest", target);
            new Vault(this.d, undefined, target, "dest").erase([copy.destination]);
            this.d.run("DELETE FROM copies WHERE source=?", source);
          }
          return v.erase([source]);
        });
      } finally {
        if (target) this.d.exec("DETACH dest");
      }
    } finally {
      this.d.exec("DETACH v");
    }
  }
}

function nativeKey(d: Desk, b: { host: string; native: string; child: string }, native: string) {
  return opaque(d.config.secret, [b.host, b.native, b.child, native]);
}

export class Vault {
  private deadline = Number.MAX_SAFE_INTEGER;
  readonly d: Desk;
  readonly b: Binding;
  readonly row: VaultRow;
  readonly schema: "v" | "dest";
  readonly map?: Mapper;
  constructor(d: Desk, b: Binding | undefined, row: VaultRow, schema: "v" | "dest", map?: Mapper) {
    this.d = d;
    this.b = b!;
    this.row = row;
    this.schema = schema;
    this.map = map;
  }
  get prefix() {
    const c = this.d.config;
    return `ucmem://${c.issuer}/${c.project}/${this.row.vid}/${this.row.incarnation}`;
  }
  get cut() {
    return opaque(this.d.config.secret, [this.row.stamp, this.d.generation, this.b.tokenId]);
  }
  // A continuation or supporting fact can only shorten this transaction's lease.
  limitValidity(until: number) {
    this.deadline = Math.min(this.deadline, until);
  }
  get validUntil() {
    return Math.min(this.deadline, this.b.until, this.b.expires);
  }
  assertFresh() {
    const now = this.d.clock();
    requireThat(
      now < this.validUntil && !this.d.one("SELECT 1 FROM v.events WHERE expires<=? LIMIT 1", now),
      "STALE_VIEW",
    );
  }
  get scope(): Scope {
    let manifest: string | null = null;
    if (this.b.run) {
      requireThat(this.b.attempt !== undefined, "FENCED");
      manifest = new Registry(this.d).current(this.b.run, this.b.attempt).digest;
    }
    return {
      tree: this.b.tree,
      environment: this.b.environment,
      toolVersion: this.b.toolVersion,
      task: this.b.task ?? null,
      manifest,
      validator: "diagnostic-1",
    };
  }
  private touch(denial = false) {
    const stamp = uuid();
    this.d.run(`UPDATE ${this.schema}.barrier SET stamp=?`, stamp);
    this.d.run("UPDATE vaults SET stamp=?, retention=retention+? WHERE vid=?", stamp, denial ? 1 : 0, this.row.vid);
    this.row.stamp = stamp;
    if (denial) {
      this.row.retention++;
      this.d.exec(`DELETE FROM ${this.schema}.pages`);
    }
  }
  stream() {
    return this.d.one<Stream>(`SELECT * FROM ${this.schema}.streams WHERE sid=?`, this.b.sid);
  }
  private ensureStream() {
    const b = this.b;
    this.d.run(
      `INSERT INTO ${this.schema}.streams VALUES(?,?,?,?,?,?,?,NULL,1,0,0) ON CONFLICT DO NOTHING`,
      b.sid,
      uuid(),
      b.actor,
      b.host,
      b.adapter,
      b.run ?? null,
      this.d.clock(),
    );
    return this.stream()!;
  }
  private links(e: Event) {
    const links = [...e.links];
    const resources = e.grounding?.status === "cited" ? e.grounding.sources : [];
    for (const s of [...resources, e.resource]) if (s?.evidence) links.push({ ...s.evidence, relation: "based_on" });
    for (const l of links) {
      const target = this.get(l.ref);
      if (l.range) {
        const [lo, hi] = l.range;
        requireThat(target.bytes !== null && lo <= hi && hi <= target.bytes);
      }
      if (l.relation === "corrects")
        requireThat(
          target.fields.actor === this.b.actor &&
            e.kind === "ground" &&
            target.action === e.action &&
            ["ground", "proposal"].includes(target.kind),
          "UNAVAILABLE",
        );
      if (l.relation === "supersedes")
        requireThat(
          target.kind === "claim" &&
            e.kind === "claim" &&
            target.fields.actor === this.b.actor &&
            stable(target.fields.scope) === stable(this.scope),
          "UNAVAILABLE",
        );
      if (l.relation === "contradicts")
        requireThat(
          target.kind === "claim" && e.kind === "challenge" && stable(target.fields.scope) === stable(this.scope),
          "UNAVAILABLE",
        );
    }
    return links;
  }
  append(e: Event, report: boolean, expiryCap?: number): Receipt {
    const { d, b, schema: t } = this;
    validateEvent(e, b, report);
    const s = this.ensureStream();
    const c = d.config;
    const native = nativeKey(d, b, e.native ?? b.role + "." + e.nonce);
    requireThat(!d.one("SELECT 1 FROM tombstones WHERE vid=? AND source=?", this.row.vid, native), "UNAVAILABLE");
    const old = d.all<{ fingerprint: string; ref: string }>(
      `SELECT fingerprint,ref FROM ${t}.receipts
      WHERE native=? OR (sid=? AND (nonce=? OR (? BETWEEN pos AND endPos)))`,
      native,
      s.sid,
      e.nonce,
      e.position ?? null,
    );
    const fingerprint = opaque(c.secret, [b.role, e]);
    if (old.length) {
      requireThat(old.length === 1 && old[0].fingerprint === fingerprint, "KEY_REUSED");
      return this.receipt(old[0].ref);
    }
    requireThat(!s.closed && (e.position === undefined || e.position === s.next), "RESYNC");
    const end = s.next + (e.lost ?? 1) - 1;
    const now = d.clock();
    const expires = Math.min(now + c.retentionMs, expiryCap ?? Number.MAX_SAFE_INTEGER);
    const links = this.links(e);
    const fields: Fields = {
      scope: this.scope,
      actor: b.actor,
      adapter: b.adapter,
      targets: {},
      tool: e.tool,
      claim: e.claim,
      fact: e.fact,
      outcome: e.outcome,
      grounding: e.grounding,
      exposure: e.exposure,
      resource: e.resource,
      module: e.module,
    };
    if (e.origin) fields.origin = opaque(c.secret, [this.row.vid, e.origin]);
    for (const path of e.targets ?? []) {
      const map = this.map?.(b, path);
      fields.targets[path] = map
        ? map.names.map((m) => m + "@" + sha(stable([c.project, b.tree, b.worktree, map.mapping])).slice(0, 24))
        : [];
    }
    if (e.kind === "ground") {
      const prior = d.one<RecordRow>(
        `SELECT * FROM ${t}.events WHERE action=? AND session=? AND kind IN ('proposal','ground') ORDER BY seq DESC LIMIT 1`,
        e.action!,
        s.session,
      );
      requireThat(prior, "UNAVAILABLE");
      const declaration = JSON.parse(prior.fields) as Fields;
      requireThat(
        !declaration.grounding || links.some((l) => l.relation === "corrects" && l.ref === prior.ref),
        "KEY_REUSED",
      );
      if (e.grounding?.status === "cited")
        for (const pointer of e.grounding.sources) {
          if (pointer.target) requireThat(Object.hasOwn(declaration.targets, pointer.target));
        }
      fields.targets = declaration.targets;
      links.push({ ref: prior.ref, relation: "based_on" });
    }
    let body = admitted(e, b);
    const usage = d.one<{ n: number }>(`SELECT COALESCE(SUM(bytes),0) AS n FROM ${t}.events`)!.n;
    if (usage + (body.data?.length ?? 0) > c.quota) body = { fidelity: "withheld" };
    requireThat(
      !["claim", "challenge", "measurement", "ground", "association", "observation"].includes(e.kind) ||
        (b.rights.includes("bodies") && body.fidelity !== "withheld"),
      "UNSUPPORTED",
    );
    const seqRef = this.prefix + "/e/" + uuid() + "/r1";
    const digest = body.data ? sha(body.data) : null;
    const bytes = body.data?.length ?? null;
    const epoch = s.epoch + (e.kind === "reset" ? 1 : 0);
    d.run(`INSERT INTO ${t}.receipts VALUES(?,?,?,?,?,?,?)`, s.sid, s.next, end, e.nonce, native, fingerprint, seqRef);
    const seq = d.run(
      `INSERT INTO ${t}.events VALUES(NULL,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      seqRef,
      s.session,
      e.kind,
      s.next,
      e.observedAt ?? null,
      now,
      e.turn ?? null,
      e.step ?? null,
      e.action ?? null,
      e.call ?? null,
      b.run ?? null,
      b.task ?? null,
      body.fidelity,
      b.role,
      bytes,
      digest,
      expires,
      stable(fields),
      epoch,
      body.text === undefined ? null : excerpt(body.text),
    ).lastInsertRowid;
    if (body.data)
      for (let pos = 0; pos < body.data.length; pos += chunkSize) {
        d.run(
          `INSERT INTO ${t}.payload VALUES(?,?,?)`,
          seqRef,
          pos / chunkSize,
          body.data.subarray(pos, pos + chunkSize),
        );
      }
    if (body.text !== undefined) d.run(`INSERT INTO ${t}.docs(rowid,text) VALUES(?,?)`, seq, body.text);
    for (const l of links) {
      d.run(
        `INSERT INTO ${t}.links VALUES(?,?,?,?,?)`,
        seqRef,
        l.relation,
        l.ref,
        l.range?.[0] ?? null,
        l.range?.[1] ?? null,
      );
      if (l.relation === "contradicts" || l.relation === "supersedes" || l.relation === "corrects")
        this.veto(l.ref, l.relation === "contradicts" ? "questioned" : "superseded");
    }
    if (e.fact || e.claim) {
      const p = e.fact ?? e.claim!;
      const conflicting = d.all<RecordRow>(
        `SELECT * FROM ${t}.events WHERE kind IN ('claim','measurement') AND ref<>?`,
        seqRef,
      );
      for (const row of conflicting) {
        const prior = JSON.parse(row.fields) as Fields;
        const v = prior.claim ?? prior.fact;
        if (
          v &&
          v.subject === p.subject &&
          v.predicate === p.predicate &&
          p.value !== v.value &&
          stable(prior.scope) === stable(fields.scope)
        ) {
          if (e.fact && prior.claim) this.veto(row.ref, "refuted");
          if (e.claim && prior.fact) this.veto(seqRef, "refuted");
        }
      }
    }
    d.run(
      `UPDATE ${t}.streams SET next=?,epoch=?,closed=?,partial=MAX(partial,?) WHERE sid=?`,
      end + 1,
      epoch,
      e.kind === "closed" ? now : null,
      e.kind === "gap" || body.fidelity === "withheld" ? 1 : 0,
      s.sid,
    );
    this.touch();
    return { ref: seqRef, session: s.session, digest, bytes, fidelity: body.fidelity };
  }
  private veto(target: string, status: string) {
    this.d.run(
      `INSERT INTO ${this.schema}.veto VALUES(?,?) ON CONFLICT(ref) DO UPDATE SET status=excluded.status
      WHERE status='questioned' OR excluded.status='refuted'`,
      target,
      status,
    );
  }
  receipt(target: string): Receipt {
    const { session, bytes, digest, fidelity } = this.get(target);
    return { ref: target, session, bytes, digest, fidelity };
  }
  get(target: string): Item {
    requireThat(ref.safeParse(target).success && target.startsWith(this.prefix + "/e/"), "UNAVAILABLE");
    const row = this.d.one<RecordRow>(
      `SELECT * FROM ${this.schema}.events WHERE ref=? AND expires>?`,
      target,
      this.d.clock(),
    );
    requireThat(row, "UNAVAILABLE");
    const links = this.d.all<{ relation: Link["relation"]; target: string; lo: number | null; hi: number }>(
      `SELECT * FROM ${this.schema}.links WHERE source=?`,
      target,
    );
    return unpack(
      row,
      links.map((l) => ({
        relation: l.relation,
        ref: l.target,
        ...(l.lo === null ? {} : { range: [l.lo, l.hi] as [number, number] }),
      })),
    );
  }
  bytes(row: Item) {
    requireThat(row.bytes !== null, "UNAVAILABLE");
    const parts = this.d.all<{ part: number; content: Uint8Array }>(
      `SELECT * FROM ${this.schema}.payload WHERE ref=? ORDER BY part`,
      row.ref,
    );
    requireThat(
      parts.every((p, i) => p.part === i && p.content.length === Math.min(chunkSize, row.bytes! - i * chunkSize)),
      "UNAVAILABLE",
    );
    const data = Buffer.concat(parts.map((p) => p.content));
    requireThat(data.length === row.bytes && sha(data) === row.digest, "UNAVAILABLE");
    return data;
  }
  expire() {
    const expired = this.d.all<{ ref: string }>(
      `SELECT ref FROM ${this.schema}.events WHERE expires<=?`,
      this.d.clock(),
    );
    if (expired.length) this.erase(expired.map((e) => e.ref));
    this.d.run(`DELETE FROM ${this.schema}.pages WHERE until<=?`, this.d.clock());
  }
  erase(targets: string[]) {
    const { schema: t, d } = this;
    const touched = new Set(targets);
    for (const r of touched) {
      for (const { source: dependent } of d.all<{ source: string }>(
        `SELECT source FROM ${t}.links
        WHERE target=? AND relation NOT IN ('contradicts','supersedes')`,
        r,
      ))
        touched.add(dependent);
    }
    let withdrawn = 0;
    for (const r of touched) {
      const row = d.one<RecordRow>(`SELECT * FROM ${t}.events WHERE ref=?`, r);
      if (!row && d.one(`SELECT 1 FROM ${t}.receipts WHERE ref=? AND fingerprint IS NULL`, r)) continue;
      requireThat(row, "UNAVAILABLE");
      withdrawn++;
      const receipt = d.one<{ native: string }>(`SELECT native FROM ${t}.receipts WHERE ref=?`, r)!;
      d.run("INSERT INTO tombstones VALUES(?,?) ON CONFLICT DO NOTHING", this.row.vid, receipt.native);
      d.run(`UPDATE ${t}.receipts SET fingerprint=NULL WHERE ref=?`, r);
      d.run(`UPDATE ${t}.streams SET partial=1 WHERE session=?`, row.session);
      d.run(`DELETE FROM ${t}.docs WHERE rowid=?`, row.seq);
      d.run(`DELETE FROM ${t}.events WHERE ref=?`, r);
    }
    if (withdrawn) this.touch(true);
    return { withdrawn };
  }
}

export const graphemes = new Intl.Segmenter("und", { granularity: "grapheme" });
export const excerptBudget = 256;

/** A prefix of an admitted text or of a suffix starting at a grapheme boundary. */
export function excerpt(text: string) {
  if (Buffer.byteLength(text) <= excerptBudget) return text;
  let bytes = 0;
  for (const { segment, index } of graphemes.segment(text)) {
    bytes += Buffer.byteLength(segment);
    if (bytes > excerptBudget) return text.slice(0, index);
  }
  return text;
}
