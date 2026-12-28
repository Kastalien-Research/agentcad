// Coordination lives outside history. One row per obligation, immutable posts,
// one schedule per question. Dispatch is a transport observation, never consent.
import {
  z,
  parse,
  schema,
  note,
  id,
  name,
  ids,
  integer,
  check,
  canonical,
  uuid,
  rows,
  get,
  run,
  hash,
} from "./primitives.mjs";
import { requireAccess } from "./primitives.mjs";

export const channelDDL = [
  "CREATE TABLE work(work TEXT PRIMARY KEY, owner TEXT, problem TEXT, generation INTEGER, modules TEXT, until INTEGER, retired TEXT)",
  "CREATE TABLE xref(work TEXT, family TEXT, property TEXT, edition TEXT, basis TEXT, reason TEXT, run TEXT, since INTEGER, checked INTEGER, reviewed INTEGER, UNIQUE(work,family,property,edition,basis,run))",
  "CREATE TABLE downstream(work TEXT, needs TEXT, PRIMARY KEY(work,needs))",
  "CREATE TABLE changes(seq INTEGER PRIMARY KEY, changeId TEXT UNIQUE, family TEXT, serial INTEGER, producer TEXT, created INTEGER, delta TEXT, edition TEXT, state TEXT, material INTEGER, UNIQUE(family,serial))",
  "CREATE TABLE exchanges(exchange TEXT PRIMARY KEY, changeId TEXT, work TEXT, generation INTEGER, channel TEXT, owner TEXT, reasons TEXT, proposed INTEGER, contact INTEGER, disposition TEXT, UNIQUE(changeId,work,generation))",
  "CREATE TABLE messages(position INTEGER PRIMARY KEY, message TEXT UNIQUE, exchange TEXT, author TEXT, recipient TEXT, replyTo TEXT, question INTEGER, text TEXT, created INTEGER, seenBy TEXT, seenAt INTEGER, posted TEXT, hubAuthor TEXT)",
  "CREATE TABLE pings(request TEXT, step INTEGER, ping TEXT UNIQUE, recipient TEXT, scheduled INTEGER, attempt INTEGER, delivered INTEGER, error TEXT, PRIMARY KEY(request,step))",
  "CREATE TABLE impacts(changeId TEXT, work TEXT, generation INTEGER, impact TEXT UNIQUE, externalChange TEXT, matches TEXT)",
  "CREATE TABLE hub_changes(changeId TEXT PRIMARY KEY, externalChange TEXT)",
  "CREATE TABLE reviews(review TEXT PRIMARY KEY, exchange TEXT, outcome TEXT, observed INTEGER)",
];
const workInput = schema({
  work: id,
  owner: id.nullable(),
  problem: id,
  modules: z.array(name).min(1).max(32),
  expected: integer,
  until: integer.optional(),
  retire: note.optional(),
});
const shapes = {
  assign: workInput,
  depend: schema({
    work: id,
    family: id,
    property: note,
    edition: id.optional(),
    run: id.optional(),
    basis: z.enum(["opened", "declared", "assumption", "intent", "retained"]),
    reason: note,
  }),
  linkWork: schema({ work: id, needs: id }),
  previewImpact: schema({ family: id, extra: ids.default([]) }),
  checkReferences: schema({ work: id }),
  review: schema({
    exchange: id,
    disposition: z.enum(["not_applicable", "keep", "migrate", "dispute", "verified"]),
    reason: note,
    expectedHead: integer.optional(),
    previous: id.optional(),
  }),
  send: schema({ exchange: id, text: note, request: z.boolean().default(false), replyTo: id.optional() }),
  acknowledge: schema({ request: id, text: note.default("Seen") }),
  channel: schema({ exchange: id }),
  inbox: schema({}),
  pending: schema({
    modules: z.array(name).min(1).max(128),
    session: id,
    child: id.optional(),
    host: id,
    worktree: z.string(),
  }),
  confirmPing: schema({ ping: id }),
  outbox: schema({}),
  confirmPost: schema({ message: id, hubMessage: id }),
  confirmReport: schema({ changeId: id, externalChange: id }),
  attachImpact: schema({
    work: id,
    generation: integer,
    changeId: id,
    externalChange: id,
    impact: z.string().min(1).max(512),
    matches: note,
  }),
};
export const channelOps = Object.keys(shapes);
export const channelReads = ["previewImpact", "channel", "pending", "inbox", "outbox"];
export function workAt(db, work) {
  const result = get(db, "SELECT * FROM work WHERE work=? AND retired IS NULL", work);
  check(result, "UNAVAILABLE");
  return result;
}
export function owns(ctx, work) {
  check(
    work.owner === ctx.actor && (!ctx.task || ctx.task === work.work) && (!work.until || work.until > ctx.time),
    "FENCED",
  );
}

export function stakeholders(db, family, extra = []) {
  const targets = new Map();
  function add(work, reason) {
    if (!targets.has(work)) targets.set(work, []);
    const reasons = targets.get(work);
    if (!reasons.some((other) => canonical(other) === canonical(reason))) reasons.push(reason);
  }
  for (const link of rows(db, "SELECT work,basis,reason,property,edition FROM xref WHERE family=?", family)) {
    add(link.work, link);
  }
  for (const work of extra) {
    workAt(db, work);
    add(work, { basis: "producer", reason: "Named by producer" });
  }
  for (const work of targets.keys()) {
    check(targets.size <= 512, "LIMIT");
    for (const item of rows(db, "SELECT work FROM downstream WHERE needs=?", work)) {
      add(item.work, { basis: "indirect", reason: work });
    }
  }
  const review = [];
  for (const [key, reasons] of targets) {
    const work = get(db, "SELECT * FROM work WHERE work=? AND retired IS NULL", key);
    if (!work) continue;
    const possible = !reasons.some((r) => r.basis === "consumed" || r.basis === "retained");
    review.push({ ...work, reasons, possible });
  }
  return review;
}

function post(db, ctx, exchange, author, recipient, text, question, replyTo = null) {
  const message = uuid();
  run(
    db,
    "INSERT INTO messages(message,exchange,author,recipient,replyTo,question,text,created) VALUES(?,?,?,?,?,?,?,?)",
    message,
    exchange,
    author,
    recipient,
    replyTo,
    Number(question),
    text,
    ctx.time,
  );
  if (recipient) {
    run(
      db,
      "INSERT INTO pings(request,step,ping,recipient,scheduled) VALUES(?,0,?,?,?)",
      message,
      uuid(),
      recipient,
      ctx.time,
    );
  }
  return message;
}

export function obligations(db, ctx, change, { extra = [], opening, proposal = false } = {}) {
  const result = [];
  if (!change.material) return result;
  for (const target of stakeholders(db, change.family, extra)) {
    const current = get(
      db,
      "SELECT * FROM exchanges WHERE work=? AND changeId=? AND generation=?",
      target.work,
      change.changeId,
      target.generation,
    );
    const exchange = current?.exchange ?? uuid();
    const route =
      !target.owner || (target.until && target.until <= ctx.time)
        ? "unassigned"
        : target.owner === change.producer
          ? "local"
          : "channel";
    if (!current) {
      run(
        db,
        "INSERT INTO exchanges VALUES(?,?,?,?,?,?,?,?,?,NULL)",
        exchange,
        change.changeId,
        target.work,
        target.generation,
        target.problem,
        target.owner,
        canonical(target.reasons),
        proposal ? 1 : 0,
        opening && route === "channel" ? ctx.time : null,
      );
      if (route === "channel") {
        const text =
          opening ||
          (target.possible ? "Possible dependency" : "Confirmed dependency") +
            ": " +
            change.family +
            " " +
            change.state +
            ". " +
            change.delta +
            " Check " +
            target.work +
            " and respond in " +
            target.problem +
            ".";
        post(db, ctx, exchange, opening ? change.producer : null, target.owner, text, true);
      }
    }
    const request = get(db, "SELECT message FROM messages WHERE exchange=? ORDER BY position LIMIT 1", exchange);
    result.push({
      exchange,
      route,
      owner: target.owner,
      problem: target.problem,
      generation: target.generation,
      work: target.work,
      reasons: target.reasons,
      possible: target.possible,
      request: request?.message,
      action: route === "channel" ? "send" : "review",
    });
  }
  return result;
}

function thread(db, ctx, exchange) {
  const row = get(
    db,
    "SELECT e.*,c.family,c.producer,c.delta,c.serial,c.created,c.edition,c.state,w.modules,w.until" +
      " FROM exchanges e JOIN changes c USING(changeId) JOIN work w ON w.work=e.work AND w.generation=e.generation" +
      " WHERE e.exchange=? AND w.retired IS NULL",
    exchange,
  );
  check(row && [row.producer, row.owner].includes(ctx.actor), "UNAVAILABLE");
  check(!row.until || row.until > ctx.time, "FENCED");
  return row;
}
function answer(db, ctx, request, text, question, exchange) {
  const original = get(db, "SELECT * FROM messages WHERE message=? AND recipient=?", request, ctx.actor);
  check(original?.question && (!exchange || exchange === original.exchange), "UNAVAILABLE");
  const topic = thread(db, ctx, original.exchange);
  check(!original.seenBy, "FENCED");
  run(db, "UPDATE messages SET seenBy=?,seenAt=? WHERE message=?", ctx.actor, ctx.time, request);
  const recipient = topic.producer === ctx.actor ? topic.owner : topic.producer;
  const message = post(db, ctx, topic.exchange, ctx.actor, recipient, text, question, request);
  return { message, acknowledged: request, exchange: topic.exchange };
}

const active =
  " FROM messages m JOIN exchanges e ON e.exchange=m.exchange JOIN work w ON w.work=e.work" +
  " AND w.generation=e.generation WHERE w.retired IS NULL AND (w.until IS NULL OR w.until>?)" +
  " AND m.question=1 AND m.seenBy IS NULL";
export function reminders(db, time, policy) {
  const due = rows(db, "SELECT m.message,m.recipient,m.created" + active, time);
  for (const item of due) {
    const age = time - item.created;
    const step = Math.floor(age / policy.intervalMs);
    if (age >= policy.windowMs || step < 1) continue;
    run(
      db,
      "INSERT INTO pings(request,step,ping,recipient,scheduled) VALUES(?,?,?,?,?)" +
        " ON CONFLICT(request,step) DO NOTHING",
      item.message,
      step,
      uuid(),
      item.recipient,
      item.created + policy.intervalMs * step,
    );
  }
}
export function waiting(db, ctx) {
  const pending = rows(
    db,
    "SELECT m.message,m.author,m.position,m.exchange,m.text,m.created,e.channel,e.generation,w.modules" +
      active +
      " AND m.recipient=? ORDER BY m.position",
    ctx.time,
    ctx.actor,
  );
  return pending.map((row) => ({
    ...row,
    modules: JSON.parse(row.modules),
    timedOut: row.created + ctx.policy.windowMs <= ctx.time,
  }));
}
export function dispatch(db, ctx) {
  const items = [];
  // Return receipts wake the original author exactly as messages, with no
  // reciprocal question or automatic acknowledgment.
  const replies = rows(
    db,
    "SELECT m.message,m.author,m.position,m.exchange,m.text,m.created,e.channel,e.generation,w.modules" +
      " FROM messages m JOIN exchanges e ON m.exchange=e.exchange JOIN work w ON w.work=e.work" +
      " AND w.generation=e.generation WHERE m.question=0 AND m.recipient=? AND w.retired IS NULL" +
      " AND (w.until IS NULL OR w.until>?) ORDER BY m.position",
    ctx.actor,
    ctx.time,
  );
  for (const item of [
    ...waiting(db, ctx),
    ...replies.map((row) => ({ ...row, modules: JSON.parse(row.modules), receiptOnly: true })),
  ]) {
    if (item.timedOut) continue;
    const ping = get(db, "SELECT * FROM pings WHERE request=? ORDER BY step DESC LIMIT 1", item.message);
    if (
      ping &&
      !ping.delivered &&
      (!ping.attempt || ping.attempt + Math.max(ctx.policy.intervalMs, 1000) <= ctx.time)
    ) {
      run(db, "UPDATE pings SET attempt=? WHERE ping=?", ctx.time, ping.ping);
      items.push({ ping: ping.ping, step: ping.step, ...item });
    }
  }
  return items;
}

export function channels(db, ctx, op, input) {
  requireAccess(ctx, op === "pending" ? "gate" : "coordinate", "coordination");
  const p = parse(shapes[op], input);
  if (op === "pending") {
    check(
      p.session === ctx.session && p.child === ctx.child && p.host === ctx.host && p.worktree === ctx.worktree,
      "UNAUTHENTICATED",
    );
    const items = waiting(db, ctx).flatMap((item) =>
      item.modules
        .filter((m) => p.modules.includes(m))
        .map((module) => ({
          module,
          position: item.position,
          request: item.message,
          from: item.author || "workspace",
          channel: item.channel,
          text: item.text,
        })),
    );
    check(items.length <= 128, "LIMIT");
    return { items };
  }
  if (op === "assign") {
    requireAccess(ctx, "assign");
    const before = get(db, "SELECT generation FROM work WHERE work=?", p.work);
    check((before?.generation ?? 0) === p.expected, "FENCED");
    run(
      db,
      "INSERT INTO work VALUES(?,?,?,?,?,?,?) ON CONFLICT(work) DO UPDATE SET owner=excluded.owner," +
        "problem=excluded.problem,generation=excluded.generation,modules=excluded.modules,until=excluded.until,retired=excluded.retired",
      p.work,
      p.owner,
      p.problem,
      p.expected + 1,
      canonical(p.modules),
      p.until ?? null,
      p.retire ?? null,
    );
    const pending = rows(
      db,
      "SELECT c.* FROM exchanges e JOIN changes c USING(changeId)" +
        " WHERE e.work=? AND e.generation=? AND (e.disposition IS NULL OR json_extract(e.disposition,'$.disposition')='dispute')",
      p.work,
      p.expected,
    );
    if (!p.retire) for (const change of pending) obligations(db, ctx, change, { extra: [p.work] });
    return { generation: p.expected + 1 };
  }
  if (op === "previewImpact") {
    requireAccess(ctx, "publish");
    check(ctx.families.includes(p.family), "UNAVAILABLE");
    return { items: stakeholders(db, p.family, p.extra), coverage: "visible only" };
  }
  if (op === "depend" || op === "linkWork") {
    owns(ctx, workAt(db, p.work));
    if (op === "linkWork") {
      check(p.work !== p.needs);
      workAt(db, p.needs);
      run(db, "INSERT INTO downstream VALUES(?,?) ON CONFLICT DO NOTHING", p.work, p.needs);
    } else {
      const serial = get(db, "SELECT MAX(serial) AS n FROM changes WHERE family=?", p.family).n ?? 0;
      run(
        db,
        "INSERT INTO xref VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
        p.work,
        p.family,
        p.property,
        p.edition ?? "",
        p.basis,
        p.reason,
        p.run ?? "",
        serial,
        serial,
        serial,
      );
    }
    return { work: p.work };
  }
  if (op === "checkReferences") {
    const work = workAt(db, p.work);
    owns(ctx, work);
    const refs = rows(db, "SELECT rowid,* FROM xref WHERE work=?", p.work);
    const changes = [];
    for (const ref of refs) {
      let last = ref.checked;
      for (const change of rows(
        db,
        "SELECT * FROM changes WHERE family=? AND serial>? AND state!='proposal' ORDER BY serial",
        ref.family,
        ref.checked,
      )) {
        check(change.serial === last + 1, "INCOMPLETE");
        changes.push({ ...change, review: obligations(db, ctx, change).find((e) => e.work === p.work) });
        last = change.serial;
      }
      const open = get(
        db,
        "SELECT MIN(serial) AS n FROM changes c JOIN exchanges e USING(changeId)" +
          " WHERE e.work=? AND e.generation=? AND c.family=? AND c.serial>?" +
          " AND (e.disposition IS NULL OR json_extract(e.disposition,'$.disposition')='dispute')",
        p.work,
        work.generation,
        ref.family,
        ref.reviewed,
      );
      run(db, "UPDATE xref SET checked=?,reviewed=? WHERE rowid=?", last, open.n ? open.n - 1 : last, ref.rowid);
    }
    return {
      changes,
      positions: rows(db, "SELECT * FROM xref WHERE work=?", p.work),
      coverage: "registered sources only",
    };
  }
  if (op === "inbox") {
    return {
      requests: waiting(db, ctx),
      exchanges: rows(
        db,
        "SELECT e.*,c.created,c.state,c.producer,c.delta,c.family,c.edition FROM exchanges e JOIN changes c USING(changeId)" +
          " JOIN work w ON w.work=e.work AND w.generation=e.generation WHERE w.retired IS NULL" +
          " AND (e.owner=? OR c.producer=?) ORDER BY c.seq DESC LIMIT 100",
        ctx.actor,
        ctx.actor,
      ),
    };
  }
  if (op === "confirmPing") {
    check(
      run(
        db,
        "UPDATE pings SET delivered=? WHERE ping=? AND recipient=? AND attempt IS NOT NULL",
        ctx.time,
        p.ping,
        ctx.actor,
      ).changes === 1,
      "UNAVAILABLE",
    );
    return { delivered: p.ping };
  }
  if (["outbox", "confirmPost", "confirmReport"].includes(op)) {
    requireAccess(ctx, "relay");
    const queue = rows(
      db,
      "SELECT m.message,m.author,m.recipient,m.replyTo,m.text,m.question,e.work,e.channel," +
        "e.generation,e.exchange,e.owner,e.changeId,c.family,c.producer FROM messages m JOIN exchanges e USING(exchange)" +
        " JOIN changes c USING(changeId) JOIN work w ON e.work=w.work AND e.generation=w.generation" +
        " WHERE m.posted IS NULL AND (m.author=? OR (m.author IS NULL AND ?)) AND w.retired IS NULL" +
        " AND (w.until IS NULL OR w.until>?) ORDER BY m.position LIMIT 100",
      ctx.actor,
      Number(ctx.workspaceRelay),
      ctx.time,
    );
    const reports = rows(
      db,
      "SELECT c.changeId,c.family,c.delta FROM changes c LEFT JOIN hub_changes h USING(changeId)" +
        " WHERE c.producer=? AND c.state!='proposal' AND c.material=1 AND h.externalChange IS NULL ORDER BY c.seq LIMIT 100",
      ctx.actor,
    );
    if (op === "outbox")
      return {
        url: ctx.hubURL,
        workspaceId: ctx.workspace,
        teamRunId: ctx.hubTeam,
        agentId: ctx.hubId,
        messages: queue,
        reports,
      };
    if (op === "confirmPost") {
      check(queue.some((m) => m.message === p.message) && p.hubMessage === "msg:contact-" + p.message, "FENCED");
      run(db, "UPDATE messages SET posted=?,hubAuthor=? WHERE message=?", p.hubMessage, ctx.hubId, p.message);
      return { posted: p.hubMessage };
    }
    check(
      reports.some((r) => r.changeId === p.changeId) && p.externalChange === "chg:source-" + p.changeId,
      "FENCED",
    );
    run(db, "INSERT INTO hub_changes VALUES(?,?)", p.changeId, p.externalChange);
    return { externalChange: p.externalChange };
  }
  if (op === "acknowledge") return answer(db, ctx, p.request, p.text, false);
  if (op === "attachImpact") {
    requireAccess(ctx, "import");
    const work = workAt(db, p.work);
    owns(ctx, work);
    check(work.generation === p.generation, "FENCED");
    check(
      get(
        db,
        "SELECT 1 FROM hub_changes h JOIN exchanges e USING(changeId) WHERE h.changeId=? AND h.externalChange=?" +
          " AND e.work=? AND e.generation=? AND e.owner=?",
        p.changeId,
        p.externalChange,
        p.work,
        p.generation,
        ctx.actor,
      ),
      "UNAVAILABLE",
    );
    run(
      db,
      "INSERT INTO impacts VALUES(?,?,?,?,?,?)",
      p.changeId,
      p.work,
      p.generation,
      p.impact,
      p.externalChange,
      p.matches,
    );
    return { impact: p.impact };
  }
  const topic = thread(db, ctx, p.exchange);
  if (op === "channel") {
    return {
      ...topic,
      outreachMs: topic.contact === null ? null : topic.contact - topic.created,
      messages: rows(db, "SELECT * FROM messages WHERE exchange=? ORDER BY position LIMIT 200", p.exchange),
      reviews: rows(db, "SELECT * FROM reviews WHERE exchange=? ORDER BY rowid LIMIT 200", p.exchange),
      pings: rows(
        db,
        "SELECT p.* FROM pings p JOIN messages m ON m.message=p.request WHERE m.exchange=? ORDER BY scheduled",
        p.exchange,
      ),
      impacts: rows(
        db,
        "SELECT * FROM impacts WHERE changeId=? AND work=? AND generation=?",
        topic.changeId,
        topic.work,
        topic.generation,
      ),
    };
  }
  if (op === "review") {
    owns(ctx, workAt(db, topic.work));
    const head = get(db, "SELECT MAX(serial) n FROM changes WHERE family=?", topic.family).n;
    check(topic.state !== "proposal" && (p.expectedHead ?? topic.serial) === head, "FENCED");
    const earlier = topic.disposition && JSON.parse(topic.disposition);
    check(earlier ? earlier.disposition === "dispute" && earlier.review === p.previous : !p.previous, "FENCED");
    const review = uuid();
    const outcome = canonical({ review, by: ctx.actor, head, ...p });
    run(db, "INSERT INTO reviews VALUES(?,?,?,?)", review, p.exchange, outcome, ctx.time);
    run(db, "UPDATE exchanges SET disposition=? WHERE exchange=?", outcome, p.exchange);
    return { disposition: p.disposition, review };
  }
  if (p.replyTo) return answer(db, ctx, p.replyTo, p.text, p.request, p.exchange);
  const producer = topic.producer === ctx.actor;
  const recipient = producer ? topic.owner : topic.producer;
  check(recipient && recipient !== ctx.actor, "UNAVAILABLE");
  // A follow-up to a workspace notice belongs to the original request unless
  // the producer explicitly asks a fresh question.
  const message = post(db, ctx, p.exchange, ctx.actor, recipient, p.text, p.request);
  if (producer) run(db, "UPDATE exchanges SET contact=COALESCE(contact,?) WHERE exchange=?", ctx.time, p.exchange);
  return { message, exchange: p.exchange };
}
