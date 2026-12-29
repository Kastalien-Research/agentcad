import { z } from "zod";
import { canonical, expect, id, label, natural, parse, required, row, rows, run, uid } from "./kernel.js";
import { permit, type Context } from "./authority.js";

export interface Duty {
  task: string;
  owner: string;
  generation: number;
  lease: number;
  modules: string;
  hub: string | null;
}
export interface Publication {
  position: number;
  id: string;
  family: string;
  serial: number;
  edition: string;
  kind: string;
  producer: string;
  at: number;
  reason: string;
}
export interface Watch {
  task: string;
  family: string;
  edition: string;
  property: string;
  basis: string;
  checked: number;
  reviewed: number;
}
interface Exchange {
  id: string;
  task: string;
  producer: string;
  generation: number;
  change: string;
  basis: string;
  review: string | null;
  contact: number | null;
}
interface Message {
  id: string;
  target: string;
  author: string;
  at: number;
  wants: number;
  ack: string | null;
  exchange: string;
  until: number;
  text: string;
  reply: string | null;
  delivered: number | null;
}

function sourceChange(ctx: Context, key: string) {
  return (
    row<Publication>(ctx.db, "SELECT * FROM publications WHERE id=?", key) ??
    required<Publication>(
      ctx.db,
      "SELECT 0 AS position, id, family, 0 AS serial, edition, 'drift' AS kind, producer, at, 'Unpublished source drift' AS reason FROM drift WHERE id=?",
      key,
    )
  );
}

export function duty(ctx: Context, task: string) {
  return required<Duty>(ctx.db, "SELECT * FROM duties WHERE task=?", task);
}
export function own(ctx: Context, task: string) {
  const current = duty(ctx, task);
  expect(
    current.owner === ctx.access.actor &&
      current.lease > ctx.now &&
      (!ctx.access.task || ctx.access.task === task),
    "FENCED",
  );
  return current;
}

function current(ctx: Context, exchange: Exchange) {
  const dest = duty(ctx, exchange.task);
  expect(dest.generation === exchange.generation, "FENCED");
  const author = ctx.access.actor;
  expect([exchange.producer, dest.owner].includes(author), "UNAVAILABLE");
  if (dest.owner === author) own(ctx, exchange.task);
  return dest;
}

export function queueHub(ctx: Context, actor: string, op: string, args: object, key: string) {
  run(ctx.db, "INSERT INTO hub_queue VALUES(?,?,?,?,NULL)", key, actor, op, canonical(args));
}

function post(
  ctx: Context,
  x: Exchange,
  d: Duty,
  author: string,
  target: string,
  text: string,
  wants: boolean,
  reply?: string,
) {
  const { project, db, now } = ctx;
  const message = uid();
  run(
    db,
    "INSERT INTO messages(id,exchange,author,target,text,at,reply,wants,next,until) VALUES(?,?,?,?,?,?,?,?,?,?)",
    message,
    x.id,
    author,
    target,
    text,
    now,
    reply ?? null,
    +wants,
    wants ? now + project.policy.intervalMs! : null,
    now + project.policy.windowMs!,
  );
  if (wants) run(db, "INSERT INTO pings VALUES(?,?,0,?,'queued',0)", uid(), message, now);
  if (d.hub)
    queueHub(
      ctx,
      author,
      "postMessage",
      {
        problemId: d.hub,
        content: canonical({
          schema: "uc.exchange/1",
          message,
          exchange: x.id,
          change: x.change,
          target,
          generation: x.generation,
          reply,
          wants,
          author,
          text,
        }),
      },
      message,
    );
  return message;
}

export function openExchange(ctx: Context, p: Publication, d: Duty, reasons: Watch[], contact?: string) {
  const existing = row<Exchange>(
    ctx.db,
    "SELECT * FROM exchanges WHERE change=? AND task=? AND generation=?",
    p.id,
    d.task,
    d.generation,
  );
  if (existing) return existing.id;
  const x: Exchange = {
    id: uid(),
    task: d.task,
    producer: p.producer,
    generation: d.generation,
    change: p.id,
    basis: canonical(reasons),
    contact: contact ? ctx.now : null,
    review: null,
  };
  run(
    ctx.db,
    "INSERT INTO exchanges VALUES(?,?,?,?,?,?,?,NULL)",
    x.id,
    x.change,
    x.task,
    x.producer,
    x.generation,
    x.basis,
    x.contact,
  );
  if (d.owner !== p.producer && d.lease > ctx.now) {
    const possible = reasons.every((r) => ["opened", "possible"].includes(r.basis));
    const notice =
      "Workspace notice. " +
      (possible ? "Possible dependency. " : "Review dependency. ") +
      p.family +
      " " +
      p.edition +
      " " +
      p.kind +
      ". " +
      p.reason +
      " Check " +
      reasons.map((r) => r.property).join(", ");
    post(ctx, x, d, contact ? p.producer : "workspace", d.owner, contact ?? notice, true);
  }
  return x.id;
}

const assignment = z
  .object({
    task: id,
    owner: id,
    expected: natural,
    modules: z.array(id).max(64),
    lease: natural,
    problemId: id.optional(),
  })
  .strict();

export function assign(ctx: Context, input: unknown) {
  permit(ctx, "manage");
  const a = parse(assignment, input);
  const before = row<Duty>(ctx.db, "SELECT * FROM duties WHERE task=?", a.task);
  expect((before?.generation ?? 0) === a.expected && a.lease > ctx.now, "FENCED");
  run(
    ctx.db,
    "INSERT INTO duties VALUES(?,?,?,?,?,?) ON CONFLICT(task) DO UPDATE SET owner=excluded.owner, generation=excluded.generation, modules=excluded.modules, lease=excluded.lease, hub=excluded.hub",
    a.task,
    a.owner,
    a.expected + 1,
    canonical(a.modules),
    a.lease,
    a.problemId ?? null,
  );
  const d = duty(ctx, a.task);
  if (before) {
    for (const prior of rows<Exchange>(
      ctx.db,
      "SELECT * FROM exchanges WHERE task=? AND generation=? AND (review IS NULL OR review NOT IN ('not_applicable','addressed'))",
      d.task,
      before.generation,
    )) {
      openExchange(ctx, sourceChange(ctx, prior.change), d, JSON.parse(prior.basis));
    }
  }
  return d;
}

export function channel(ctx: Context, input: unknown) {
  const { exchange } = parse(z.object({ exchange: id }).strict(), input);
  const x = required<Exchange>(ctx.db, "SELECT * FROM exchanges WHERE id=?", exchange);
  const d = current(ctx, x);
  const messages = rows<Message>(
    ctx.db,
    "SELECT id,author,target,at,ack,text,reply,wants,until,delivered FROM messages WHERE exchange=? ORDER BY position LIMIT 101",
    x.id,
  );
  const publication = sourceChange(ctx, x.change);
  const ruling = row(ctx.db, "SELECT decision,principal,at FROM human_rulings WHERE exchange=?", x.id);
  return {
    exchange: x.id,
    task: x.task,
    channel: d.hub ?? x.task,
    generation: d.generation,
    publication,
    ruling,
    basis: JSON.parse(x.basis),
    review: x.review,
    producer: x.producer,
    recipient: d.owner,
    contactMs: x.contact == null ? null : x.contact - publication.at,
    truncated: messages.length > 100,
    messages: messages
      .slice(0, 100)
      .map((m) => ({
        ...m,
        overdue: !!m.wants && !m.ack && m.until < ctx.now,
        relay: d.hub
          ? (row<{ result: string }>(ctx.db, "SELECT result FROM hub_queue WHERE id=?", m.id)?.result ?? "pending")
          : "local",
      })),
  };
}

export function inbox(ctx: Context) {
  return rows<Exchange & Duty>(
    ctx.db,
    "SELECT x.*,d.owner,d.hub,d.lease FROM exchanges x JOIN duties d ON d.task=x.task AND d.generation=x.generation WHERE (x.producer=? OR (d.owner=? AND d.lease>? AND (? IS NULL OR d.task=?))) ORDER BY x.rowid DESC LIMIT 100",
    ctx.access.actor,
    ctx.access.actor,
    ctx.now,
    ctx.access.task ?? null,
    ctx.access.task ?? null,
  ).map((x) => ({
    exchange: x.id,
    task: x.task,
    owner: x.lease > ctx.now ? x.owner : null,
    producer: x.producer,
    change: x.change,
    channel: x.hub ?? x.task,
    review: x.review,
    contacted: x.contact != null,
    unanswered: rows<{ id: string }>(
      ctx.db,
      "SELECT id FROM messages WHERE exchange=? AND target=? AND wants=1 AND ack IS NULL",
      x.id,
      ctx.access.actor,
    ).map((m) => m.id),
  }));
}

const replySchema = z
  .object({
    exchange: id,
    reply: id.optional(),
    message: label,
    question: z.boolean().default(false),
    disposition: z.enum(["not_applicable", "addressed", "disputed", "needs_ruling"]).optional(),
  })
  .strict();

export function reply(ctx: Context, input: unknown) {
  const r = parse(replySchema, input);
  const { db, access, now } = ctx;
  const x = required<Exchange>(db, "SELECT * FROM exchanges WHERE id=?", r.exchange);
  const d = current(ctx, x);
  const author = access.actor;
  expect(d.lease > now && author !== "workspace", "FENCED");
  const target = author === x.producer ? d.owner : x.producer;
  const parent =
    r.reply && required<Message>(db, "SELECT * FROM messages WHERE id=? AND exchange=?", r.reply, x.id);
  if (parent) {
    expect(parent.target === author && parent.wants && !parent.ack, "UNAVAILABLE");
  } else expect(!r.disposition || d.owner === author);
  const opening = author === x.producer && x.contact == null && !parent;
  const fallback =
    opening && row<Message>(db, "SELECT * FROM messages WHERE exchange=? AND author='workspace'", x.id);
  // A producer following up an existing notice references that question
  // instead of scheduling a second reminder stream.
  const message = post(
    ctx,
    x,
    d,
    author,
    target,
    r.message,
    r.question && !fallback,
    r.reply ?? (fallback ? fallback.id : undefined),
  );
  if (parent) {
    run(db, "UPDATE messages SET ack=?,next=NULL WHERE id=?", message, parent.id);
    run(db, "UPDATE pings SET state='cancelled' WHERE message=? AND state IN ('queued','retry')", parent.id);
  }
  if (author === x.producer) run(db, "UPDATE exchanges SET contact=coalesce(contact,?) WHERE id=?", now, x.id);
  if (r.disposition) {
    expect(author === d.owner, "UNAUTHENTICATED");
    run(db, "UPDATE exchanges SET review=? WHERE id=?", r.disposition, x.id);
    advanceReviews(ctx, x.task);
  }
  return { message, exchange: x.id, acknowledged: r.reply ?? null };
}

export function rule(ctx: Context, input: unknown) {
  permit(ctx, "manage");
  const p = parse(z.object({ exchange: id, decision: label }).strict(), input);
  const x = required<Exchange>(ctx.db, "SELECT * FROM exchanges WHERE id=?", p.exchange);
  const d = duty(ctx, x.task);
  expect(d.generation === x.generation && ["disputed", "needs_ruling"].includes(x.review ?? ""), "FENCED");
  expect(!row(ctx.db, "SELECT 1 FROM human_rulings WHERE exchange=?", p.exchange), "KEY_REUSED");
  run(ctx.db, "INSERT INTO human_rulings VALUES(?,?,?,?)", x.id, p.decision, ctx.access.actor, ctx.now);
  const requests = [...new Set([x.producer, d.owner])].map((target) =>
    post(ctx, x, d, ctx.access.actor, target, p.decision, true),
  );
  return { requests };
}

function advanceReviews(ctx: Context, task: string) {
  const d = duty(ctx, task);
  for (const w of rows<Watch>(ctx.db, "SELECT * FROM watch WHERE task=?", task)) {
    const pending = row<{ first: number | null }>(
      ctx.db,
      "SELECT min(p.serial) AS first FROM exchanges x JOIN publications p ON p.id=x.change WHERE x.task=? AND x.generation=? AND p.family=? AND (x.review IS NULL OR x.review NOT IN ('not_applicable','addressed')) AND p.serial<=?",
      task,
      d.generation,
      w.family,
      w.checked,
    )?.first;
    const next = pending ? pending - 1 : w.checked;
    run(
      ctx.db,
      "UPDATE watch SET reviewed=? WHERE task=? AND family=? AND property=? AND basis=?",
      Math.max(w.reviewed, next),
      task,
      w.family,
      w.property,
      w.basis,
    );
  }
}

// Called under the authority writer fence. Missed intervals collapse to the
// latest due slot. Timeout never implies acknowledgment or disposes a review.
export function schedule(ctx: Context) {
  const { db, project, now } = ctx;
  const interval = project.policy.intervalMs!;
  for (const m of rows<Message>(
    db,
    "SELECT * FROM messages WHERE next<=? AND until>=? AND ack IS NULL",
    now,
    now,
  )) {
    const slot = Math.floor((now - m.at) / interval);
    run(db, "UPDATE pings SET state='missed' WHERE message=? AND state IN ('queued','retry')", m.id);
    run(
      db,
      "INSERT INTO pings VALUES(?,?,?,?,'queued',0) ON CONFLICT(message,slot) DO NOTHING",
      uid(),
      m.id,
      slot,
      m.at + slot * interval,
    );
    run(db, "UPDATE messages SET next=? WHERE id=?", m.at + (slot + 1) * interval, m.id);
  }
}
export function dispatch(ctx: Context, send: (p: Ping) => boolean) {
  schedule(ctx);
  const due = rows<Ping>(
    ctx.db,
    "SELECT p.id,p.message,p.slot,m.author,m.text,m.exchange,x.task,d.hub AS channel FROM pings p JOIN messages m ON p.message=m.id JOIN exchanges x ON m.exchange=x.id JOIN duties d ON d.task=x.task AND d.generation=x.generation WHERE m.target=? AND m.ack IS NULL AND m.until>=? AND p.state IN ('queued','retry') AND p.due<=? AND d.lease>? AND (m.target=x.producer OR ? IS NULL OR x.task=?) ORDER BY m.position LIMIT 64",
    ctx.access.actor,
    ctx.now,
    ctx.now,
    ctx.now,
    ctx.access.task ?? null,
    ctx.access.task ?? null,
  );
  for (const p of due) {
    const sent = send(p);
    run(
      ctx.db,
      "UPDATE pings SET state=?,tries=tries+1,due=? WHERE id=?",
      sent ? "sent" : "retry",
      ctx.now + 1000,
      p.id,
    );
  }
  return due;
}
export interface Ping {
  id: string;
  message: string;
  slot: number;
  author: string;
  text: string;
  exchange: string;
  task: string;
  channel: string | null;
}
