import { z } from "zod";
import { type Binding, Desk, id, identifier, integer, label, requireThat, type Role, stable, uuid } from "./base.js";

const names = id.array().max(64);
const moduleNames = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(96)
  .array()
  .max(64);
const workSpec = z
  .object({
    task: id,
    owner: id.nullable(),
    channel: id.nullable(),
    modules: moduleNames,
    scopes: identifier.array().max(64).default([]),
    assumptions: names.default([]),
    lease: integer.default(0),
  })
  .strict();
const reasonKinds = z.enum(["opened", "declared", "consumed", "output", "decision", "intent"]);
const referenceSpec = z
  .object({
    task: id,
    family: identifier,
    edition: id,
    property: label,
    kind: reasonKinds,
  })
  .strict();
const changeSpec = z
  .object({
    change: id,
    family: identifier.optional(),
    edition: id.optional(),
    property: label.optional(),
    summary: label,
    severity: z.enum(["advisory", "blocking"]).default("advisory"),
    scopes: identifier.array().max(64).default([]),
    assumptions: names.default([]),
    add: names.default([]),
    producerModules: moduleNames.default([]),
  })
  .strict();
type Change = z.infer<typeof changeSpec>;
type ChangeInput = z.input<typeof changeSpec>;
type Responsibility = {
  task: string;
  owner: string | null;
  channel: string | null;
  generation: number;
  modules: string;
  assumptions: string;
  scopes: string;
  lease: number;
};
type Dependency = z.infer<typeof referenceSpec> & { since: number; checked: number; reviewed: number; run: string };
export type Match = {
  task: string;
  owner: string | null;
  channel: string | null;
  generation: number;
  modules: string[];
  route: "local_check" | "unassigned" | "no_channel" | "channel";
  level: "possible" | "confirmed";
  reasons: string[];
};
export type Exchange = {
  id: string;
  changeId: string;
  task: string;
  producer: string;
  recipient: string | null;
  generation: number;
  reasons: string;
  proposed: number;
  opened: number | null;
  decision: string | null;
  route: string;
};
export type Message = {
  id: string;
  exchangeId: string;
  author: string | null;
  recipient: string;
  body: string;
  kind: string;
  parent: string | null;
  request: string | null;
  ack: string | null;
  whenAt: number;
  deadline: number | null;
  position: number;
  modules: string;
  nextAt: number | null;
  active: number;
  hubId: string | null;
};
export type Ping = {
  id: string;
  message: string;
  interval: number;
  due: number;
  dispatched: number | null;
  received: number | null;
  error: string | null;
  recipient: string;
  channel: string;
  exchangeId: string;
};
const parties: Role[] = ["reader", "reporter", "publisher", "coordinator", "host", "verifier"];
const intersects = (x: string, y: string) => x === y || x.startsWith(y + "/") || y.startsWith(x + "/");

export class Reviews {
  readonly d: Desk;
  constructor(desk: Desk) {
    this.d = desk;
  }
  private work(task: string) {
    const row = this.d.one<Responsibility>("SELECT * FROM responsibilities WHERE task=?", task);
    requireThat(row, "UNAVAILABLE");
    return row;
  }
  assign(token: string, key: string, input: z.input<typeof workSpec>) {
    const v = workSpec.parse(input);
    return this.d.command(token, ["coordinator"], "coordination", key, "assign", v, () => {
      const old = this.d.one<Responsibility>("SELECT * FROM responsibilities WHERE task=?", v.task);
      const transfer = old && (old.owner !== v.owner || old.channel !== v.channel || old.modules !== stable(v.modules));
      const generation = (old?.generation ?? 1) + (transfer ? 1 : 0);
      this.d.run(
        `INSERT INTO responsibilities VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(task) DO UPDATE SET
        owner=excluded.owner, generation=excluded.generation, channel=excluded.channel, modules=excluded.modules,
        assumptions=excluded.assumptions, scopes=excluded.scopes, lease=excluded.lease`,
        v.task,
        v.owner,
        generation,
        v.channel,
        stable(v.modules),
        stable(v.assumptions),
        stable(v.scopes),
        v.lease,
      );
      const transferred = [];
      if (transfer) {
        for (const x of this.d.all<Exchange>(
          "SELECT * FROM exchanges WHERE task=? AND generation=?",
          v.task,
          old.generation,
        )) {
          this.d.run("UPDATE messages SET active=0 WHERE exchangeId=?", x.id);
          if (x.decision) continue;
          const change = this.change(x.changeId);
          const match = this.target(x.producer, this.work(v.task), JSON.parse(x.reasons));
          transferred.push(this.exchange(x.producer, change, match));
        }
      }
      return { generation, transferred };
    });
  }
  reference(token: string, key: string, input: z.input<typeof referenceSpec>) {
    const v = referenceSpec.parse(input);
    return this.d.command(
      token,
      ["reporter", "host", "executor", "coordinator"],
      "coordination",
      key,
      "reference",
      v,
      (b) => {
        requireThat(this.work(v.task).owner === b.actor || b.role === "coordinator", "UNAVAILABLE");
        requireThat(v.kind !== "consumed", "UNSUPPORTED"); // only verified loads can say this
        if (v.kind === "opened") requireThat(b.role === "host" || b.role === "executor", "UNAUTHENTICATED");
        if (b.role === "reporter") requireThat(v.kind === "declared", "UNAUTHENTICATED");
        this.bind(v, b.run ?? "");
        return { recorded: true };
      },
    );
  }
  /** Internal, in the enclosing registration/consumption transaction. */
  bind(v: z.infer<typeof referenceSpec>, run: string) {
    const serial = this.d.one<{ serial: number }>("SELECT serial FROM families WHERE id=?", v.family)?.serial ?? 0;
    this.d.run(
      `INSERT INTO dependencies VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
      v.task,
      v.family,
      v.edition,
      v.property,
      v.kind,
      serial,
      serial,
      serial,
      run,
    );
  }
  private target(actor: string, w: Responsibility, reasons: string[]): Match {
    const route = !w.owner ? "unassigned" : w.owner === actor ? "local_check" : !w.channel ? "no_channel" : "channel";
    return {
      task: w.task,
      owner: w.owner,
      channel: w.channel,
      generation: w.generation,
      modules: JSON.parse(w.modules),
      route,
      reasons: [...new Set(reasons)],
      level: reasons.some((r) => /^consumed |^output |^decision /.test(r)) ? "confirmed" : "possible",
    };
  }
  matches(actor: string, c: ChangeInput): Match[] {
    const v = changeSpec.parse(c);
    const work = this.d.all<Responsibility>("SELECT * FROM responsibilities ORDER BY task");
    const refs = this.d.all<Dependency>("SELECT * FROM dependencies");
    const reasons = new Map<string, string[]>();
    const add = (task: string, why: string) => reasons.set(task, [...(reasons.get(task) ?? []), why]);
    for (const w of work) {
      if (v.add.includes(w.task)) add(w.task, "producer added");
      if (w.lease <= this.d.clock()) continue;
      for (const name of v.assumptions) if (JSON.parse(w.assumptions).includes(name)) add(w.task, "assumption " + name);
      for (const path of v.scopes)
        if (JSON.parse(w.scopes).some((s: string) => intersects(s, path))) add(w.task, "scope " + path);
    }
    for (const r of refs) {
      if (r.family !== v.family || (r.kind === "intent" && this.work(r.task).lease <= this.d.clock())) continue;
      add(r.task, `${r.kind} ${r.family}@${r.edition} (${r.property})`);
    }
    // Transitive task output consumers. Bound by the number of distinct tasks.
    for (let last = -1; last !== reasons.size;) {
      last = reasons.size;
      for (const r of refs)
        if (r.family.startsWith("output:") && reasons.has(r.family.slice(7))) {
          add(r.task, `${r.kind} ${r.family}@${r.edition} (${r.property})`);
        }
    }
    return work.filter((w) => reasons.has(w.task)).map((w) => this.target(actor, w, reasons.get(w.task)!));
  }
  preview(token: string, input: ChangeInput) {
    const b = this.d.auth(token, ["publisher", "coordinator"], "coordination");
    return { targets: this.matches(b.actor, input), coverage: "authorized recorded links only" };
  }
  private change(change: string): Change {
    const row = this.d.one<{ spec: string }>("SELECT spec FROM changes WHERE id=?", change);
    requireThat(row, "UNAVAILABLE");
    return JSON.parse(row.spec);
  }
  private message(
    x: Exchange,
    author: string | null,
    recipient: string,
    body: string,
    kind: string,
    modules: string[],
    question: boolean,
    parent?: string,
    reuse?: string,
  ) {
    const now = this.d.clock();
    const { intervalMs, windowMs } = this.d.config;
    const mid = uuid();
    this.d.run(
      `INSERT INTO messages(id,exchangeId,author,recipient,modules,body,kind,parent,request,whenAt,nextAt,deadline,active)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1)`,
      mid,
      x.id,
      author,
      recipient,
      stable(modules),
      body,
      kind,
      parent ?? null,
      question ? mid : (reuse ?? null),
      now,
      question ? now + intervalMs : null,
      question ? now + windowMs : null,
    );
    if (question) this.enqueue(mid, 0, now);
    return mid;
  }
  private enqueue(mid: string, interval: number, now: number) {
    this.d.run(
      "INSERT INTO pings(id,message,interval,due) VALUES (?,?,?,?) ON CONFLICT(message,interval) DO NOTHING",
      uuid(),
      mid,
      interval,
      now,
    );
  }
  private exchange(actor: string, v: Change, match: Match, outreach?: string, proposal = false) {
    const existing = this.d.one<Exchange>(
      "SELECT * FROM exchanges WHERE changeId=? AND task=? AND generation=?",
      v.change,
      match.task,
      match.generation,
    );
    if (existing) return { ...match, exchange: existing.id };
    const exchange = uuid();
    const now = this.d.clock();
    this.d.run(
      "INSERT INTO exchanges VALUES(?,?,?,?,?,?,?,?,?,NULL,?)",
      exchange,
      v.change,
      match.task,
      match.generation,
      actor,
      match.owner,
      stable(match.reasons),
      now,
      outreach && match.route === "channel" ? now : null,
      match.route,
    );
    if (match.route !== "channel") return { ...match, exchange };
    const x = this.d.one<Exchange>("SELECT * FROM exchanges WHERE id=?", exchange)!;
    const workspaceText = `${proposal ? "Proposed" : "Review"} ${v.change} (${match.level} dependency, ${v.severity}). ${v.summary}`;
    const request = this.message(
      x,
      outreach ? actor : null,
      match.owner!,
      outreach ?? workspaceText,
      outreach ? "opening" : "workspace",
      match.modules,
      true,
    );
    return { ...match, exchange, request };
  }
  /** Commit obligations with the recorded change. No external I/O or recipient gate here. */
  record(actor: string, input: ChangeInput, outreach?: string, proposal = false) {
    const v = changeSpec.parse(input);
    if (outreach !== undefined) label.parse(outreach);
    const old = this.d.one<{ actor: string; spec: string; status: string }>(
      "SELECT * FROM changes WHERE id=?",
      v.change,
    );
    if (old) {
      requireThat(old.actor === actor && old.spec === stable(v) && old.status !== "abandoned", "KEY_REUSED");
      if (old.status === "proposed" && !proposal)
        this.d.run("UPDATE changes SET status='published', happened=? WHERE id=?", this.d.clock(), v.change);
    } else {
      this.d.run(
        "INSERT INTO changes VALUES(?,?,?,?,?,?)",
        v.change,
        actor,
        stable(v),
        proposal ? null : this.d.clock(),
        proposal ? this.d.clock() : null,
        proposal ? "proposed" : "published",
      );
    }
    const targets = this.matches(actor, v).map((m) => this.exchange(actor, v, m, outreach, proposal));
    return { change: v.change, targets, coverage: "authorized recorded links only" };
  }
  report(token: string, key: string, input: ChangeInput, outreach?: string, proposal = false) {
    return this.d.command(
      token,
      ["publisher", "coordinator"],
      "coordination",
      key,
      "report",
      { input, outreach, proposal },
      (b) => this.record(b.actor, input, outreach, proposal),
    );
  }
  abandon(token: string, key: string, change: string) {
    return this.d.command(token, ["publisher"], "coordination", key, "abandon", change, (b) => {
      const changed = this.d.run(
        "UPDATE changes SET status='abandoned' WHERE id=? AND actor=? AND status='proposed'",
        change,
        b.actor,
      );
      requireThat(changed.changes, "UNAVAILABLE");
      this.d.run(
        "UPDATE messages SET active=0 WHERE exchangeId IN (SELECT id FROM exchanges WHERE changeId=?)",
        change,
      );
      this.d.run("UPDATE exchanges SET decision='abandoned' WHERE changeId=?", change);
      return { abandoned: change };
    });
  }
  private party(b: Binding, exchange: string) {
    const x = this.d.one<Exchange>("SELECT * FROM exchanges WHERE id=?", id.parse(exchange));
    requireThat(x && (b.actor === x.producer || b.actor === x.recipient || b.role === "coordinator"), "UNAVAILABLE");
    const w = this.work(x.task);
    requireThat(w.generation === x.generation && w.owner === x.recipient, "FENCED");
    return { x, w };
  }
  open(token: string, key: string, exchange: string, body: string) {
    return this.d.command(token, parties, "coordination", key, "open", { exchange, body }, (b) => {
      const { x, w } = this.party(b, exchange);
      requireThat(x.producer === b.actor && x.route === "channel" && x.recipient && x.opened === null, "UNAVAILABLE");
      const notice = this.d.one<Message>(
        "SELECT * FROM messages WHERE exchangeId=? AND active=1 ORDER BY position LIMIT 1",
        x.id,
      );
      requireThat(notice, "UNAVAILABLE");
      const message = this.message(
        x,
        b.actor,
        x.recipient,
        label.parse(body),
        "opening",
        JSON.parse(w.modules),
        false,
        notice.id,
        notice.id,
      );
      this.d.run("UPDATE exchanges SET opened=? WHERE id=?", this.d.clock(), x.id);
      return { message, request: notice.id };
    });
  }
  reply(
    token: string,
    key: string,
    input: {
      request: string;
      body: string;
      ask?: boolean;
      disposition?: "seen" | "not_applicable" | "disagree" | "propose" | "verified";
    },
  ) {
    const v = z
      .object({
        request: id,
        body: label,
        ask: z.boolean().optional(),
        disposition: z.enum(["seen", "not_applicable", "disagree", "propose", "verified"]).default("seen"),
      })
      .strict()
      .parse(input);
    return this.d.command(token, parties, "coordination", key, "reply", v, (b) => {
      const m = this.d.one<Message>("SELECT * FROM messages WHERE id=? AND active=1", v.request);
      requireThat(m && m.recipient === b.actor && m.request === m.id, "UNAVAILABLE");
      const { x, w } = this.party(b, m.exchangeId);
      const to = b.actor === x.producer ? x.recipient! : x.producer;
      const modules = to === x.producer ? this.change(x.changeId).producerModules : JSON.parse(w.modules);
      const message = this.message(x, b.actor, to, v.body, v.disposition, modules, v.ask === true, m.id);
      if (!m.ack) this.d.run("UPDATE messages SET ack=?, nextAt=NULL WHERE id=?", message, m.id);
      // A substantive answer is observable. It does not approve an artifact or acknowledge a Hub impact.
      if (!v.ask && v.disposition === "not_applicable" && b.actor === x.recipient) {
        this.d.run("UPDATE exchanges SET decision=? WHERE id=?", v.disposition, x.id);
      }
      return { message, acknowledged: m.id };
    });
  }
  question(token: string, key: string, exchange: string, body: string) {
    return this.d.command(token, parties, "coordination", key, "question", { exchange, body }, (b) => {
      const { x, w } = this.party(b, exchange);
      requireThat(x.route === "channel" && [x.producer, x.recipient].includes(b.actor), "UNAVAILABLE");
      const to = b.actor === x.producer ? x.recipient! : x.producer;
      const modules = to === x.producer ? this.change(x.changeId).producerModules : JSON.parse(w.modules);
      this.d.run("UPDATE exchanges SET decision=NULL WHERE id=?", x.id);
      this.d.run("DELETE FROM terms WHERE exchangeId=?", x.id);
      return { request: this.message(x, b.actor, to, label.parse(body), "question", modules, true) };
    });
  }
  settle(token: string, key: string, exchange: string, terms: string, evidence: string, ruling = false) {
    label.parse(terms);
    id.parse(evidence);
    z.boolean().parse(ruling);
    return this.d.command(token, parties, "coordination", key, "settle", { exchange, terms, evidence, ruling }, (b) => {
      const { x, w } = this.party(b, exchange);
      requireThat(ruling ? b.role === "coordinator" : [x.producer, x.recipient].includes(b.actor), "UNAUTHENTICATED");
      const to = b.actor === x.producer ? x.recipient : x.producer;
      if (to) this.message(x, b.actor, to, terms, ruling ? "ruling" : "confirmation", JSON.parse(w.modules), false);
      this.d.run(
        "INSERT INTO terms VALUES(?,?,?,?) ON CONFLICT(exchangeId,actor) DO UPDATE SET body=excluded.body,evidence=excluded.evidence",
        exchange,
        b.actor,
        terms,
        evidence,
      );
      const same = this.d.one("SELECT 1 FROM terms WHERE exchangeId=? AND actor=? AND body=?", exchange, to, terms);
      const decision = ruling ? "ruling" : same ? "agreed" : null;
      this.d.run("UPDATE exchanges SET decision=? WHERE id=?", decision, exchange);
      return { exchange, decision };
    });
  }
  channel(token: string, exchange: string) {
    return this.d.tx(() => {
      const b = this.d.auth(token, parties, "coordination");
      const { x, w } = this.party(b, exchange);
      const change = this.d.one<{ happened: number | null; status: string }>(
        "SELECT * FROM changes WHERE id=?",
        x.changeId,
      )!;
      const messages = this.d.all<Message>("SELECT * FROM messages WHERE exchangeId=? ORDER BY position", x.id);
      const pings = this.d.all(
        `SELECT p.id,p.message,p.interval,p.due,p.dispatched,p.received,p.error
        FROM pings p JOIN messages m ON p.message=m.id WHERE m.exchangeId=? ORDER BY p.due,p.id`,
        x.id,
      );
      return {
        exchange: x,
        channel: w.channel,
        change: this.change(x.changeId),
        status: change.status,
        pings,
        outreachMs: x.opened === null || change.happened === null ? null : x.opened - change.happened,
        messages: messages.map(({ position: _, ...m }) => ({
          ...m,
          timedOut: m.deadline !== null && this.d.clock() >= m.deadline && !m.ack,
        })),
      };
    });
  }
  inbox(token: string) {
    const b = this.d.auth(token, parties, "coordination");
    return this.d.all<Exchange>(
      `SELECT x.* FROM exchanges x JOIN responsibilities r ON r.task=x.task AND x.generation=r.generation
      WHERE x.recipient=? OR x.producer=? OR ?='coordinator' ORDER BY x.proposed DESC, x.id`,
      b.actor,
      b.actor,
      b.role,
    );
  }
  /** Delivery adapter. Recheck before each attempt, keep a failed send retryable, skip missed intervals. */
  async pump(token: string, send: (ping: Ping) => Promise<void>) {
    const ids = this.d.tx(() => {
      const b = this.d.auth(token, ["coordinator", "host"], "coordination");
      const now = this.d.clock();
      const { intervalMs } = this.d.config;
      const due = this.d.all<Message>(
        `SELECT * FROM messages WHERE active=1 AND ack IS NULL AND nextAt<=?
        AND deadline>? AND (?='coordinator' OR recipient=?)`,
        now,
        now,
        b.role,
        b.actor,
      );
      for (const m of due) {
        const interval = Math.floor((now - m.whenAt) / intervalMs);
        this.enqueue(m.id, interval, now);
        this.d.run("UPDATE messages SET nextAt=? WHERE id=?", m.whenAt + (interval + 1) * intervalMs, m.id);
      }
      return this.d.all<{ id: string }>(
        `SELECT p.id FROM pings p JOIN messages m ON p.message=m.id
        WHERE p.dispatched IS NULL AND m.active=1 AND m.ack IS NULL AND m.deadline>? AND COALESCE(p.reserved,0)<=?
        AND p.interval=(SELECT MAX(interval) FROM pings WHERE message=m.id)
        AND (?='coordinator' OR m.recipient=?) ORDER BY p.due LIMIT 128`,
        now,
        now,
        b.role,
        b.actor,
      );
    });
    const attempts = [];
    for (const { id: pingId } of ids) {
      const ping = this.d.tx(() => {
        const b = this.d.auth(token, ["coordinator", "host"], "coordination");
        const p = this.d.one<Ping>(
          `SELECT p.*,m.recipient,r.channel,x.id AS exchangeId FROM pings p
          JOIN messages m ON p.message=m.id JOIN exchanges x ON x.id=m.exchangeId
          JOIN responsibilities r ON r.task=x.task AND x.generation=r.generation WHERE p.id=?
          AND p.dispatched IS NULL AND COALESCE(p.reserved,0)<=? AND m.active=1 AND m.ack IS NULL AND m.deadline>?
          AND p.interval=(SELECT MAX(interval) FROM pings WHERE message=m.id)
          AND (?='coordinator' OR m.recipient=?)`,
          pingId,
          this.d.clock(),
          this.d.clock(),
          b.role,
          b.actor,
        );
        if (p) this.d.run("UPDATE pings SET reserved=?, error=NULL WHERE id=?", this.d.clock() + 5000, pingId);
        return p;
      });
      if (!ping) continue;
      try {
        await send(ping);
        this.d.run("UPDATE pings SET dispatched=?,reserved=NULL WHERE id=?", this.d.clock(), pingId);
        attempts.push({ pingId, dispatched: true });
      } catch {
        this.d.run("UPDATE pings SET reserved=NULL,error='transport' WHERE id=? AND received IS NULL", pingId);
        attempts.push({ pingId, dispatched: false });
      }
    }
    return attempts;
  }
  received(token: string, key: string, pingId: string) {
    return this.d.command(token, ["host"], "coordination", key, "received", pingId, (b) => {
      const r = this.d.run(
        `UPDATE pings SET received=COALESCE(received,?) WHERE id=? AND dispatched IS NOT NULL
        AND message IN (SELECT id FROM messages WHERE recipient=? AND active=1)`,
        this.d.clock(),
        pingId,
        b.actor,
      );
      requireThat(r.changes, "UNAVAILABLE");
      return { pingId };
    });
  }
}
