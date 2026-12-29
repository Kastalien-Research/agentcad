import type { Owner, Session } from "./authority.js";
import { type Data, canonical, hash, id, integer, list, object, oneOf, random, requireThat } from "./kernel.js";
import { type Edge, type Mapper, citations, fieldsFor, payload, reconcileBeliefs, scope } from "./evidence.js";
import { type Vault, usingVault } from "./vault.js";

const roles: Record<string, string> = {
  agent: "report claim challenge ground",
  host: "opened resumed closed reset input answer stop proposal permission denied timeout returned error observed_read gap",
  executor: "dispatched denied test_result effect measurement error timeout gap",
  importer: "hub_post hub_change gap",
  verifier: "association",
};
function sourceOf(v: Vault, s: Session) {
  const p = s.principal;
  const sid = v.seal("session", [p.actor, p.host, p.native, p.child, p.tree_id, p.run]);
  const stream = v.seal("stream", [sid, p.role]);
  return { sid, stream };
}

function open(v: Vault, s: Session, sid: string, stream: string) {
  const p = s.principal;
  const table = v.slot;
  const capabilities = p.role === "host"
    ? "Witnessed host callbacks only. A request does not imply execution."
    : p.role === "executor" ? "Executor observations only." : "Attributed reports only.";
  v.db.run(`INSERT OR IGNORE INTO ${table}.sessions(sid,actor,host,task,run,tree,child,capabilities)
    VALUES(?,?,?,?,?,?,?,?)`, sid, p.actor, p.host, p.task, p.run, v.seal("tree", [p.tree_id, p.snapshot]), p.child ? 1 : 0, capabilities);
  v.db.run(`INSERT OR IGNORE INTO ${table}.streams VALUES(?,?,?,1,1,?,0)`, stream, sid, p.role, p.expires);
  const row = v.db.one(`SELECT * FROM ${table}.streams WHERE stream=?`, stream)!;
  requireThat(!row.retired && row.expires > s.now, "FENCED");
  return row;
}

export function available(s: Session, v: Vault, operation: string) {
  s.check(operation);
  if (!v.meta.owner) s.authority.require("team");
  else requireThat(v.meta.owner === s.actor, "UNAVAILABLE");
  if (s.principal.destination === "model") requireThat(v.config.model, "UNAUTHENTICATED");
}

function record(v: Vault, event: Data, body: Buffer | null, edges: Edge[]) {
  const table = v.slot;
  const columns = ["eid", "sid", "stream", "native", "pos", "span", "turn", "step", "action", "call", "observed",
    "admitted", "expires", "epoch", "kind", "provenance", "scope", "task", "run", "origin", "fields", "media", "fidelity", "bytes", "digest"];
  const next = v.db.run(`INSERT INTO ${table}.events(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`,
    ...columns.map(col => event[col] ?? null));
  event.seq = Number(next.lastInsertRowid);
  if (body) {
    for (let start = 0; start < body.length; start += 65536) {
      v.db.run(`INSERT INTO ${table}.parts VALUES(?,?,?)`, event.eid, start / 65536, body.subarray(start, start + 65536));
    }
    v.readBody(event);
    v.index(event, body);
  }
  for (const edge of edges) {
    v.db.run(`INSERT OR IGNORE INTO ${table}.edges VALUES(?,?,?)`, event.eid, edge.relation, edge.target);
  }
  if (event.kind === "reset") v.db.run(`UPDATE ${table}.sessions SET epoch=epoch+1 WHERE sid=?`, event.sid);
  if (event.kind === "opened" || event.kind === "closed") {
    const field = event.kind;
    v.db.run(`UPDATE ${table}.sessions SET ${field}=? WHERE sid=?`, event.admitted, event.sid);
  }
  v.db.run(`UPDATE ${table}.streams SET next_pos=? WHERE stream=?`, event.pos + event.span, event.stream);
  reconcileBeliefs(v, event, edges);
  v.advance();
}

// One-device pilot uses a single rollback-journal commit, including the new
// destination ID. No device outbox or cross-machine atomicity is implied.
function publish(v: Vault, team: Vault, event: Data, body: Buffer | null) {
  const prior = v.db.one("SELECT tid FROM publications WHERE source=? AND target=? AND sid=?", v.meta.id, team.meta.id, event.eid);
  if (prior) return team.event(team.ref(prior.tid));
  requireThat(team.config.kinds.includes(event.kind), "UNAVAILABLE");
  const from = v.db.one("SELECT * FROM v.sessions WHERE sid=?", event.sid)!;
  const sid = team.seal("session-copy", event.sid);
  const stream = team.seal("stream-copy", event.stream);
  const native = team.seal("copy", event.native);
  requireThat(!team.denied(native), "UNAVAILABLE");
  v.db.run(`INSERT OR IGNORE INTO team.sessions(sid,actor,host,task,run,tree,child,capabilities) VALUES(?,?,?,?,?,?,?,?)`,
    sid, from.actor, from.host, from.task, from.run, team.seal("tree-copy", from.tree), from.child, from.capabilities);
  v.db.run("INSERT OR IGNORE INTO team.streams VALUES(?,?,?,1,1,?,0)", stream, sid, event.provenance, Number.MAX_SAFE_INTEGER);
  const pos = v.db.one("SELECT next_pos FROM team.streams WHERE stream=?", stream)!.next_pos;
  const approved = team.config.bodies.includes(event.kind)
    && (event.media !== "application/octet-stream" || team.config.binary.includes(event.kind));
  const copy: Data = { ...event, eid: random(), sid, stream, native, pos, epoch: v.db.one("SELECT epoch FROM team.sessions WHERE sid=?", sid)!.epoch,
    origin: event.origin ? team.seal("origin-copy", event.origin) : null,
    action: event.action ? team.seal("action-copy", event.action) : null,
    call: event.call ? team.seal("call-copy", event.call) : null,
    expires: Math.min(event.expires, v.a.now() + team.config.ttlMs),
    ...(!approved && body ? { fidelity: "metadata", digest: null, bytes: null, media: null } : {}) };
  if (copy.kind === "proposal") {
    const fields = JSON.parse(event.fields);
    for (const target of fields.targets) {
      target.hash = team.seal("path-copy", target.hash);
      const mapping = team.seal("mapping-copy", target.mapping).slice(0, 20);
      target.modules = target.modules.map((m: string) => m.split("@")[0] + "@" + mapping);
      target.mapping = mapping;
    }
    for (const item of fields.grounding.sources) if (item.target) item.target = team.seal("path-copy", item.target);
    copy.fields = canonical(fields);
  }
  requireThat(!full(team, copy.bytes ?? 0), "LIMIT");
  record(team, copy, approved ? body : null, []);
  v.db.run("INSERT INTO publications VALUES(?,?,?,?)", v.meta.id, team.meta.id, event.eid, copy.eid);
  return copy;
}

function full(v: Vault, n: number) {
  return v.db.one(`SELECT coalesce(sum(bytes),0) AS used FROM ${v.slot}.events`)!.used + n > v.config.quota;
}
const releaseClasses = "opened resumed closed reset proposal denied returned timeout dispatched error test_result measurement effect gap";

export function release(a: Owner, alias: string, target: string, ref: string) {
  a.require("publish");
  a.require("team");
  return usingVault(a, alias, (v, team) => {
    requireThat(team && team.meta.alias === target && v.meta.owner, "UNAVAILABLE");
    const event = v.event(ref);
    oneOf(event.kind, releaseClasses);
    requireThat(!v.db.one("SELECT 1 FROM v.edges WHERE source=?", event.eid), "UNAVAILABLE");
    const copy = publish(v, team, event, event.digest ? v.readBody(event) : null);
    return { ref: team.ref(copy.eid) };
  }, target);
}

export function sourceMark(v: Vault, s: Session, native: string) {
  return v.seal("source", [sourceOf(v, s).stream, id(native)]);
}

export function append(v: Vault, team: Vault | undefined, s: Session, input: Data, mapper?: Mapper) {
  const p = object(input, "nonce native pos last fence kind turn step action call observed text base64 fidelity fields links ttlMs");
  const kind = oneOf(p.kind, roles[s.principal.role]);
  requireThat(v.config.kinds.includes(kind), "UNSUPPORTED");
  const { sid, stream } = sourceOf(v, s);
  const row = open(v, s, sid, stream);
  requireThat(row.fence === (p.fence ?? 1), "FENCED");
  const nonce = v.seal("nonce", [stream, id(p.nonce)]);
  const native = sourceMark(v, s, id(p.native ?? p.nonce));
  const digest = v.seal("request", p);
  const { nonce: retry, pos: position, fence, ...logical } = p;
  const fingerprint = v.seal("event", logical);
  const pos = integer(p.pos ?? row.next_pos, 1);
  const prior = v.db.one("SELECT * FROM v.receipt WHERE stream=? AND nonce=?", stream, nonce);
  if (prior) {
    requireThat(prior.digest && !v.denied(native) && !v.denied(prior.native), "UNAVAILABLE");
    requireThat(prior.digest === digest, "KEY_REUSED");
    const previous = v.event(v.ref(prior.eid));
    if (previous.digest) v.a.require("bodies");
    return { ref: v.ref(prior.eid), fidelity: previous.fidelity };
  }
  requireThat(pos === row.next_pos, pos < row.next_pos ? "KEY_REUSED" : "RESYNC");
  const last = kind === "gap" ? integer(p.last ?? pos, pos, pos + 999) : pos;
  requireThat(kind === "gap" || p.last === undefined);
  if (v.denied(native) || v.denied(v.seal("pos", [stream, pos]))) {
    v.db.run("INSERT INTO v.receipt VALUES(?,?,?,?,?,NULL,NULL,NULL,'withheld')", stream, pos, last, nonce, native);
    v.db.run("UPDATE v.streams SET next_pos=? WHERE stream=?", last + 1, stream);
    v.advance();
    return { withheld: true };
  }
  const alias = v.db.one("SELECT * FROM v.receipt WHERE native=? AND status='accepted'", native);
  if (alias) {
    const initial = v.db.one("SELECT * FROM v.events WHERE eid=?", alias.eid)!;
    requireThat(alias.logical === fingerprint, "KEY_REUSED");
    if (initial.digest) v.a.require("bodies");
    v.db.run("INSERT INTO v.receipt VALUES(?,?,?,?,?,?,?,?,'alias')", stream, pos, last, nonce, native, digest, fingerprint, alias.eid);
    v.db.run("UPDATE v.streams SET next_pos=? WHERE stream=?", last + 1, stream);
    v.advance();
    return { ref: v.ref(alias.eid), fidelity: initial.fidelity };
  }
  const action = p.action ? v.seal("action", [sid, id(p.action)]) : null;
  const call = p.call ? v.seal("call", [sid, id(p.call)]) : null;
  const { fields, edges } = fieldsFor(v, s, sid, action, p, mapper);
  edges.push(...citations(v, p.links));
  const repr = payload(v, kind, p);
  const { body, ...representation } = repr;
  const over = body && full(v, body.length);
  const at = s.now;
  const expires = at + Math.min(v.config.ttlMs, integer(p.ttlMs ?? v.config.ttlMs, 1));
  const event = {
    eid: random(), sid, stream, native, pos, span: last - pos + 1, action, call,
    turn: p.turn ? id(p.turn) : null, step: p.step ? id(p.step) : null, observed: p.observed ? integer(p.observed) : null,
    admitted: at, expires, kind, provenance: s.principal.role, scope: scope(s), task: s.principal.task, run: s.principal.run,
    epoch: v.db.one("SELECT epoch FROM v.sessions WHERE sid=?", sid)!.epoch,
    origin: kind === "measurement" ? v.seal("origin", [fields.family]) : null,
    fields: canonical(fields), ...representation,
    ...(over ? { media: null, fidelity: "quota", digest: null, bytes: null } : {}),
  };
  record(v, event, over ? null : body, edges);
  v.db.run("INSERT INTO v.receipt VALUES(?,?,?,?,?,?,?,?,'accepted')", stream, pos, last, nonce, native, digest, fingerprint, event.eid);
  if (team && v.a.enabled("publish") && v.a.enabled("team")) {
    const grant = v.db.one("SELECT * FROM approvals WHERE source=? AND target=? AND expires>?", v.meta.id, team.meta.id, s.now);
    if (grant && JSON.parse(grant.kinds).includes(kind)) {
      requireThat(!edges.length, "UNAVAILABLE");
      publish(v, team, event, over ? null : body);
    }
  }
  return { ref: v.ref(event.eid), fidelity: event.fidelity };
}

export function capture(s: Session, inputs: Data[], mapper?: Mapper) {
  const a = s.authority;
  a.require("capture");
  const right = ({ agent: "report", host: "capture", executor: "executor", verifier: "verify" } as Data)[s.principal.role];
  requireThat(right, "UNAUTHENTICATED");
  s.check(right);
  return usingVault(a, s.principal.audience, (v, team) => {
    available(s, v, right);
    const receipts = list(inputs, item => append(v, team, s, item, mapper), 128);
    available(s, v, right);
    return receipts;
  }, true);
}

export function withdraw(a: Owner, alias: string, ref: string) {
  return usingVault(a, alias, (v, team) => {
    const eid = v.resolve(ref);
    if (!v.denied(eid)) v.withdraw([v.event(ref).eid], team);
    return { withdrawn: true };
  });
}

export function fenceSource(a: Owner, s: Session, native: string) {
  requireThat(s.authority === a, "UNAUTHENTICATED");
  return usingVault(a, s.principal.audience, (v, team) => {
    const mark = sourceMark(v, s, native);
    const row = v.db.one("SELECT eid FROM v.events WHERE native=?", mark);
    v.fence(mark);
    if (row) v.withdraw([row.eid], team);
    else v.advance(true);
  });
}
