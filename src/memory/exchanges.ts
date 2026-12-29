import { z } from "zod";
import { type Context, canonical, check, count, key, tag, uid } from "./trust.js";

export const mailbox = [
  "CREATE TABLE r.tasks(task TEXT PRIMARY KEY,owner TEXT,modules TEXT,generation INTEGER,lease INTEGER)",
  "CREATE TABLE r.refs(id TEXT PRIMARY KEY,task TEXT,family TEXT,edition TEXT,property TEXT,basis TEXT,run TEXT)",
  "CREATE TABLE r.changes(seq INTEGER PRIMARY KEY,id TEXT UNIQUE,family TEXT,edition TEXT,producer TEXT,delta TEXT,changed INTEGER,source TEXT,hub TEXT)",
  "CREATE TABLE r.exchanges(id TEXT PRIMARY KEY,change TEXT,task TEXT,generation INTEGER,recipient TEXT,reasons TEXT,review TEXT,opened INTEGER, UNIQUE(change,task))",
  "CREATE TABLE r.requests(position INTEGER PRIMARY KEY,id TEXT UNIQUE,exchange TEXT,author TEXT,recipient TEXT,task TEXT,generation INTEGER,modules TEXT,body TEXT,created INTEGER,acked TEXT,retired INTEGER,period INTEGER,until INTEGER)",
  "CREATE TABLE r.posts(position INTEGER PRIMARY KEY,id TEXT UNIQUE,exchange TEXT,author TEXT,recipient TEXT,task TEXT,body TEXT,kind TEXT,request TEXT,created INTEGER,hub TEXT)",
  "CREATE TABLE r.pings(request TEXT,slot INTEGER,recipient TEXT,created INTEGER,delivered INTEGER,PRIMARY KEY(request,slot))",
  "CREATE TABLE r.positions(task TEXT,family TEXT,checked INTEGER,reviewed INTEGER,PRIMARY KEY(task,family))",
  "CREATE TABLE r.hub_links(exchange TEXT,impact TEXT,reason TEXT,generation INTEGER,PRIMARY KEY(exchange,impact))",
  "CREATE TABLE r.follows(proposal TEXT PRIMARY KEY,publication TEXT UNIQUE)",
].join(";");

export const note = z.string().trim().min(1).max(1200);
const taskSchema = z
  .object({
    task: key,
    owner: key.nullable(),
    modules: key.array().max(32),
    expected: count,
    lease: count.nullable().default(null),
  })
  .strict();
const reference = z
  .object({
    task: key,
    family: key,
    edition: key.optional(),
    property: note,
    basis: z.enum(["opened", "declared", "assumption", "retained", "intent"]),
  })
  .strict();
export type Task = {
  task: string;
  owner: string | null;
  generation: number;
  modules: string;
  lease: number | null;
};
export type Change = {
  seq: number;
  id: string;
  family: string;
  edition: string;
  producer: string;
  delta: string;
  changed: number;
};
type Exchange = {
  id: string;
  change: string;
  task: string;
  generation: number;
  recipient: string | null;
  reasons: string;
  opened: number | null;
};
type Request = {
  id: string;
  exchange: string;
  author: string;
  recipient: string;
  task: string;
  generation: number;
  acked: string | null;
  body: string;
  period: number;
  created: number;
  until: number;
};
const plan = z
  .object({
    summary: note,
    properties: note.array().default([]),
    assumptions: key.array().default([]),
    extra: key.array().default([]),
    severity: z.enum(["blocking", "advisory"]).default("advisory"),
    check: note,
    scopes: z.array(note).default([]),
    opening: note.optional(),
  })
  .strict();
export type Delta = z.infer<typeof plan>;
export const delta = plan;
export function assignment(ctx: Context, task: string) {
  const row = ctx.db.one<Task>("SELECT * FROM r.tasks WHERE task=?", task);
  check(row, "UNAVAILABLE");
  return row;
}
function recipient(ctx: Context, t: Task) {
  return t.lease && t.lease <= ctx.now() ? null : t.owner;
}
export function owned(ctx: Context, task: string) {
  const t = assignment(ctx, task);
  check(recipient(ctx, t) === ctx.grant.actor, "FENCED");
  return t;
}
function exchangeFor(ctx: Context, id: string) {
  const e = ctx.db.one<Exchange & Change>(
    "SELECT e.*,c.family,c.edition,c.delta,c.producer,c.changed FROM r.exchanges e JOIN r.changes c ON e.change=c.id WHERE e.id=?",
    id
  );
  check(e && (ctx.grant.actor === e.producer || ctx.grant.actor === e.recipient), "UNAVAILABLE");
  const task = assignment(ctx, e.task);
  check(e.generation === task.generation && recipient(ctx, task) === e.recipient && e.recipient, "FENCED");
  return { e, task };
}

function post(
  ctx: Context,
  e: Exchange,
  author: string,
  to: string,
  body: string,
  kind: string,
  request: string | null
) {
  const id = uid();
  ctx.db.run(
    "INSERT INTO r.posts(id,exchange,author,recipient,task,body,kind,request,created) VALUES(?,?,?,?,?,?,?,?,?)",
    id,
    e.id,
    author,
    to,
    e.task,
    body,
    kind,
    request,
    ctx.now()
  );
  return id;
}
function ask(ctx: Context, e: Exchange, task: Task, author: string, to: string, body: string, workspace = false) {
  const id = uid();
  const now = ctx.now();
  // A return question goes to the producer. Bind its modules to the producer's responsibility if known.
  const sourceModules = ctx.db.one<{ modules: string }>(
    "SELECT modules FROM r.tasks WHERE task=? AND owner=?",
    ctx.db.one<{ family: string }>("SELECT family FROM r.changes WHERE id=?", e.change)?.family ?? "",
    to
  )?.modules;
  const modules = to === e.recipient ? task.modules : (sourceModules ?? "[]");
  const { intervalMs, windowMs } = ctx.policy;
  ctx.db.run(
    "INSERT INTO r.requests(id,exchange,author,recipient,task,generation,modules,body,created,retired,period,until) VALUES(?,?,?,?,?,?,?,?,?,0,?,?)",
    id,
    e.id,
    author,
    to,
    task.task,
    task.generation,
    modules,
    body,
    now,
    intervalMs,
    now + windowMs
  );
  post(ctx, e, workspace ? "@workspace" : author, to, body, workspace ? "notice" : "question", id);
  ctx.db.run("INSERT INTO r.pings VALUES(?,?,?,?,NULL)", id, 0, to, now);
  return id;
}
function notify(ctx: Context, change: Change, task: Task, e: Exchange, producerOpening: boolean) {
  const d: Delta = JSON.parse(change.delta);
  if (!e.recipient || e.recipient === change.producer) return;
  const opening = producerOpening ? d.opening : undefined;
  if (opening) ctx.db.run("UPDATE r.exchanges SET opened=? WHERE id=?", ctx.now(), e.id);
  const body =
    opening ??
    "Workspace notice. " +
      change.family +
      " " +
      change.edition +
      " • " +
      d.summary +
      " • " +
      e.reasons +
      " • " +
      d.check;
  return ask(ctx, e, task, change.producer, e.recipient, body, !opening);
}
export function linkImpact(
  ctx: Context,
  change: Change,
  task: Task,
  impact: string,
  generation: number,
  reason: string
) {
  const { db } = ctx;
  let e = db.one<Exchange>("SELECT * FROM r.exchanges WHERE change=? AND task=?", change.id, task.task);
  if (!e) {
    e = {
      id: uid(),
      change: change.id,
      task: task.task,
      generation: task.generation,
      recipient: recipient(ctx, task),
      reasons: "possible dependency • Hub intent",
      opened: null,
    };
    db.run(
      "INSERT INTO r.exchanges(id,change,task,generation,recipient,reasons) VALUES(?,?,?,?,?,?)",
      e.id,
      e.change,
      e.task,
      e.generation,
      e.recipient,
      e.reasons
    );
    notify(ctx, change, task, e, true);
  }
  db.run("INSERT INTO r.hub_links VALUES(?,?,?,?) ON CONFLICT DO NOTHING", e.id, impact, reason, generation);
}
export function assign(ctx: Context, params: unknown) {
  const t = taskSchema.parse(params);
  const current = ctx.db.one<Task>("SELECT * FROM r.tasks WHERE task=?", t.task);
  check(t.expected === (current?.generation ?? 0), "FENCED");
  const next = { ...t, generation: t.expected + 1, modules: canonical(t.modules) };
  ctx.db.run(
    "INSERT INTO r.tasks VALUES(?,?,?,?,?) ON CONFLICT(task) DO UPDATE SET owner=excluded.owner,modules=excluded.modules,generation=excluded.generation,lease=excluded.lease",
    t.task,
    t.owner,
    next.modules,
    next.generation,
    t.lease
  );
  ctx.db.run("UPDATE r.requests SET retired=1 WHERE task=? AND acked IS NULL", t.task);
  for (const e of ctx.db.all<Exchange>("SELECT * FROM r.exchanges WHERE task=? AND review IS NULL", t.task)) {
    e.generation = next.generation;
    e.recipient = recipient(ctx, next);
    ctx.db.run(
      "UPDATE r.exchanges SET recipient=?,generation=?,opened=NULL WHERE id=?",
      e.recipient,
      e.generation,
      e.id
    );
    notify(ctx, ctx.db.one<Change>("SELECT * FROM r.changes WHERE id=?", e.change)!, next, e, false);
  }
  return { task: t.task, generation: next.generation, owner: next.owner };
}

export function referenceUse(ctx: Context, params: unknown) {
  const r = reference.parse(params);
  owned(ctx, r.task);
  if (r.basis !== "opened" && r.basis !== "assumption") check(r.edition);
  if (r.edition)
    check(ctx.db.one("SELECT 1 FROM r.editions WHERE family=? AND id=?", r.family, r.edition), "UNAVAILABLE");
  const id = uid();
  ctx.db.run(
    "INSERT INTO r.refs VALUES(?,?,?,?,?,?,NULL)",
    id,
    r.task,
    r.family,
    r.edition ?? null,
    r.property,
    r.basis
  );
  return { id };
}
type Ref = { task: string; family: string; basis: string; edition: string; property: string };
export function stakeholders(ctx: Context, family: string, d: Delta) {
  const found = new Map<string, Set<string>>();
  const push = (task: string, why: string) => {
    if (!found.has(task)) found.set(task, new Set());
    found.get(task)!.add(why);
  };
  const queue = [family, ...d.assumptions];
  const checked = new Set<string>();
  while (queue.length) {
    const source = queue.shift()!;
    if (checked.has(source)) continue;
    checked.add(source);
    for (const ref of ctx.db.all<Ref>("SELECT * FROM r.refs WHERE family=?", source)) {
      if (
        source === family &&
        d.properties.length &&
        !["opened", "intent", "pinned", "assumption"].includes(ref.basis) &&
        !d.properties.includes(ref.property)
      )
        continue;
      push(ref.task, [ref.basis, source, ref.edition, ref.property].filter(Boolean).join(" "));
      queue.push(ref.task);
    }
    check(checked.size <= 1024, "LIMIT");
  }
  for (const task of d.extra) push(task, "producer-added");
  return [...found].map(([task, reasons]) => {
    const owner = assignment(ctx, task);
    const confirmed = [...reasons].some((why) => /^(retained|pinned|consumed|assumption) /.test(why));
    return {
      task,
      recipient: recipient(ctx, owner),
      generation: owner.generation,
      reasons: [...reasons].sort(),
      certainty: confirmed ? "confirmed" : "possible",
      check: d.check,
      severity: d.severity,
    };
  });
}
export function material(
  ctx: Context,
  family: string,
  edition: string,
  producer: string,
  d: Delta,
  source: string,
  id = uid() as string,
  proposal?: string
) {
  const prior = ctx.db.one<Change>("SELECT * FROM r.changes WHERE id=?", id);
  if (prior) {
    check(prior.family === family && prior.edition === edition && prior.delta === canonical(d), "KEY_REUSED");
    return {
      id,
      affected: ctx.db.all<Exchange>("SELECT * FROM r.exchanges WHERE change=?", id),
      coverage: "authorized routes only",
    };
  }
  const changed = ctx.now();
  const { lastInsertRowid } = ctx.db.run(
    "INSERT INTO r.changes(id,family,edition,producer,delta,changed,source) VALUES(?,?,?,?,?,?,?)",
    id,
    family,
    edition,
    producer,
    canonical(d),
    changed,
    source
  );
  const change = { id, family, edition, producer, delta: canonical(d), changed, seq: Number(lastInsertRowid) };
  if (proposal) {
    check(
      ctx.db.one(
        "SELECT 1 FROM r.changes WHERE id=? AND producer=? AND source='proposal' AND edition=? AND family=? AND delta=?",
        proposal,
        producer,
        edition,
        family,
        canonical(d)
      ),
      "FENCED"
    );
    check(!ctx.db.one("SELECT 1 FROM r.follows WHERE proposal=?", proposal), "FENCED");
    ctx.db.run("INSERT INTO r.follows VALUES(?,?)", proposal, id);
  }
  const affected = stakeholders(ctx, family, d).map((row) => {
    const planned =
      proposal &&
      ctx.db.one<Exchange>(
        "SELECT * FROM r.exchanges WHERE change=? AND task=? AND generation=?",
        proposal,
        row.task,
        row.generation
      );
    if (planned && planned.recipient === row.recipient && row.recipient) {
      ctx.db.run("UPDATE r.exchanges SET change=? WHERE id=?", id, planned.id);
      const request = ctx.db.one<{ id: string }>(
        "SELECT id FROM r.requests WHERE exchange=? AND retired=0 ORDER BY position",
        planned.id
      )?.id;
      return { ...row, exchange: planned.id, request, action: "advance notice" };
    }
    const e = {
      id: uid(),
      change: id,
      task: row.task,
      recipient: row.recipient,
      generation: row.generation,
      reasons: row.certainty + " dependency • " + row.reasons.join(", "),
      opened: null,
    };
    ctx.db.run(
      "INSERT INTO r.exchanges(id,change,task,generation,recipient,reasons) VALUES(?,?,?,?,?,?)",
      e.id,
      id,
      e.task,
      e.generation,
      e.recipient,
      e.reasons
    );
    const request = notify(
      ctx,
      change,
      assignment(ctx, e.task),
      e,
      source === "publication" || source === "proposal"
    );
    const action = !e.recipient ? "needs assignment" : e.recipient === producer ? "local check" : "reviewOpen";
    return { ...row, exchange: e.id, request, action };
  });
  return { id, affected, coverage: "authorized routes only" };
}

export function opening(ctx: Context, params: unknown) {
  const { exchange, message, followUp } = z
    .object({ exchange: key, message: note, followUp: z.boolean().default(false) })
    .strict()
    .parse(params);
  const { e, task } = exchangeFor(ctx, exchange);
  const author = ctx.grant.actor;
  const to = author === e.producer ? e.recipient! : e.producer;
  if (author === e.producer)
    ctx.db.run("UPDATE r.exchanges SET opened=coalesce(opened,?) WHERE id=?", ctx.now(), exchange);
  const pending = ctx.db.one<Request>(
    "SELECT * FROM r.requests WHERE exchange=? AND author=? AND recipient=? AND retired=0 AND acked IS NULL ORDER BY position DESC LIMIT 1",
    exchange,
    author,
    to
  );
  if (pending && followUp) {
    const postId = post(ctx, e, author, to, message, "follow-up", pending.id);
    return { request: pending.id, post: postId };
  }
  return { request: ask(ctx, e, task, author, to, message) };
}
export function reply(ctx: Context, params: unknown) {
  const p = z
    .object({
      request: key,
      message: note,
      disposition: z.enum(["seen", "not_applicable", "dispute", "proposal", "agree", "answered"]).default("seen"),
      question: note.optional(),
    })
    .strict()
    .parse(params);
  const row = ctx.db.one<Request>(
    "SELECT * FROM r.requests WHERE id=? AND recipient=? AND retired=0",
    p.request,
    ctx.grant.actor
  );
  check(row, "UNAVAILABLE");
  const { e, task } = exchangeFor(ctx, row.exchange);
  check(row.generation === task.generation, "FENCED");
  const postId = post(ctx, e, row.recipient, row.author, p.message, p.disposition, p.request);
  ctx.db.run("UPDATE r.requests SET acked=coalesce(acked,?) WHERE id=?", postId, p.request);
  if (p.disposition === "not_applicable" && row.recipient === e.recipient)
    ctx.db.run("UPDATE r.exchanges SET review=? WHERE id=?", postId, e.id);
  return {
    post: postId,
    request: p.request,
    question: p.question ? ask(ctx, e, task, row.recipient, row.author, p.question) : undefined,
  };
}
export function channel(ctx: Context, params: unknown) {
  const { exchange, after } = z
    .object({ exchange: key, after: count.default(0) })
    .strict()
    .parse(params);
  const { e } = exchangeFor(ctx, exchange);
  const posts = ctx.db.all(
    "SELECT * FROM r.posts WHERE exchange=? AND position>? ORDER BY position LIMIT 100",
    e.id,
    after
  );
  const requests = ctx.db.all(
    "SELECT id,author,recipient,created,acked,retired,until FROM r.requests WHERE exchange=?",
    e.id
  );
  return {
    exchange: e,
    producerDelayMs: e.opened === null ? null : e.opened - e.changed,
    requests,
    posts,
    impactLinks: ctx.db.all("SELECT * FROM r.hub_links WHERE exchange=?", e.id),
    actionVerified: false,
  };
}

// Dispatched pings are durable and independent from acknowledgments. Skip missed slots on reconnect.
export function poll(ctx: Context, params: unknown) {
  z.object({}).strict().parse(params);
  const actor = ctx.grant.actor;
  const now = ctx.now();
  const open = ctx.db.all<Request & { postedBy: string }>(
    "SELECT q.*,p.author AS postedBy FROM r.requests q JOIN r.tasks t ON q.task=t.task AND q.generation=t.generation " +
      "JOIN r.posts p ON p.request=q.id AND p.kind IN ('notice','question') " +
      "WHERE q.recipient=? AND q.acked IS NULL AND q.retired=0 AND (t.lease IS NULL OR t.lease>?) ORDER BY q.position",
    actor,
    now
  );
  const waiting = open.map((q) => {
    const slot = Math.floor((now - q.created) / q.period);
    if (slot > 0 && now < q.until)
      ctx.db.run("INSERT INTO r.pings VALUES(?,?,?,?,NULL) ON CONFLICT DO NOTHING", q.id, slot, actor, now);
    const ping = ctx.db.one(
      "SELECT slot,created FROM r.pings WHERE request=? AND delivered IS NULL ORDER BY slot DESC LIMIT 1",
      q.id
    );
    return {
      request: q.id,
      author: q.postedBy,
      replyTo: q.author,
      exchange: q.exchange,
      task: q.task,
      message: q.body,
      expired: now >= q.until,
      ping: now < q.until && ping?.slot === slot ? ping : null,
    };
  });
  const outreach = ctx.db.all(
    "SELECT e.id,e.task,e.recipient,e.reasons,e.opened,c.id AS change,c.changed,c.family,c.edition " +
      "FROM r.exchanges e JOIN r.changes c ON c.id=e.change WHERE c.producer=? AND e.review IS NULL",
    actor
  );
  return {
    waiting,
    outreach,
    replies: ctx.db.all(
      "SELECT * FROM r.posts WHERE recipient=? AND kind NOT IN ('notice','question') ORDER BY position DESC LIMIT 50",
      actor
    ),
  };
}
export function disposition(ctx: Context, params: unknown) {
  const { exchange, reason } = z.object({ exchange: key, reason: note }).strict().parse(params);
  const { e } = exchangeFor(ctx, exchange);
  owned(ctx, e.task);
  const id = post(ctx, e, ctx.grant.actor, e.producer, reason, "reviewed", null);
  ctx.db.run("UPDATE r.exchanges SET review=? WHERE id=?", id, exchange);
  return { id };
}
