import type { Authority, Owner, Session } from "./authority.js";
import { type Data, canonical, hash, id, integer, list, object, oneOf, random, requireThat, text } from "./kernel.js";

const byId = (a: Authority, problem: string) => a.db.one("SELECT * FROM assignments WHERE problem=? AND active=1", id(problem));
const active = (a: Authority, problem: string) => {
  const row = byId(a, problem);
  requireThat(row?.owner && row.lease > a.now(), "NO_ROUTE");
  return row;
};
const log = (a: Authority, exchange: Data, request: string, author: string, target: string, role: string, body: string) => {
  const message = random();
  a.db.run("INSERT INTO posts(id,exchange_id,problem,request,author,target,role,content,at) VALUES(?,?,?,?,?,?,?,?,?)",
    message, exchange.id, exchange.problem, request, author, target, role, text(body, 2048), a.now());
  return message;
};

function ask(a: Authority, exchange: Data, author: string, target: string, modules: string[], body: string) {
  const request = random();
  const { interval_ms, window_ms } = a.control();
  const message = log(a, exchange, request, author, target, author === "workspace" ? "notice" : "question", body);
  const now = a.now();
  a.db.run(`INSERT INTO requests(id,exchange_id,problem,generation,author,target,modules,body,arrival,interval_ms,window_ms,next_ping,message)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`, request, exchange.id, exchange.problem, exchange.generation,
  author, target, canonical(modules), body, now, interval_ms, window_ms, now + interval_ms, message);
  a.db.run("INSERT INTO pings(id,request,target,slot,at,status) VALUES(?,?,?,0,?,'queued')", random(), request, target, now);
  return { request, message };
}

// Owner operations run only on the keeper side. A binding is not itself a
// work assignment. Keep references against the work during handoffs.
export function assign(a: Owner, input: Data) {
  a.require("contacts");
  const p = object(input, "problem owner modules lease prior");
  const owner = id(p.owner);
  requireThat(owner !== "workspace");
  const modules = list(p.modules, id);
  return a.db.transaction(() => {
    const current = byId(a, p.problem);
    requireThat((current?.generation ?? 0) === integer(p.prior), "FENCED");
    const generation = p.prior + 1;
    a.db.run(`INSERT INTO assignments(problem,owner,generation,modules,lease) VALUES(?,?,?,?,?)
      ON CONFLICT(problem) DO UPDATE SET owner=excluded.owner,generation=excluded.generation,
        modules=excluded.modules,lease=excluded.lease,active=1`,
    p.problem, owner, generation, canonical(modules), integer(p.lease, a.now() + 1));
    if (current || a.db.one("SELECT 1 FROM exchanges WHERE problem=? AND resolution IS NULL", p.problem)) {
      for (const row of a.db.all("SELECT * FROM exchanges WHERE problem=? AND resolution IS NULL", p.problem)) {
        const pending = a.db.all("SELECT * FROM requests WHERE exchange_id=? AND retired=0 AND ack IS NULL", row.id);
        a.db.run("UPDATE requests SET retired=1 WHERE exchange_id=? AND retired=0", row.id);
        a.db.run("UPDATE exchanges SET generation=? WHERE id=?", generation, row.id);
        row.generation = generation;
        if (row.producer === owner) continue;
        for (const r of pending) {
          const outbound = r.target === row.producer;
          ask(a, row, "workspace", outbound ? row.producer : owner,
            outbound ? JSON.parse(r.modules) : modules, "Reassigned review. " + r.body.slice(0, 450));
        }
        if (!pending.length) ask(a, row, "workspace", owner, modules, "Review the unresolved change " + row.change_id + ".");
      }
    }
    a.bump();
    return { problem: p.problem, generation };
  });
}

export function linkWork(a: Authority, input: Data) {
  a.require("contacts");
  const p = object(input, "problem source property edition basis run");
  requireThat(byId(a, p.problem), "NO_ROUTE");
  a.db.run("INSERT OR IGNORE INTO dependencies VALUES(?,?,?,?,?,?)",
    p.problem, id(p.source), p.property ? text(p.property, 160) : "", p.edition ? id(p.edition) : "",
    oneOf(p.basis, "opened cited contract assumption retained confirmed"), p.run ? id(p.run) : "");
}

export function stakeholders(a: Authority, source: string, properties: string[], extra: string[] = []) {
  const matches = new Map<string, Data[]>();
  const queue: string[] = [source];
  const visited = new Set<string>();
  function add(problem: string, reason: Data) {
    if (!matches.has(problem)) { matches.set(problem, []); queue.push(problem); }
    matches.get(problem)!.push(reason);
  }
  for (const problem of extra) add(id(problem), { basis: "producer" });
  while (queue.length) {
    const item = queue.shift()!;
    if (visited.has(item)) continue;
    visited.add(item);
    for (const dep of a.db.all("SELECT * FROM dependencies WHERE source=? ORDER BY problem,property,basis", item)) {
      if (item === source && dep.basis !== "opened" && dep.property && properties.length && !properties.includes(dep.property)) continue;
      add(dep.problem, dep);
    }
  }
  return [...matches].map(([problem, reasons]) => {
    const assignment = byId(a, problem);
    const owner = assignment && assignment.lease > a.now() ? assignment.owner : null;
    return { problem, owner, generation: assignment?.generation ?? 0, reasons,
      dependency: reasons.some(r => ["contract", "confirmed", "retained"].includes(r.basis)) ? "confirmed" : "possible",
      route: owner ? "affected_channel" : "needs_assignment" };
  });
}

function exchangeFor(a: Authority, change: string, target: Data, producer: string) {
  const row = { id: random(), change_id: change, problem: target.problem, generation: target.generation, producer };
  a.db.run("INSERT INTO exchanges(id,change_id,problem,producer,generation,reasons,created) VALUES(?,?,?,?,?,?,?)",
    row.id, change, row.problem, producer, target.generation, canonical(target.reasons), a.now());
  return row;
}

// Both the publisher and a grant-bound source poller enter here. Source serials
// are independent of the Hub impact cursor. Call inside the source transaction.
export function notice(a: Authority, producer: string, input: Data, opening?: string) {
  a.require("contacts");
  const p = object(input, "change source serial edition properties summary extra");
  const source = id(p.source);
  const change = id(p.change);
  const serial = integer(p.serial, 1);
  const properties = list(p.properties ?? [], s => text(s, 160));
  const extra = list(p.extra ?? [], id);
  const summary = text(p.summary, 1000);
  const row = [source, serial, id(producer), p.edition ? id(p.edition) : null, canonical(properties), summary, canonical(extra)];
  const prior = a.db.one("SELECT source,serial,producer,proposed,properties,summary,extra FROM sources WHERE id=?", change);
  if (prior) {
    requireThat(canonical(Object.values(prior)) === canonical(row), "KEY_REUSED");
    return { change, duplicate: true, exchanges: a.db.all("SELECT id,problem FROM exchanges WHERE change_id=?", change) };
  }
  const cursor = a.db.one("SELECT serial FROM polls WHERE source=?", source)?.serial ?? 0;
  requireThat(serial === cursor + 1, "RESYNC");
  a.db.run("INSERT INTO sources(id,source,serial,producer,proposed,properties,summary,extra,at) VALUES(?,?,?,?,?,?,?,?,?)",
    change, ...row, a.now());
  const targets = stakeholders(a, source, properties, extra).map(match => {
    const exchange = exchangeFor(a, change, match, producer);
    if (!match.owner || match.owner === producer) return { ...match, exchange: exchange.id, local: match.owner === producer };
    const modules = JSON.parse(active(a, match.problem).modules);
    const body = opening ?? `Workspace notice for ${source} (${match.dependency} dependency). ${summary} Please review in this channel.`;
    if (opening) a.db.run("UPDATE exchanges SET initiated=? WHERE id=?", a.now(), exchange.id);
    return { ...match, exchange: exchange.id, ...ask(a, exchange, opening ? producer : "workspace", match.owner, modules, body) };
  });
  a.db.run(`INSERT INTO polls VALUES(?,?,?) ON CONFLICT(source) DO UPDATE SET serial=excluded.serial,digest=excluded.digest`,
    source, serial, hash(canonical(row)));
  return { change, targets, coverage: "authorized dependencies only" };
}

export function reconcileSource(a: Owner, source: string, producer: string, history: Data[], head: number) {
  return a.db.transaction(() => {
    const results = list(history, r => {
      requireThat(r.source === source);
      return notice(a, producer, r);
    }, 128);
    const checked = a.db.one("SELECT serial FROM polls WHERE source=?", source)?.serial ?? 0;
    requireThat(checked === integer(head), "RESYNC");
    return { checked, results };
  });
}

function accessible(s: Session, exchangeId: string) {
  const e = s.db.one("SELECT * FROM exchanges WHERE id=?", id(exchangeId));
  requireThat(e, "UNAVAILABLE");
  const owner = active(s.authority, e.problem);
  requireThat(owner.generation === e.generation && [owner.owner, e.producer].includes(s.actor), "UNAVAILABLE");
  return { e, owner };
}

export const contactOperations = ["inbox", "channel", "ask", "reply", "ack", "followUp", "review", "links", "references"];
export function contact(s: Session, op: string, p: Data, requestId: string) {
  s.authority.require("contacts");
  s.check("contacts");
  const a = s.authority;
  if (op === "inbox" || op === "channel") {
    object(p, op === "inbox" ? "" : "exchange");
    if (op === "inbox") {
      return s.db.all(`SELECT r.id,r.exchange_id,r.problem,r.modules,r.author,r.body,r.message,r.position,r.arrival,r.ack,
        CASE WHEN r.ack IS NOT NULL THEN 'acknowledged' WHEN r.arrival+r.window_ms<=? THEN 'timed_out' ELSE 'pending' END AS status
        FROM requests r JOIN assignments t ON t.problem=r.problem AND t.generation=r.generation
        WHERE r.target=? AND r.retired=0 AND t.active=1 AND t.lease>? ORDER BY r.position DESC LIMIT 100`, s.now, s.actor, s.now);
    }
    const { e } = accessible(s, p.exchange);
    return { ...e, posts: s.db.all("SELECT * FROM posts WHERE exchange_id=? ORDER BY seq", e.id),
      requests: s.db.all("SELECT * FROM requests WHERE exchange_id=? ORDER BY position", e.id),
      pings: s.db.all("SELECT p.* FROM pings p JOIN requests r ON r.id=p.request WHERE r.exchange_id=? ORDER BY p.at", e.id) };
  }
  if (op === "references") {
    object(p, "problem");
    const owner = active(a, p.problem);
    requireThat(owner.owner === s.actor, "UNAVAILABLE");
    const work = s.db.all("SELECT * FROM dependencies WHERE problem=?", p.problem);
    const changes = s.db.all(`SELECT e.id,e.resolution,e.change_id,e.producer,e.initiated,h.serial,h.source,h.proposed,h.summary
      FROM exchanges e JOIN sources h ON e.change_id=h.id WHERE e.problem=? ORDER BY h.seq`, p.problem);
    return { work, changes, outstanding: changes.filter(r => !r.resolution), coverage: "registered sources only" };
  }
  return s.change(op, requestId, p, "contacts", () => {
    if (op === "links") {
      const owner = active(a, p.problem);
      requireThat(owner.owner === s.actor && ["opened", "cited", "assumption"].includes(p.basis), "UNAUTHENTICATED");
      linkWork(a, p);
      return { recorded: true };
    }
    if (op === "ask") {
      object(p, "problem modules body generation");
      const owner = active(a, p.problem);
      requireThat(owner.generation === integer(p.generation) && owner.owner !== s.actor, "FENCED");
      const modules = list(p.modules, id);
      requireThat(modules.length && modules.every(m => JSON.parse(owner.modules).includes(m)));
      const e = exchangeFor(a, random(), { ...owner, reasons: [{ basis: "direct" }] }, s.actor);
      s.db.run("UPDATE exchanges SET initiated=? WHERE id=?", s.now, e.id);
      return { exchange: e.id, ...ask(a, e, s.actor, owner.owner, modules, p.body) };
    }
    const { e, owner } = accessible(s, p.exchange);
    if (op === "review") {
      object(p, "exchange generation verdict evidence");
      requireThat(owner.owner === s.actor && p.generation === owner.generation, "FENCED");
      const verdict = oneOf(p.verdict, "accepted not_applicable needs_ruling");
      requireThat(!e.resolution, "FENCED");
      s.db.run(`INSERT INTO dispositions VALUES(?,?,?,?,?) ON CONFLICT(change_id,problem,generation)
        DO UPDATE SET verdict=excluded.verdict,evidence=excluded.evidence WHERE dispositions.verdict='needs_ruling'`,
      e.change_id, e.problem, e.generation, verdict, text(p.evidence));
      if (verdict !== "needs_ruling") s.db.run("UPDATE exchanges SET resolution=? WHERE id=?", verdict, e.id);
      return { verdict, verified: false };
    }
    if (op === "followUp") {
      object(p, "exchange body newQuestion");
      requireThat(e.producer === s.actor && owner.owner !== s.actor, "UNAUTHENTICATED");
      const prior = s.db.one("SELECT id FROM requests WHERE exchange_id=? AND target=? AND retired=0 ORDER BY position DESC", e.id, owner.owner);
      s.db.run("UPDATE exchanges SET initiated=coalesce(initiated,?) WHERE id=?", s.now, e.id);
      return p.newQuestion === true || !prior
        ? ask(a, e, s.actor, owner.owner, JSON.parse(owner.modules), p.body)
        : { request: prior.id, message: log(a, e, prior.id, s.actor, owner.owner, "follow_up", p.body) };
    }
    oneOf(op, "reply ack");
    object(p, "exchange request body question modules");
    const r = s.db.one("SELECT * FROM requests WHERE id=? AND exchange_id=? AND retired=0", id(p.request), e.id);
    requireThat(r && r.target === s.actor && r.generation === owner.generation, "UNAVAILABLE");
    const to = s.actor === e.producer ? owner.owner : e.producer;
    const message = log(a, e, r.id, s.actor, to, op, op === "ack" ? "Seen." : p.body);
    s.db.run("UPDATE requests SET ack=coalesce(ack,?) WHERE id=?", message, r.id);
    s.db.run("UPDATE pings SET status='cancelled' WHERE request=? AND status IN ('queued','failed')", r.id);
    const next = p.question ? ask(a, e, s.actor, to, list(p.modules ?? [], id), p.question) : null;
    return { message, next };
  });
}

export type PingSink = (ping: Data) => "dispatched" | "received" | "failed";
// Call on start, wake and reconnect. A single late tick generates at most one
// reminder per request. Retrying a failed dispatch reuses its immutable ID.
export function tick(a: Authority, send?: PingSink) {
  a.require("contacts");
  return a.db.transaction(() => {
    const now = a.now();
    const due = a.db.all(`SELECT * FROM requests WHERE ack IS NULL AND retired=0 AND next_ping<=?
      AND arrival+window_ms>? ORDER BY position`, now, now);
    for (const row of due) {
      const slot = Math.floor((now - row.arrival) / row.interval_ms);
      a.db.run("UPDATE pings SET status='superseded' WHERE request=? AND status IN ('queued','failed')", row.id);
      a.db.run("INSERT INTO pings(id,request,target,slot,at,status) VALUES(?,?,?,?,?,'queued')", random(), row.id, row.target, slot, now);
      a.db.run("UPDATE requests SET next_ping=? WHERE id=?", row.arrival + (slot + 1) * row.interval_ms, row.id);
    }
    const dispatches: Data[] = [];
    if (send) {
      const queued = a.db.all(`SELECT p.*,r.problem,r.generation,r.exchange_id,r.body,r.author FROM pings p
        JOIN requests r ON r.id=p.request JOIN assignments t ON t.problem=r.problem AND t.generation=r.generation
        WHERE r.ack IS NULL AND r.retired=0 AND t.active=1 AND t.lease>? AND r.arrival+r.window_ms>?
          AND p.status IN ('queued','failed') AND coalesce(p.retry_at,0)<=? ORDER BY p.at LIMIT 128`, now, now, now);
      for (const ping of queued) {
        const live = a.db.one(`SELECT 1 FROM grants WHERE actor=? AND role='agent' AND revoked=0 AND expires>?
          AND instr(','||rights||',', ',contacts,')>0`, ping.target, a.now());
        let status = "failed";
        if (live) {
          try { status = oneOf(send(ping), "dispatched received failed"); }
          catch { status = "failed"; }
        }
        a.db.run("UPDATE pings SET status=?,attempts=attempts+1,retry_at=?,delivered=? WHERE id=?",
          status, now + 1000, status === "received" ? now : null, ping.id);
        dispatches.push({ id: ping.id, status });
      }
    }
    return dispatches;
  });
}
