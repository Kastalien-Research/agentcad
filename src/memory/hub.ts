import { z } from "zod";
import { authenticate, enabled, openAuthority, permit, type Context } from "./authority.js";
import { atomic, canonical, expect, id, mac, natural, parse, required, row, rows, run, schema } from "./kernel.js";
import { type Duty } from "./messages.js";
import { admit } from "./observations.js";
import { attach, sweep } from "./vault.js";

export type Hub = (method: string, args: Record<string, unknown>) => Promise<unknown>;
interface Outbound {
  id: string;
  op: string;
  actor: string;
  args: string;
}
function checked<T>(v: unknown): T {
  const reply = typeof v === "string" ? JSON.parse(v) : v;
  expect(reply && typeof reply === "object" && !reply.error && !reply.truncated, "INCOMPLETE");
  return reply as T;
}
function scope(ctx: Context) {
  expect(ctx.access.workspace && ctx.access.hubAgent, "UNAUTHENTICATED");
  return { workspaceId: ctx.access.workspace, agentId: ctx.access.hubAgent };
}
function access<T>(home: string, token: string, fn: (ctx: Context) => T) {
  const db = openAuthority(home);
  try {
    return atomic(db, () => fn(authenticate(db, home, token, Date.now())));
  } finally {
    db.close();
  }
}

function work(ctx: Context, entry: Outbound) {
  expect(enabled(ctx, "coordination"), "UNSUPPORTED");
  const payload = JSON.parse(entry.args);
  if (entry.op === "recordWorkChange") permit(ctx, "publish");
  else {
    permit(ctx, "coordinate");
    const assignment = required<Duty>(ctx.db, "SELECT * FROM duties WHERE hub=?", payload.problemId);
    expect(assignment.lease > ctx.now, "FENCED");
    if (entry.op === "postMessage") {
      const post = JSON.parse(payload.content);
      expect(post.generation === assignment.generation && post.author === ctx.access.actor, "FENCED");
    } else expect(entry.op === "declareWorkIntent" && ctx.access.actor === assignment.owner, "FENCED");
  }
  return { ...payload, ...scope(ctx), command: { id: "pm-" + entry.id, teamRunId: ctx.project.project } };
}

// Execute only locally authorized intents. Read back a post under its actual
// Hub author. A lost reply retries with the original immutable command.
export async function relay(home: string, token: string, hub: Hub) {
  const due = access(home, token, (ctx) =>
    rows<Outbound>(
      ctx.db,
      "SELECT * FROM hub_queue WHERE actor=? AND result IS NULL ORDER BY rowid LIMIT 100",
      ctx.access.actor,
    ),
  );
  const results = [];
  for (const entry of due) {
    const args = access(home, token, (ctx) => work(ctx, entry));
    const identity = { workspaceId: args.workspaceId, agentId: args.agentId };
    if (args.problemId) {
      const page = checked<{ problems: { id: string; assignedTo: string }[] }>(
        await hub("listProblems", identity),
      );
      const problem = page.problems.find((p) => p.id === args.problemId);
      const expected = access(home, token, (ctx) => {
        const target = required<Duty>(ctx.db, "SELECT * FROM duties WHERE hub=?", args.problemId);
        return rows<{ binding: string }>(
          ctx.db,
          "SELECT binding FROM grants WHERE actor=? AND revoked=0 AND expires>?",
          target.owner,
          ctx.now,
        )
          .map((r) => JSON.parse(r.binding))
          .find((b) => b.workspace === identity.workspaceId && b.hubAgent)?.hubAgent;
      });
      expect(expected && expected === problem?.assignedTo, "FENCED");
    }
    let receipt: string;
    if (entry.op === "postMessage") {
      const read = async () => {
        const page = checked<{ messages: { id: string; agentId: string; content: string }[] }>(
          await hub("readChannel", { ...identity, problemId: args.problemId }),
        );
        return page.messages.find(
          (m) => m.id === "msg:" + args.command.id && m.agentId === identity.agentId && m.content === args.content,
        );
      };
      let found = await read();
      if (!found) {
        const sent = checked<{ message: { id: string } }>(await hub(entry.op, args));
        found = await read();
        expect(found && sent.message.id === found.id, "INCOMPLETE");
      }
      receipt = found.id;
    } else if (entry.op === "recordWorkChange") {
      const report = checked<{ change: { changeId: string }; impactIds: string[] }>(await hub(entry.op, args));
      const page = checked<{ impacts: { impactId: string; changeId: string; targetProblemId: string }[] }>(
        await hub("listImpacts", identity),
      );
      const matches = page.impacts.filter((i) => i.changeId === report.change.changeId);
      expect(
        report.impactIds.every((key) => matches.some((i) => i.impactId === key)),
        "INCOMPLETE",
      );
      receipt = canonical({
        change: report.change.changeId,
        impacts: matches.map((m) => ({ id: m.impactId, task: m.targetProblemId })),
      });
    } else {
      const { intent } = checked<{ intent: { intentId: string; generation: number } }>(await hub(entry.op, args));
      receipt = canonical({ intent: intent.intentId, generation: intent.generation });
    }
    access(home, token, (ctx) => {
      work(ctx, entry);
      run(ctx.db, "UPDATE hub_queue SET result=? WHERE id=? AND result IS NULL", receipt, entry.id);
    });
    results.push({ id: entry.id, receipt });
  }
  return results;
}

const importConfig = z
  .object({ startAfter: natural, head: natural.optional(), max: natural.min(1).max(100).default(100) })
  .strict();
interface Importer {
  source: string;
  epoch: string;
  position: number;
  lease: number;
  until: number;
}
function authority(ctx: Context) {
  permit(ctx, "import");
  expect(enabled(ctx, "import") && ctx.access.host === "hub" && ctx.access.origin, "UNSUPPORTED");
  const { agentId, workspaceId } = scope(ctx);
  const source = mac(ctx.project.key, [workspaceId, ctx.access.origin]);
  return { source, epoch: ctx.access.sourceEpoch, agentId, workspaceId };
}

// A page is fetched through the public membership-checked method. Only event
// type, scope-local replay identity and an optional explicit covered interval
// survive intake. Channel text never enters the archive.
export async function importPage(home: string, token: string, hub: Hub, config: unknown) {
  const input = parse(importConfig, config);
  const cursor = access(home, token, (ctx) => {
    const identity = authority(ctx);
    const v = attach(ctx, "owner", true);
    const old = row<Importer>(ctx.db, "SELECT * FROM " + v.alias + ".imports WHERE source=?", identity.source);
    const after = old?.position ?? input.startAfter;
    expect(!old || (old.epoch === identity.epoch && after >= input.startAfter), "FENCED");
    expect(input.head == null || input.head >= after, "INCOMPLETE");
    const lease = (old?.lease ?? 0) + 1;
    run(
      ctx.db,
      "INSERT INTO " +
        v.alias +
        ".imports VALUES(?,?,?,?,?) ON CONFLICT(source) DO UPDATE SET lease=excluded.lease,until=excluded.until",
      identity.source,
      identity.epoch,
      after,
      lease,
      ctx.now + 30000,
    );
    return { ...identity, lease, after };
  });
  const limit = Math.min(input.max, (input.head ?? Infinity) - cursor.after);
  const page =
    limit === 0
      ? { events: [] }
      : checked<{ events: unknown[] }>(
          await hub("readWorkspaceEvents", {
            workspaceId: cursor.workspaceId,
            agentId: cursor.agentId,
            after: cursor.after,
            limit,
          }),
        );
  expect(Array.isArray(page.events) && page.events.length <= limit, "INCOMPLETE");
  return access(home, token, (ctx) => {
    const current = authority(ctx);
    const v = attach(ctx, "owner", false);
    const team = enabled(ctx, "share") ? attach(ctx, "project", true) : undefined;
    const old = required<Importer>(ctx.db, "SELECT * FROM " + v.alias + ".imports WHERE source=?", current.source);
    expect(
      old.lease === cursor.lease &&
        old.epoch === current.epoch &&
        old.position === cursor.after &&
        old.until > ctx.now,
      "FENCED",
    );
    sweep(ctx, v, team);
    let after = cursor.after;
    for (const event of page.events) {
      const e = parse(z.object({ sequence: natural, eventId: id, type: id, workspaceId: id.optional() }), event);
      expect(e.sequence === after + 1 && (!e.workspaceId || e.workspaceId === current.workspaceId), "INCOMPLETE");
      const nonce = mac(ctx.project.key, [current.source, current.epoch, e.sequence, e.eventId]);
      if (ctx.access.controls.includes(e.type)) {
        admit(ctx, v, team, {
          schema,
          op: "capture",
          requestId: nonce,
          params: { kind: "hub_event", tool: e.type, nativeKey: nonce },
        });
      }
      after = e.sequence;
    }
    expect(page.events.length || input.head === undefined || after === input.head, "INCOMPLETE");
    run(ctx.db, "UPDATE " + v.alias + ".imports SET position=?,until=0 WHERE source=?", after, current.source);
    return {
      after,
      closed: input.head !== undefined && after === input.head,
      coverage: "permitted event types only",
    };
  });
}
