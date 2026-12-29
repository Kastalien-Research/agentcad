import { z } from "zod";
import { Desk, id, integer, opaque, requireThat, stable, uuid } from "./base.js";
import { observed, type View } from "./events.js";
import { Reviews, type Message, type Ping } from "./review.js";
import { Archive } from "./vault.js";

/** Use the public Hub SDK. No direct cell transport or assumption that a
 * workspace member can publish project history. */
export type Hub = (method: string, args: Record<string, unknown>) => Promise<unknown>;
const route = z.object({ workspaceId: id, teamRunId: id }).strict();
const coordination = z.object({ backend: z.literal("celld") });
const channel = z.object({
  problemId: id,
  messages: z.array(z.object({ id: id, agentId: id, content: z.string() })),
  coordination,
});
const result = z.object({ message: z.object({ id: id }), coordination });
const work = z.object({ problems: z.array(z.object({ id: id, assignedTo: id.optional() })), coordination });
const change = z.object({ change: z.object({ changeId: id }), impactIds: z.string().array(), coordination });
const impacts = z.object({
  impacts: z.array(
    z.object({
      impactId: z.string(),
      changeId: id,
      targetProblemId: id,
      targetAgentId: id,
      targetIntentGeneration: integer,
      matchingReasons: z.unknown().array(),
    }),
  ),
  coordination,
});

/** One instance per out-of-band actor binding. Local messages remain pending
 * on transport failure. A successful remote post still requires readback. */
export class HubBridge {
  readonly d: Desk;
  readonly hub: Hub;
  readonly route: z.infer<typeof route>;
  readonly reviews: Reviews;
  constructor(d: Desk, hub: Hub, binding: z.infer<typeof route>) {
    this.d = d;
    this.hub = hub;
    this.route = route.parse(binding);
    this.reviews = new Reviews(d);
  }
  private call(token: string, method: string, params: Record<string, unknown>, command?: string) {
    const b = this.d.auth(token, ["reader", "reporter", "host", "publisher", "coordinator"], "coordination");
    return this.hub(method, {
      ...params,
      agentId: b.actor,
      workspaceId: this.route.workspaceId,
      ...(command ? { command: { id: "uc-" + command, teamRunId: this.route.teamRunId } } : {}),
    });
  }
  async report(token: string, changeId: string) {
    const actor = this.d.auth(token, ["publisher", "coordinator"], "coordination").actor;
    const c = this.d.one<{ spec: string }>(
      "SELECT spec FROM changes WHERE id=? AND actor=? AND status='published'",
      changeId,
      actor,
    );
    requireThat(c, "UNAVAILABLE");
    const v = JSON.parse(c.spec);
    const key = opaque(this.d.config.secret, [this.route, changeId]);
    const report = change.parse(
      await this.call(
        token,
        "recordWorkChange",
        {
          kind: "external_reference",
          summary: v.summary,
          scopes: v.scopes,
          contractRefs: v.family ? [v.family] : [],
          assumptionIds: v.assumptions,
          severity: v.severity,
        },
        key,
      ),
    );
    const list = impacts.parse(await this.call(token, "listImpacts", {}));
    const matches = list.impacts.filter(
      (i) => i.changeId === report.change.changeId && report.impactIds.includes(i.impactId),
    );
    requireThat(matches.length === report.impactIds.length, "INCOMPLETE");
    this.d.auth(token, ["publisher", "coordinator"], "coordination");
    this.d.run("INSERT INTO bridge VALUES(?,?,?) ON CONFLICT DO NOTHING", key, changeId, stable({ report, matches }));
    return { changeId: report.change.changeId, matches };
  }
  async flush(token: string, exchange: string) {
    const b = this.d.auth(token, ["reader", "reporter", "host", "publisher", "coordinator"], "coordination");
    const output = [];
    const local = this.reviews.channel(token, exchange);
    const problemId = local.channel;
    requireThat(problemId && local.exchange.route === "channel", "UNAVAILABLE");
    for (const m of local.messages) {
      if (!m.active || m.hubId || !(m.author === b.actor || (m.author === null && b.role === "coordinator"))) continue;
      const assigned = work.parse(await this.call(token, "listProblems", {})).problems.find((p) => p.id === problemId);
      requireThat(assigned?.assignedTo === local.exchange.recipient, "FENCED");
      const wire = stable({
        format: "uc.exchange/1",
        exchange,
        change: local.exchange.changeId,
        author: m.author ?? "workspace",
        generation: local.exchange.generation,
        to: m.recipient,
        request: m.request,
        parent: m.parent,
        kind: m.kind,
        message: m.id,
        text: m.body,
      });
      const find = async () => {
        const read = channel.parse(await this.call(token, "readChannel", { problemId }));
        requireThat(read.problemId === problemId, "UNAVAILABLE");
        return read.messages.find(
          (msg) => msg.agentId === b.actor && msg.content === wire && msg.id === "msg:uc-" + m.id,
        );
      };
      let saved = await find();
      if (!saved) {
        this.reviews.channel(token, exchange);
        const posted = result.parse(await this.call(token, "postMessage", { problemId, content: wire }, m.id));
        saved = await find();
        requireThat(saved?.id === posted.message.id, "INCOMPLETE");
      }
      this.reviews.channel(token, exchange);
      this.d.run("UPDATE messages SET hubId=? WHERE id=? AND active=1", saved.id, m.id);
      output.push({ message: m.id, hubId: saved.id, problemId });
    }
    return output;
  }
  async read(token: string, exchange: string) {
    const local = this.reviews.channel(token, exchange);
    requireThat(local.channel, "UNAVAILABLE");
    const read = channel.parse(await this.call(token, "readChannel", { problemId: local.channel }));
    this.reviews.channel(token, exchange);
    return local.messages.flatMap((m) =>
      read.messages.filter((saved) => saved.id === m.hubId && (!m.author || saved.agentId === m.author)),
    );
  }
}

const eventTypes = [
  "workspace_created",
  "workspace_joined",
  "problem_created",
  "problem_claimed",
  "problem_status_changed",
  "message_posted",
  "work_intent_declared",
  "work_change_recorded",
  "impact_detected",
  "impact_acknowledged",
] as const;
const pageSchema = z.object({
  events: z
    .array(
      z
        .object({
          sequence: integer.positive(),
          eventId: z.string().min(1),
          type: z.enum(eventTypes),
          data: z.record(z.unknown()),
        })
        .passthrough(),
    )
    .max(100),
  coordination,
});
type Feed = {
  workspace: string;
  epoch: string;
  startAfter: number;
  after: number;
  fence: number;
  sid: string;
  until: number;
};

/** Single pre-approved full feed. No text projection, no hidden channel filter
 * that would leak a count. A narrower population needs a source-issued feed. */
export class FeedImporter {
  readonly archive: Archive;
  readonly hub: Hub;
  readonly which: View;
  constructor(archive: Archive, hub: Hub, which: View) {
    this.archive = archive;
    this.hub = hub;
    this.which = which;
  }
  claim(token: string, workspace: string, epoch: string, startAfter: number) {
    id.parse(workspace);
    id.parse(epoch);
    integer.parse(startAfter);
    return this.archive.access(token, this.which, ["importer"], ["imports"], (v) => {
      const old = v.d.one<Feed>("SELECT * FROM v.feeds WHERE workspace=?", workspace);
      if (old)
        requireThat(
          old.epoch === epoch && old.startAfter === startAfter && (old.sid === v.b.sid || old.until <= v.d.clock()),
          "FENCED",
        );
      const fence = (old?.fence ?? 0) + 1;
      v.d.run(
        `INSERT INTO v.feeds VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(workspace) DO UPDATE SET
        fence=excluded.fence, sid=excluded.sid, until=excluded.until`,
        workspace,
        epoch,
        startAfter,
        startAfter,
        fence,
        "readWorkspaceEvents",
        v.b.sid,
        v.d.clock() + 30_000,
      );
      return { workspace, fence, epoch };
    });
  }
  async pull(token: string, lease: { workspace: string; fence: number; epoch: string }, head?: number) {
    const { workspace, epoch, fence } = lease;
    const context = this.archive.access(token, this.which, ["importer"], ["imports"], (v) => {
      const feed = v.d.one<Feed>("SELECT * FROM v.feeds WHERE workspace=?", workspace);
      requireThat(
        feed && feed.sid === v.b.sid && feed.fence === fence && feed.epoch === epoch && feed.until > v.d.clock(),
        "FENCED",
      );
      return { workspaceId: workspace, agentId: v.b.actor, after: feed.after, limit: 100 };
    });
    const page = pageSchema.parse(await this.hub("readWorkspaceEvents", context));
    return this.archive.access(
      token,
      this.which,
      ["importer"],
      this.which === "project" ? ["imports", "capture", "publish"] : ["imports", "capture"],
      (v) => {
        const feed = v.d.one<Feed>("SELECT * FROM v.feeds WHERE workspace=?", workspace);
        requireThat(
          feed && feed.sid === v.b.sid && feed.fence === fence && feed.epoch === epoch && feed.until > v.d.clock(),
          "FENCED",
        );
        if (head !== undefined) requireThat(integer.parse(head) >= feed.after, "RESYNC");
        let after = feed.after;
        let previous = 0;
        for (const e of page.events) {
          const hash = opaque(v.d.config.secret, e);
          requireThat(e.sequence > previous && (!previous || e.sequence === previous + 1), "RESYNC");
          previous = e.sequence;
          if (e.sequence <= after) {
            const stored = v.d.one<{ fingerprint: string }>(
              "SELECT fingerprint FROM v.journal WHERE workspace=? AND seq=?",
              workspace,
              e.sequence,
            );
            requireThat(stored?.fingerprint === hash, "RESYNC");
            continue;
          }
          requireThat(e.sequence === after + 1 && (head === undefined || e.sequence <= head), "RESYNC");
          const event = opaque(v.d.config.secret, [workspace, epoch, e.sequence, e.eventId]);
          const kind = e.type === "message_posted" ? "post" : e.type.startsWith("impact_") ? "impact" : "assignment";
          v.append(observed.parse({ kind, nonce: event, native: event, tool: e.type }), false);
          v.d.run("INSERT INTO v.journal VALUES(?,?,?)", workspace, e.sequence, hash);
          after = e.sequence;
        }
        requireThat(page.events.length || head === undefined || after === head, "RESYNC");
        v.d.run("UPDATE v.feeds SET after=? WHERE workspace=?", after, workspace);
        return { after, bound: head === after ? "at supplied head" : "open" };
      },
    );
  }
}

/** Cooperating host service. A request is durably queued in the publication
 * transaction, then offered without awaiting a scan or a recipient. */
export class Delivery {
  readonly reviews: Reviews;
  readonly coordinator: string;
  readonly send: (p: Ping) => Promise<void>;
  constructor(reviews: Reviews, coordinator: string, send: (p: Ping) => Promise<void>) {
    this.reviews = reviews;
    this.coordinator = coordinator;
    this.send = send;
  }
  async dispatch<T>(operation: () => T) {
    const result = operation();
    const attempts = await this.reviews.pump(this.coordinator, this.send);
    return { result, attempts };
  }
  async tick() {
    return this.reviews.pump(this.coordinator, this.send);
  }
}
