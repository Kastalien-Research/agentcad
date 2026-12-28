/**
 * Opt-in adapters over public, membership-checked Hub operations. Never call
 * a storage transport, advance the impact watcher or acknowledge an impact.
 */
import { z } from "zod";
import {
  type Context,
  allow,
  canonical,
  count,
  fingerprint,
  id,
  one,
  requireThat,
  transact,
} from "./authority.js";
import { type Message, current } from "./channel.js";
import { admit, attach, seal } from "./vault.js";

export type Hub = (method: string, args: Record<string, unknown>) => Promise<unknown>;
function binding(ctx: Context) {
  allow(ctx, "hub");
  const { hubWorkspace: workspaceId, hubAgent: agentId } = ctx.grant;
  requireThat(workspaceId && agentId, "UNAUTHENTICATED");
  return { workspaceId, agentId };
}
function outgoing(ctx: Context, mid: string) {
  const hub = binding(ctx);
  const m = one<Message>(ctx.db, "SELECT * FROM messages WHERE message=? AND retired=0", id.parse(mid));
  requireThat(
    m &&
      m.sender === ctx.grant.actor &&
      m.sender !== "workspace" &&
      current(ctx, m.task).generation === m.generation,
    "UNAVAILABLE",
  );
  const header = {
    format: "uc.exchange/1",
    message: m.message,
    request: !!m.request,
    generation: m.generation,
    recipient: m.recipient,
    exchange: m.exchange,
    parent: m.parent,
  };
  return {
    ...hub,
    problemId: m.task,
    content: canonical(header) + "\n" + m.body,
    command: { id: "uc-message-" + mid },
  };
}
const posted = z.object({ id, agentId: id, content: z.string() });
const stored = z.object({ problemId: id, messages: z.array(posted), total: count.optional() });
/** Read before retry, then compare the exact sender, task, ID and body.
 * The receipt proves storage only. No host delivery inference. */
export async function mirror(file: string, mid: string, hub: Hub) {
  const body = transact(file, "coordinate", (ctx) => outgoing(ctx, mid));
  const expected = "msg:" + body.command.id;
  async function readback() {
    const { agentId, workspaceId, problemId } = body;
    const page = stored.parse(await hub("readChannel", { agentId, workspaceId, problemId }));
    requireThat(
      page.problemId === problemId && (page.total === undefined || page.total === page.messages.length),
      "INCOMPLETE",
    );
    const record = page.messages.find((m) => m.id === expected);
    if (record) requireThat(record.agentId === agentId && record.content === body.content, "FENCED");
    return record;
  }
  if (!(await readback())) {
    const confirmed = transact(file, "coordinate", (ctx) => outgoing(ctx, mid));
    requireThat(canonical(confirmed) === canonical(body), "FENCED");
    const result = z.object({ problemId: id, message: posted }).parse(await hub("postMessage", body));
    requireThat(result.problemId === body.problemId && result.message.id === expected, "INCOMPLETE");
  }
  requireThat(await readback(), "INCOMPLETE");
  return transact(file, "coordinate", (ctx) => {
    requireThat(canonical(outgoing(ctx, mid)) === canonical(body), "FENCED");
    ctx.db
      .prepare("INSERT INTO hub_posts VALUES(?,?,?,?) ON CONFLICT(message) DO NOTHING")
      .run(mid, expected, body.agentId, ctx.now);
    return { message: mid, hubId: expected, status: "stored" };
  });
}

const feed = z
  .object({
    epoch: id,
    start: count,
    head: count.optional(),
    tasks: z.array(id).max(100),
    limit: count.positive().max(100).default(30),
  })
  .strict();
const pageSchema = z.object({
  events: z.array(
    z.object({ eventId: id, sequence: count.positive(), type: id, data: z.record(z.unknown()) }),
  ),
});
type Lease = { stream: string; cursor: number; lease: number; expires: number };
type JournalOptions = z.input<typeof feed>;
const kinds = new Set([
  "workspace_created",
  "workspace_joined",
  "problem_created",
  "problem_claimed",
  "problem_status_changed",
  "work_intent_declared",
  "impact_detected",
  "impact_acknowledged",
  "message_posted",
  "work_change_recorded",
]);
/** Explicit cursor operates in journal sequence space. Import only event-kind
 * metadata for authorized tasks. The body, command args and other tasks never
 * enter the archive. A head must be supplied by a trusted source, never inferred. */
export async function importJournal(file: string, opts: JournalOptions, hub: Hub) {
  const p = feed.parse(opts);
  const initial = transact(file, "import", (ctx) => {
    requireThat(ctx.policy.imports, "UNSUPPORTED");
    const b = binding(ctx);
    const v = attach(ctx, "personal");
    const stream = fingerprint([b.workspaceId, p.epoch, p.tasks.sort(), p.start]);
    const prior = one<Lease>(ctx.db, "SELECT * FROM personal.journal WHERE stream=?", stream);
    const lease = (prior?.lease ?? 0) + 1;
    const cursor = prior?.cursor ?? p.start;
    requireThat(p.head === undefined || p.head >= cursor, "RESYNC");
    ctx.db
      .prepare(
        "INSERT INTO personal.journal VALUES(?,?,?,?) ON CONFLICT(stream) DO UPDATE SET lease=excluded.lease,expires=excluded.expires",
      )
      .run(stream, cursor, lease, ctx.now + 30000);
    seal(ctx, v);
    return { b, stream, lease, cursor };
  });
  const result = pageSchema.parse(
    await hub("readWorkspaceEvents", { ...initial.b, after: initial.cursor, limit: p.limit }),
  );
  return transact(file, "import", (ctx) => {
    requireThat(ctx.policy.imports && canonical(binding(ctx)) === canonical(initial.b), "UNSUPPORTED");
    const v = attach(ctx, "personal");
    const prior = one<Lease>(ctx.db, "SELECT * FROM personal.journal WHERE stream=?", initial.stream);
    requireThat(prior && prior.lease === initial.lease && prior.expires > ctx.now, "FENCED");
    let cursor = initial.cursor;
    requireThat(
      result.events.length <= p.limit &&
        (result.events.length > 0 || p.head === undefined || cursor === p.head),
      "RESYNC",
    );
    for (const item of result.events) {
      const digest = fingerprint(item);
      if (item.sequence <= cursor) {
        const seen = one<{ digest: string }>(
          ctx.db,
          "SELECT digest FROM personal.journal_seen WHERE stream=? AND sequence=?",
          prior.stream,
          item.sequence,
        );
        requireThat(seen?.digest === digest, "RESYNC");
        continue;
      }
      requireThat(
        item.sequence === cursor + 1 &&
          kinds.has(item.type) &&
          (p.head === undefined || item.sequence <= p.head),
        "RESYNC",
      );
      const nested = z
        .object({
          problem: z.object({ id }).optional(),
          intent: z.object({ problemId: id }).optional(),
          impact: z.object({ targetProblemId: id }).optional(),
        })
        .parse(item.data);
      const task =
        item.data.problemId ??
        nested.problem?.id ??
        nested.intent?.problemId ??
        nested.impact?.targetProblemId;
      if (typeof task === "string" && p.tasks.includes(task)) {
        const source = fingerprint([initial.b.workspaceId, p.epoch, item.sequence, item.eventId]);
        admit(ctx, v, {
          source,
          key: source,
          kind: item.type === "message_posted" ? item.type : "hub_event",
          session: prior.stream,
          provenance: "hub",
          data: { tool: item.type },
        });
      }
      ctx.db
        .prepare("INSERT INTO personal.journal_seen VALUES(?,?,?)")
        .run(prior.stream, item.sequence, digest);
      cursor = item.sequence;
    }
    ctx.db.prepare("UPDATE personal.journal SET cursor=? WHERE stream=?").run(cursor, prior.stream);
    seal(ctx, v);
    return {
      cursor,
      coverage: p.head === undefined ? "open" : cursor === p.head ? "covered metadata only" : "partial",
    };
  });
}
