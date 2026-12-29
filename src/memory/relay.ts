import { createRequire } from "node:module";
import { z } from "zod";
import { type Context, access, canonical, check, count, key, uid } from "./trust.js";
import { type Change, type Delta, type Task, assignment, linkImpact } from "./exchanges.js";
import { withRegistry } from "./registry.js";
import { call, version } from "./protocol.js";

export type Hub = (method: string, input: Record<string, unknown>) => Promise<unknown>;
const channelPost = z.object({ id: key, agentId: key, content: z.string() });
const impact = z.object({
  impactId: z.string(),
  changeId: key,
  targetAgentId: key,
  targetProblemId: key,
  targetIntentGeneration: count,
  matchingReasons: z.array(z.object({ kind: key, source: z.string(), target: z.string() })).min(1),
});
const actor = (ctx: Context, who: string) => {
  if (who === "@workspace") return ctx.policy.hub?.noticeAgent;
  const bindings = ctx.db
    .all<{ config: string }>("SELECT config FROM grants WHERE revoked=0")
    .map((row) => JSON.parse(row.config))
    .filter((g) => g.actor === who && g.hubAgent && g.expires > ctx.now());
  const ids = new Set<string>(bindings.map((g) => g.hubAgent));
  return ids.size === 1 ? [...ids][0] : null;
};
function connect(profile: string, port?: Hub) {
  const bound = access(profile, (ctx) => {
    ctx.require("gateway");
    const policy = ctx.policy.hub;
    const agentId = ctx.grant.hubAgent;
    check(policy && agentId && ctx.policy.features.includes("coordination"), "UNSUPPORTED");
    return { ...policy, agentId, epoch: ctx.epoch, actor: ctx.grant.actor };
  });
  const hub: Hub =
    port ?? createRequire(import.meta.url)("../../plugins/unicomplex-impact/hub.mjs").connectHub(bound.url).hub;
  const authorized = <T>(fn: (ctx: Context) => T) =>
    access(profile, (ctx) => {
      ctx.require("gateway");
      check(ctx.epoch === bound.epoch && ctx.grant.hubAgent === bound.agentId, "REAUTHORIZE");
      return fn(ctx);
    });
  async function invoke(method: string, params: Record<string, unknown> = {}, commandId?: string) {
    const envelope = {
      ...params,
      agentId: bound.agentId,
      workspaceId: bound.workspaceId,
      ...(commandId ? { command: { id: commandId, teamRunId: bound.teamRunId } } : {}),
    };
    authorized(() => true);
    const raw = await hub(method, envelope);
    authorized(() => true);
    return typeof raw === "string" ? JSON.parse(raw) : raw;
  }
  return {
    bound,
    invoke,
    tx: <T>(fn: (ctx: Context) => T, write = true) => authorized((ctx) => withRegistry(ctx, () => fn(ctx), write)),
  };
}

/** Explicit relay for a single authenticated sender. Workspace notices require
 * an independent workspace identity. Nobody can send a teammate's reply. */
export async function relay(profile: string, port?: Hub) {
  const { bound, invoke, tx } = connect(profile, port);
  const announced: string[] = [];
  const stored: string[] = [];
  const unresolved: string[] = [];
  const author = bound.agentId === bound.noticeAgent ? "@workspace" : bound.actor;
  const changes = tx(
    (ctx) =>
      ctx.db.all<Change>(
        "SELECT * FROM r.changes WHERE hub IS NULL AND producer=? AND source!='proposal' ORDER BY seq LIMIT 32",
        author
      ),
    false
  );
  for (const c of changes) {
    const d: Delta = JSON.parse(c.delta);
    const id = "pm-change-" + c.id;
    const report = await invoke(
      "recordWorkChange",
      {
        kind: "contract",
        summary: d.summary,
        contractRefs: [c.family],
        scopes: d.scopes,
        assumptionIds: d.assumptions,
        severity: d.severity,
      },
      id
    );
    check(report.change?.changeId === "chg:" + id && Array.isArray(report.impactIds), "INCOMPLETE");
    const { impacts } = z.object({ impacts: impact.array() }).parse(await invoke("listImpacts"));
    const matches = impacts.filter(
      (i) => i.changeId === report.change.changeId && report.impactIds.includes(i.impactId)
    );
    check(matches.length === report.impactIds.length, "INCOMPLETE");
    tx((ctx) => {
      let complete = true;
      for (const item of matches) {
        const t = ctx.db.one<Task>("SELECT * FROM r.tasks WHERE task=?", item.targetProblemId);
        if (!t?.owner || actor(ctx, t.owner) !== item.targetAgentId || (t.lease && t.lease <= ctx.now())) {
          unresolved.push(item.impactId);
          complete = false;
          continue;
        }
        linkImpact(ctx, c, t, item.impactId, item.targetIntentGeneration, canonical(item.matchingReasons));
      }
      if (complete) ctx.db.run("UPDATE r.changes SET hub=? WHERE id=?", report.change.changeId, c.id);
    });
    announced.push(report.change.changeId);
  }

  type Post = {
    id: string;
    author: string;
    recipient: string;
    task: string;
    kind: string;
    body: string;
    exchange: string;
    request: string | null;
    change: string;
    generation: number;
    owner: string;
  };
  const queue = tx(
    (ctx) =>
      ctx.db.all<Post>(
        "SELECT p.*,e.change,e.generation,e.recipient AS owner FROM r.posts p " +
          "JOIN r.exchanges e ON p.exchange=e.id WHERE p.hub IS NULL AND p.author=? ORDER BY p.position LIMIT 128",
        author
      ),
    false
  );
  for (const post of queue) {
    const route = tx((ctx) => {
      const task = assignment(ctx, post.task);
      const owner = task.owner && actor(ctx, task.owner);
      if (
        !owner ||
        task.owner !== post.owner ||
        task.generation !== post.generation ||
        (task.lease && task.lease <= ctx.now()) ||
        actor(ctx, post.author) !== bound.agentId
      )
        return null;
      if (
        post.request &&
        !ctx.db.one(
          "SELECT 1 FROM r.requests WHERE id=? AND generation=? AND retired=0",
          post.request,
          task.generation
        )
      )
        return null;
      return { owner, recipient: actor(ctx, post.recipient) };
    }, false);
    if (!route?.recipient) {
      unresolved.push(post.id);
      continue;
    }
    const problems = await invoke("listProblems", { status: "in-progress" });
    if (
      !problems.problems?.some(
        (p: { id: string; assignedTo: string }) => p.id === post.task && p.assignedTo === route.owner
      )
    ) {
      unresolved.push(post.id);
      continue;
    }
    const message =
      "[" +
      post.kind +
      "] " +
      post.body +
      "\n" +
      canonical({
        exchange: post.exchange,
        request: post.request,
        change: post.change,
        recipient: route.recipient,
      });
    const commandId = "pm-post-" + post.id;
    const lookup = async () => {
      const channel = await invoke("readChannel", { problemId: post.task });
      check(channel.problemId === post.task, "INCOMPLETE");
      return channelPost
        .array()
        .parse(channel.messages)
        .find((m) => m.id === "msg:" + commandId);
    };
    let saved = await lookup();
    if (!saved) {
      await invoke("postMessage", { problemId: post.task, content: message }, commandId);
      saved = await lookup();
    }
    check(saved && saved.agentId === bound.agentId && saved.content === message, "INCOMPLETE");
    const mid = saved.id;
    tx((ctx) => ctx.db.run("UPDATE r.posts SET hub=? WHERE id=? AND author=?", mid, post.id, author));
    stored.push(mid);
  }
  return { announced, stored, unresolved, hostReceipt: "unknown" };
}

/** Use only the membership-checked public route. No direct WorkspaceCell access. */
export async function importJournal(profile: string, args: unknown, port?: Hub) {
  const p = z.object({ after: count, fence: count, head: count.optional() }).strict().parse(args);
  const { bound, invoke } = connect(profile, port);
  const page = await invoke("readWorkspaceEvents", { after: p.after, limit: 100 });
  const events = z
    .array(z.object({ sequence: count, eventId: key, type: key }))
    .max(100)
    .parse(page.events);
  const sourceEpoch = access(profile, (ctx) => ctx.grant.sourceEpoch);
  return call(profile, {
    schema: version,
    requestId: uid(),
    op: "importPage",
    params: { workspace: bound.workspaceId, sourceEpoch, fence: p.fence, head: p.head, events },
  });
}
