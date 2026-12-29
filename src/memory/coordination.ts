import { z } from "zod";
import { canonical, check, distinct, id, int, label, sha, uid } from "./common.js";
import type { Context } from "./control.js";

export type Work = {
  work: string;
  owner: string | null;
  generation: number;
  modules: string;
  channel: string;
  active: number;
  uses_json: string;
};
export type Exchange = {
  id: string;
  change_id: string;
  work: string;
  generation: number;
  producer: string;
  recipient: string | null;
  reasons: string;
  publication: number | null;
  contact: number | null;
  outcome: string | null;
};
type Message = {
  id: string;
  work: string;
  exchange_id: string;
  generation: number;
  sender: string;
  recipient: string;
  body: string;
  issued: number;
  ask: number;
  deadline: number;
  interval_ms: number;
  last_slot: number;
  acked: number | null;
  parent: string | null;
  disposition: string | null;
};

const note = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .refine((s) => !s.includes("\0") && !/ucmem:\/\//i.test(s));
const assignment = z
  .object({
    work: id,
    owner: id.nullable(),
    generation: int,
    modules: z.array(id).max(128),
    channel: id,
    uses: z.array(id).max(128).default([]),
  })
  .strict();
const xref = z
  .object({
    work: id,
    generation: int,
    family: id,
    edition: id.optional(),
    property: label,
    basis: z.enum(["opened", "declared", "intent", "assumption", "retained"]),
    until: int.optional(),
    evidence: id.optional(),
  })
  .strict();
const ask = z
  .object({
    work: id,
    generation: int,
    change: id,
    body: note,
    sourceModules: z.array(id).max(128).default([]),
  })
  .strict();
const reply = z
  .object({
    request: id,
    kind: z.enum(["seen", "not_applicable", "answer", "counterproposal", "dispute", "agree"]),
    body: note,
    question: note.optional(),
  })
  .strict();
export const workOf = (c: Context, work: string) =>
  c.need<Work>("SELECT * FROM works WHERE work=? AND active=1", work);
export function requireCurrent(c: Context, work: string, generation: number) {
  const w = workOf(c, work);
  check(w.generation === generation, "FENCED");
  return w;
}
export function requireOwner(c: Context, work: string, generation: number) {
  const w = requireCurrent(c, work, generation);
  check(w.owner === c.user.principal && (!c.user.task || work === c.user.task), "UNAVAILABLE");
  return w;
}

function enqueue(c: Context, msg: Message, slot: number) {
  c.run(
    "INSERT INTO signals VALUES (?,?,?,?,?,'queued',NULL,NULL) ON CONFLICT(message,slot) DO NOTHING",
    uid(),
    msg.id,
    msg.recipient,
    slot,
    c.clock(),
  );
  c.run("UPDATE messages SET last_slot=? WHERE id=?", slot, msg.id);
}

export function schedule(c: Context) {
  const now = c.clock();
  const pending = c.all<Message>(
    `SELECT m.* FROM messages m JOIN works w USING(work,generation)
    WHERE active=1 AND ask=1 AND acked IS NULL AND deadline>=? AND issued+interval_ms*(last_slot+1)<=?`,
    now,
    now,
  );
  // Missed intervals coalesce. Retry the same transport ID for a lost delivery.
  for (const m of pending) enqueue(c, m, Math.floor((now - m.issued) / m.interval_ms));
}

function send(
  c: Context,
  x: Exchange,
  sender: string,
  recipient: string,
  modules: string,
  text: string,
  question: boolean,
  parent?: string,
) {
  const when = c.clock();
  const key = uid();
  c.run(
    `INSERT INTO messages(id,exchange_id,work,generation,sender,recipient,modules,body,issued,parent,ask,interval_ms,deadline,last_slot)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,-1)`,
    key,
    x.id,
    x.work,
    x.generation,
    sender,
    recipient,
    modules,
    note.parse(text),
    when,
    parent ?? null,
    Number(question),
    c.policy.intervalMs,
    when + c.policy.windowMs,
  );
  // A response has one wake and no reminder chain.
  enqueue(c, c.need<Message>("SELECT * FROM messages WHERE id=?", key), 0);
  if (c.user.workspace) {
    const work = workOf(c, x.work);
    const command = "post-" + key;
    c.run(
      "INSERT INTO hub_queue VALUES (?,?,?,?,NULL,?,?)",
      command,
      "postMessage",
      sender,
      canonical({ problemId: work.channel, content: text, command: { id: command } }),
      key,
      c.user.workspace,
    );
  }
  return key;
}

export function openExchange(
  c: Context,
  w: Work,
  change: string,
  producer: string,
  reasons: string[],
  published: number | null,
  body?: string,
  sourceModules: string[] = [],
) {
  const old = c.one<Exchange>(
    "SELECT * FROM exchanges WHERE work=? AND generation=? AND change_id=?",
    w.work,
    w.generation,
    change,
  );
  const x: Exchange = old ?? {
    id: uid(),
    change_id: change,
    work: w.work,
    generation: w.generation,
    producer,
    recipient: w.owner,
    reasons: canonical(reasons),
    publication: published,
    contact: null,
    outcome: null,
  };
  check(x.producer === producer, "UNAVAILABLE");
  if (!old) {
    c.run(
      "INSERT INTO exchanges VALUES (?,?,?,?,?,?,?,?,?,?)",
      x.id,
      change,
      w.work,
      w.generation,
      producer,
      w.owner,
      x.reasons,
      published,
      null,
      null,
    );
    c.log("exchange", { exchange: x.id, sourceModules });
  } else if (published !== null && x.publication === null) {
    c.run("UPDATE exchanges SET publication=?,reasons=? WHERE id=?", published, canonical(reasons), x.id);
  }
  const first = c.one<Message>(
    "SELECT * FROM messages WHERE exchange_id=? AND ask=1 ORDER BY seq LIMIT 1",
    x.id,
  );
  let request = first?.id;
  if (w.owner && (!first || (body && x.contact === null))) {
    const content =
      body ??
      "Workspace notice for " +
        change +
        " in " +
        w.work +
        ". " +
        reasons.join(". ") +
        ". Check applicability and reply here.";
    const msg = send(
      c,
      x,
      body ? producer : "workspace",
      w.owner,
      w.modules,
      content.slice(0, 4096),
      !first,
      first?.id,
    );
    request ??= msg;
    if (body) c.run("UPDATE exchanges SET contact=? WHERE id=?", c.clock(), x.id);
  }
  return {
    exchange: x.id,
    request,
    work: w.work,
    generation: w.generation,
    owner: w.owner,
    channel: w.channel,
    reasons,
    route: w.owner ? (w.owner === producer ? "local_check" : "queued") : "unassigned",
    followUp: "contact",
  };
}

export function assign(c: Context, input: z.input<typeof assignment>) {
  c.require("owner");
  const a = assignment.parse(input);
  const prior = c.one<Work>("SELECT * FROM works WHERE work=?", a.work);
  check((prior?.generation ?? 0) === a.generation, "FENCED");
  const next = a.generation + 1;
  c.run(
    `INSERT INTO works VALUES (?,?,?,?,?,1,?) ON CONFLICT(work) DO UPDATE SET owner=excluded.owner,
    generation=excluded.generation,modules=excluded.modules,channel=excluded.channel,uses_json=excluded.uses_json`,
    a.work,
    a.owner,
    next,
    canonical(distinct(a.modules)),
    a.channel,
    canonical(a.uses),
  );
  if (prior) {
    c.run(
      "UPDATE signals SET status='retired' WHERE message IN (SELECT id FROM messages WHERE work=? AND generation=?) AND seen IS NULL",
      a.work,
      a.generation,
    );
    // A scan is not acceptance. Outstanding source revisions must still
    // appear for the successor, including holes before later dispositions.
    c.run(
      `INSERT INTO source_reviews SELECT work,family,serial,?,disposition FROM source_reviews
      WHERE work=? AND generation=?`,
      next,
      a.work,
      a.generation,
    );
    const w = workOf(c, a.work);
    const outstanding = c.all<Exchange>(
      "SELECT * FROM exchanges WHERE work=? AND generation=? AND outcome IS NULL",
      a.work,
      a.generation,
    );
    for (const x of outstanding) {
      const old = c.one<Message>(
        "SELECT * FROM messages WHERE exchange_id=? AND ask=1 ORDER BY seq LIMIT 1",
        x.id,
      );
      const reasons: string[] = JSON.parse(x.reasons);
      if (old)
        reasons.push("Prior request from " + old.sender + " (" + old.id + "): " + old.body.slice(0, 2048));
      openExchange(c, w, x.change_id, x.producer, reasons, x.publication);
    }
  }
  c.log("assignment", { ...a, generation: next });
  return { generation: next };
}

export function depend(c: Context, input: z.input<typeof xref>) {
  c.require("coordinate");
  const x = xref.parse(input);
  requireOwner(c, x.work, x.generation);
  if (x.basis === "intent") check(x.until && x.until > c.clock());
  if (x.edition) c.need("SELECT edition FROM editions WHERE family=? AND edition=?", x.family, x.edition);
  c.run(
    `INSERT INTO dependencies VALUES (?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET until_ms=excluded.until_ms,evidence=excluded.evidence`,
    x.work,
    x.family,
    x.edition ?? "",
    x.property,
    x.basis,
    x.until ?? null,
    x.evidence ?? null,
  );
  return { dependency: c.log("xref", x) };
}

export function affected(c: Context, families: string[], extras: string[] = []) {
  const works = c.all<Work>("SELECT * FROM works WHERE active=1 ORDER BY work");
  const selected = new Map<string, string[]>();
  const deps = c.all<{ family: string; edition: string; work: string; property: string; basis: string }>(
    "SELECT * FROM dependencies WHERE until_ms IS NULL OR until_ms>? ORDER BY work,basis,property",
    c.clock(),
  );
  for (const d of deps)
    if (families.includes(d.family)) {
      const reason =
        (d.basis === "consumed" ? "confirmed" : "possible") +
        " " +
        d.basis +
        " " +
        d.family +
        (d.edition ? "@" + d.edition : "") +
        " " +
        d.property;
      selected.set(d.work, distinct([...(selected.get(d.work) ?? []), reason]));
    }
  for (const w of extras) selected.set(w, [...(selected.get(w) ?? []), "possible producer addition"]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const w of works) {
      const upstream = (JSON.parse(w.uses_json) as string[]).filter((u) => selected.has(u));
      if (upstream.length && !selected.has(w.work)) {
        selected.set(
          w.work,
          upstream.map((u) => "possible indirect reliance on " + u),
        );
        changed = true;
      }
    }
  }
  return works.filter((w) => selected.has(w.work)).map((w) => ({ w, reasons: selected.get(w.work)! }));
}

export function request(c: Context, input: z.input<typeof ask>) {
  c.require("coordinate");
  const a = ask.parse(input);
  // A generic direct request cannot claim a publisher's change ID.
  return openExchange(
    c,
    requireCurrent(c, a.work, a.generation),
    "question-" + sha(canonical([c.user.principal, a.change])),
    c.user.principal,
    ["direct question"],
    null,
    a.body,
    a.sourceModules,
  );
}

function exchange(c: Context, key: string) {
  const x = c.need<Exchange>("SELECT * FROM exchanges WHERE id=?", id.parse(key));
  requireCurrent(c, x.work, x.generation);
  check([x.producer, x.recipient].includes(c.user.principal), "UNAVAILABLE");
  return x;
}
export function contact(c: Context, key: string, body: string) {
  c.require("coordinate");
  const x = exchange(c, key);
  check(x.producer === c.user.principal && x.contact === null, "FENCED");
  return openExchange(
    c,
    workOf(c, x.work),
    x.change_id,
    x.producer,
    JSON.parse(x.reasons),
    x.publication,
    note.parse(body),
  );
}

export function respond(c: Context, input: z.input<typeof reply>) {
  c.require("coordinate");
  const r = reply.parse(input);
  const m = c.need<Message>(
    "SELECT * FROM messages WHERE id=? AND ask=1 AND recipient=?",
    r.request,
    c.user.principal,
  );
  const x = exchange(c, m.exchange_id);
  check(m.acked === null, "FENCED");
  const target = m.recipient === x.recipient ? x.producer : x.recipient;
  check(target, "UNAVAILABLE");
  const route = c.need<{ data: string }>(
    "SELECT data FROM history WHERE kind='exchange' AND json_extract(data,'$.exchange')=?",
    x.id,
  );
  const modules =
    target === x.recipient ? workOf(c, x.work).modules : canonical(JSON.parse(route.data).sourceModules);
  c.run("UPDATE messages SET acked=?,disposition=? WHERE id=?", c.clock(), r.kind, m.id);
  c.run("UPDATE signals SET status='cancelled' WHERE message=? AND seen IS NULL", m.id);
  const answer = send(c, x, c.user.principal, target, modules, r.body, false, m.id);
  const question = r.question
    ? send(c, x, c.user.principal, target, modules, r.question, true, answer)
    : null;
  c.log("response", { request: m.id, answer, kind: r.kind, question });
  return { answer, question, impactDisposition: null, action: "unknown" };
}

// Channel evidence of agreement is separate from action, impact disposition
// and acceptance. A reply's wording cannot set any of these facts.
function discuss(c: Context, op: string, p: Record<string, unknown>) {
  const key = id.parse(p.exchange);
  const body = note.parse(p.body);
  const ruling = op === "rule";
  const x = ruling ? c.need<Exchange>("SELECT * FROM exchanges WHERE id=?", key) : exchange(c, key);
  const work = requireCurrent(c, x.work, x.generation);
  check(x.outcome === null && x.recipient, "FENCED");
  if (ruling) {
    c.require("owner");
    const outcome = c.log("ruling", { exchange: key, body });
    c.run("UPDATE exchanges SET outcome=? WHERE id=?", outcome, key);
    for (const agent of distinct([x.producer, x.recipient]))
      send(c, x, "workspace", agent, "[]", "Owner ruling — " + body.slice(0, 4000), false);
    return { outcome, action: "unknown" };
  }
  const target = c.user.principal === x.recipient ? x.producer : x.recipient;
  const msg = send(c, x, c.user.principal, target, work.modules, body, false);
  if (op === "escalate") return { post: msg, escalation: c.log("needs_owner", { exchange: key, body }) };
  if (op === "followup") return { post: msg };
  check(x.producer !== x.recipient, "INVALID");
  c.run(
    "INSERT INTO dispositions VALUES(?,?,?) ON CONFLICT DO UPDATE SET terms=excluded.terms",
    key,
    c.user.principal,
    body,
  );
  const peer = c.one(
    "SELECT 1 FROM dispositions WHERE exchange_id=? AND actor=? AND terms=?",
    key,
    target,
    body,
  );
  if (!peer) return { post: msg, agreed: false };
  const outcome = c.log("agreed", { exchange: key, body });
  c.run("UPDATE exchanges SET outcome=? WHERE id=?", outcome, key);
  return { post: msg, agreed: true, outcome, action: "unknown" };
}

export function inbox(c: Context) {
  c.require("coordinate");
  schedule(c);
  return c.all(
    `SELECT m.*,w.channel,CASE WHEN ask=0 THEN 'notice' WHEN acked IS NOT NULL THEN 'acknowledged'
    WHEN deadline < ? THEN 'unacknowledged' ELSE 'pending' END AS status
    FROM messages m JOIN works w USING(work,generation)
    WHERE active=1 AND m.recipient=? ORDER BY m.seq`,
    c.clock(),
    c.user.principal,
  );
}

export function thread(c: Context, key: string) {
  c.require("coordinate");
  const x = exchange(c, key);
  return {
    exchange: x,
    contactLatencyMs: x.publication === null || x.contact === null ? null : x.contact - x.publication,
    posts: c.all("SELECT * FROM messages WHERE exchange_id=? ORDER BY seq", x.id),
    signals: c.all(
      "SELECT s.* FROM signals s JOIN messages m ON m.id=s.message WHERE exchange_id=? ORDER BY m.seq,s.slot",
      x.id,
    ),
  };
}
export function obligations(c: Context) {
  c.require("coordinate", "owner");
  const admin = c.user.roles.includes("owner");
  return c.all(
    `SELECT e.*,w.channel,
    CASE WHEN EXISTS(SELECT 1 FROM permits WHERE active=1 AND json_extract(profile,'$.principal')=e.producer
        AND json_extract(profile,'$.expires')>?) THEN 'bound' ELSE 'needs_owner' END AS producer_route,
    CASE WHEN EXISTS(SELECT 1 FROM history WHERE kind='needs_owner' AND json_extract(data,'$.exchange')=e.id)
         AND outcome IS NULL THEN 'needs_owner' ELSE NULL END AS escalation
    FROM exchanges e JOIN works w USING(work,generation) WHERE active=1
    AND (producer=? OR recipient=? OR ?) ORDER BY e.rowid`,
    c.clock(),
    c.user.principal,
    c.user.principal,
    Number(admin),
  );
}
export function dispatch(c: Context) {
  c.require("coordinate");
  schedule(c);
  const now = c.clock();
  const rows = c.all<{
    id: string;
    recipient: string;
    message: string;
    slot: number;
    channel: string;
    body: string;
    sender: string;
  }>(
    `SELECT s.id,s.message,s.slot,s.recipient,m.body,m.sender,w.channel FROM signals s JOIN messages m ON m.id=s.message
    JOIN works w ON w.work=m.work AND w.generation=m.generation WHERE active=1 AND s.recipient=?
    AND s.status IN ('queued','attempted','failed') AND (s.attempted IS NULL OR s.attempted+5000<=?)
    AND (m.ask=0 OR (m.acked IS NULL AND m.deadline>=?))
    AND s.slot=m.last_slot ORDER BY m.seq LIMIT 50`,
    c.user.principal,
    now,
    now,
  );
  for (const r of rows) c.run("UPDATE signals SET status='attempted',attempted=? WHERE id=?", now, r.id);
  return rows;
}
export function transport(c: Context, key: string, status: "delivered" | "failed") {
  c.require("coordinate");
  check(["delivered", "failed"].includes(status));
  const result = c.run(
    "UPDATE signals SET status=?,seen=? WHERE id=? AND recipient=? AND status='attempted'",
    status,
    status === "delivered" ? c.clock() : null,
    id.parse(key),
    c.user.principal,
  );
  check(result.changes === 1, "FENCED");
  return { status };
}

export function coordinate(c: Context, op: string, p: Record<string, unknown>, key: string) {
  c.feature("coordinate");
  if (op === "inbox") return inbox(c);
  if (op === "thread") return thread(c, id.parse(p.exchange));
  if (op === "obligations") return obligations(c);
  if (op === "dispatch") return dispatch(c);
  if (op === "transport")
    return transport(c, id.parse(p.signal), z.enum(["delivered", "failed"]).parse(p.status));
  if (op === "assign" || op === "rule") c.require("owner");
  else c.require("coordinate");
  return c.once(key, { op, p }, () => {
    switch (op) {
      case "assign":
        return assign(c, assignment.parse(p));
      case "escalate":
      case "followup":
      case "confirm":
      case "rule":
        return discuss(c, op, p);
      case "depend":
        return depend(c, xref.parse(p));
      case "ask":
        return request(c, ask.parse(p));
      case "respond":
        return respond(c, reply.parse(p));
      case "contact":
        return contact(c, id.parse(p.exchange), note.parse(p.body));
      default:
        check(false, "UNSUPPORTED");
    }
  });
}
