/**
 * Coordination is operational state. It must not depend on archive availability.
 * A directed question and a Hub impact are different commitments.
 */
import { z } from "zod";
import {
  type Context,
  type Project,
  type Role,
  count,
  has,
  id,
  one,
  once,
  requireThat,
  rows,
  transact,
  uid,
} from "./authority.js";

type Assignment = { task: string; owner: string; generation: number; modules: string; expires: number };
export type Message = {
  position: number;
  message: string;
  task: string;
  generation: number;
  sender: string;
  recipient: string;
  body: string;
  request: number;
  parent: string | null;
  exchange: string | null;
  created: number;
  answer: string | null;
  disposition: string | null;
  modules: string;
  interval_ms: number;
  window_ms: number;
  retired: number;
};
const moduleId = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/);
const text = z.string().trim().min(1).max(4096);
const assignment = z
  .object({ task: id, owner: id, modules: z.array(moduleId).max(128), expires: count, expected: count })
  .strict();
export const message = z
  .object({
    task: id,
    generation: count,
    body: text,
    request: z.boolean(),
    exchange: id.optional(),
    parent: id.optional(),
    disposition: z
      .enum(["seen", "not_applicable", "dispute", "propose", "agree", "answer", "escalate"])
      .optional(),
  })
  .strict();

export function assigned(ctx: Context, task: string) {
  return one<Assignment>(ctx.db, "SELECT * FROM roles WHERE task=?", task);
}
export function current(ctx: Context, task: string) {
  const target = assigned(ctx, task);
  requireThat(target && target.expires > ctx.now, "ROUTE_UNAVAILABLE");
  return target;
}
function queue(ctx: Context, message: string, slot: number) {
  ctx.db
    .prepare("INSERT INTO pings VALUES(?,?,?,'queued',0,?,NULL) ON CONFLICT(message,slot) DO NOTHING")
    .run(uid(), message, slot, ctx.now);
}
export function writeMessage(
  ctx: Context,
  to: Assignment,
  sender: string,
  recipient: string,
  body: string,
  request: boolean,
  exchange?: string,
  parent?: string,
  modules?: string[],
) {
  const mid = uid();
  ctx.db
    .prepare(
      `INSERT INTO messages(message,task,generation,sender,recipient,body,request,parent,exchange,created,
    modules,interval_ms,window_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      mid,
      to.task,
      to.generation,
      sender,
      recipient,
      text.parse(body),
      +request,
      parent ?? null,
      exchange ?? null,
      ctx.now,
      modules ? JSON.stringify(modules) : to.modules,
      ctx.policy.intervalMs,
      ctx.policy.windowMs,
    );
  // Receipt replies also get ONE return wake, never a request schedule.
  queue(ctx, mid, 0);
  return mid;
}
export function assign(ctx: Context, input: z.input<typeof assignment>) {
  const a = assignment.parse(input),
    old = assigned(ctx, a.task);
  requireThat(
    (old?.generation ?? 0) === a.expected && a.owner !== "workspace" && a.expires > ctx.now,
    "FENCED",
  );
  ctx.db
    .prepare(
      `INSERT INTO roles VALUES(?,?,?,?,?) ON CONFLICT(task) DO UPDATE SET owner=excluded.owner,
    generation=excluded.generation,modules=excluded.modules,expires=excluded.expires`,
    )
    .run(a.task, a.owner, a.expected + 1, JSON.stringify(a.modules), a.expires);
  if (old) {
    const open = rows<Message>(
      ctx.db,
      "SELECT * FROM messages WHERE task=? AND generation=? AND request=1 AND answer IS NULL AND retired=0",
      a.task,
      old.generation,
    );
    ctx.db.prepare("UPDATE messages SET retired=1 WHERE task=? AND generation=?").run(a.task, old.generation);
    for (const item of open) {
      const recipient = item.recipient === old.owner ? a.owner : item.recipient;
      writeMessage(
        ctx,
        current(ctx, a.task),
        "workspace",
        recipient,
        "Ownership changed. Review the unresolved request " + item.message + " in this channel.",
        true,
        item.exchange ?? undefined,
        item.message,
      );
    }
  }
  return current(ctx, a.task);
}

export function post(ctx: Context, raw: z.input<typeof message>) {
  const actor = ctx.grant.actor,
    m = message.parse(raw),
    target = current(ctx, m.task);
  requireThat(target.generation === m.generation, "FENCED");
  if (!m.parent) {
    requireThat(m.request && !m.disposition && actor !== target.owner && !m.exchange, "INVALID");
    return { message: writeMessage(ctx, target, actor, target.owner, m.body, true) };
  }
  const prior = one<Message>(
    ctx.db,
    "SELECT * FROM messages WHERE message=? AND task=? AND generation=? AND retired=0",
    m.parent,
    m.task,
    m.generation,
  );
  requireThat(prior && prior.recipient === actor, "UNAVAILABLE");
  requireThat(m.exchange === undefined || m.exchange === prior.exchange);
  const disposition = m.disposition ?? "answer";
  requireThat(disposition !== "seen" || !m.request);
  // Workspace fallbacks keep the actual producer on the return route.
  const route = prior.exchange ? exchangeRoute(ctx, prior.exchange) : undefined;
  const recipient = actor === target.owner ? (route?.producer ?? prior.sender) : target.owner;
  const reply = writeMessage(
    ctx,
    target,
    actor,
    recipient,
    m.body,
    m.request,
    prior.exchange ?? undefined,
    prior.message,
    recipient === target.owner ? undefined : (route?.senderModules ?? []),
  );
  if (prior.request && !prior.answer) {
    ctx.db
      .prepare("UPDATE messages SET answer=?,disposition=? WHERE message=? AND answer IS NULL")
      .run(reply, disposition, prior.message);
    ctx.db
      .prepare("UPDATE pings SET status='cancelled' WHERE message=? AND status IN ('queued','failed')")
      .run(prior.message);
  }
  return { message: reply, acknowledges: prior.request ? prior.message : undefined };
}
export function exchangeRoute(ctx: Context, exchange: string) {
  const rec = one<{ payload: string }>(
    ctx.db,
    "SELECT payload FROM controls WHERE event=? AND kind='route'",
    exchange,
  );
  return rec ? (JSON.parse(rec.payload) as { producer: string; senderModules: string[] }) : undefined;
}

const accessible = ` FROM messages m JOIN roles r ON r.task=m.task AND m.generation=r.generation
  WHERE m.retired=0 AND r.expires>? `;
export function pendingNotices(
  file: string,
  project: Project,
  input: { session_id?: string; agent_id?: string; turn_id?: string },
  modules: string[],
) {
  return transact(file, "coordinate", (ctx) => {
    const a = ctx.grant;
    requireThat(
      project.id === ctx.project.id &&
        project.root === ctx.project.root &&
        project.worktree === a.tree &&
        input.session_id === a.session &&
        (input.agent_id ?? "") === (a.child ?? "") &&
        (a.host === "cooperator" || a.host === (input.turn_id ? "codex" : "claude")),
      "UNAUTHENTICATED",
    );
    // An expired lease ends this subscription only. Keep the obligation for
    // reassignment. A missing or inconsistent route is still a failed check.
    const entries = rows<Message & { assignedGeneration: number | null; expires: number | null }>(
      ctx.db,
      `SELECT m.*, r.generation AS assignedGeneration, r.expires
       FROM messages m LEFT JOIN roles r ON r.task=m.task
       WHERE m.recipient=? AND m.request=1 AND m.answer IS NULL AND m.retired=0
       ORDER BY m.position`,
      a.actor,
    );
    return entries.flatMap((row) => {
      const matched = (JSON.parse(row.modules) as string[]).filter((m) => modules.includes(m));
      if (!matched.length) return [];
      requireThat(row.expires !== null && Number.isSafeInteger(row.expires), "ROUTE_UNAVAILABLE");
      requireThat(row.assignedGeneration === row.generation, "FENCED");
      if (row.expires <= ctx.now) return [];
      return matched.map((module) => ({
        module,
        position: row.position,
        channel: row.task,
        author: row.sender,
        request: row.message,
        text: row.body,
      }));
    });
  });
}

export function thread(ctx: Context, task?: string) {
  const actor = ctx.grant.actor;
  const items = rows<Message>(
    ctx.db,
    `SELECT m.* ${accessible}
    AND (? IS NULL OR m.task=?) ORDER BY position`,
    ctx.now,
    task ?? null,
    task ?? null,
  );
  return items
    .filter(
      (m) =>
        m.recipient === actor ||
        m.sender === actor ||
        has(ctx, "owner") ||
        assigned(ctx, m.task)?.owner === actor ||
        (m.exchange && exchangeRoute(ctx, m.exchange)?.producer === actor),
    )
    .map((m) => ({
      ...m,
      modules: JSON.parse(m.modules),
      status: m.answer
        ? "acknowledged"
        : !m.request
          ? "reply"
          : ctx.now > m.created + m.window_ms
            ? "unacknowledged"
            : "pending",
      pings: rows(
        ctx.db,
        "SELECT ping,slot,status,attempts FROM pings WHERE message=? ORDER BY slot",
        m.message,
      ),
    }));
}

type Ping = {
  ping: string;
  message: string;
  slot: number;
  status: string;
  attempts: number;
  last_attempt: number | null;
};
export type Wake = { ping: string; slot: number; item: Message };
export function dispatch(ctx: Context, send: (wake: Wake) => "dispatched" | "included" | "failed") {
  const recipient = ctx.grant.actor;
  const due = rows<Message>(
    ctx.db,
    `SELECT m.* ${accessible} AND m.recipient=? AND m.answer IS NULL ORDER BY position`,
    ctx.now,
    recipient,
  );
  const records = [];
  for (const m of due) {
    const elapsed = Math.max(0, ctx.now - m.created);
    const slot = m.request ? Math.floor(elapsed / m.interval_ms) : 0;
    if (m.request && elapsed > m.window_ms) {
      ctx.db
        .prepare("UPDATE pings SET status='expired' WHERE message=? AND status IN ('queued','failed')")
        .run(m.message);
      continue;
    }
    if (slot) {
      ctx.db
        .prepare(
          "UPDATE pings SET status='skipped' WHERE message=? AND slot<? AND status IN ('queued','failed')",
        )
        .run(m.message, slot);
      queue(ctx, m.message, slot);
    }
    const ping = one<Ping>(ctx.db, "SELECT * FROM pings WHERE message=? AND slot=?", m.message, slot);
    if (
      !ping ||
      !["queued", "failed"].includes(ping.status) ||
      (ping.last_attempt !== null && ping.last_attempt + Math.min(5000, m.interval_ms) > ctx.now)
    )
      continue;
    // The synchronous hand-off is serialized with acknowledgments. Sinks
    // deduplicate by ping ID, including on process death before commit.
    const wake = { ping: ping.ping, slot, item: m };
    let status: string;
    try {
      status = send(wake);
    } catch {
      status = "failed";
    }
    ctx.db
      .prepare("UPDATE pings SET status=?,last_attempt=?,attempts=attempts+1 WHERE ping=?")
      .run(status, ctx.now, ping.ping);
    records.push({ ...wake, status });
  }
  return records;
}
export function channel(
  file: string,
  op: "assign" | "post" | "thread",
  params: unknown,
  key?: string,
  clock = Date.now,
) {
  const role: Role = op === "assign" ? "owner" : "coordinate";
  return transact(
    file,
    role,
    (ctx) => {
      if (op === "thread") return thread(ctx, z.object({ task: id.optional() }).strict().parse(params).task);
      return once(ctx, id.parse(key), { op, params }, () =>
        op === "assign" ? assign(ctx, assignment.parse(params)) : post(ctx, message.parse(params)),
      );
    },
    clock,
  );
}
