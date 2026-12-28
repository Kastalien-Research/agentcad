import { parse, id, ids, integer, z, schema, check, uuid, canonical, hash } from "./primitives.mjs";
import { Vault, readSpan, card, keyed, streamKey } from "./vault.mjs";
import {
  capture,
  report,
  reportInputs,
  append,
  publish,
  refType,
  terms,
  nativeSource,
  scope,
} from "./admission.mjs";
import { requireAccess } from "./authority.mjs";

const page = { limit: integer.min(1).max(50).default(8), cursor: id.optional() };
const filter = { terms, session: id.optional(), kinds: ids.optional(), scope: id.optional(), run: id.optional() };
const operations = {
  sessions: schema({ ...page, actor: id.optional(), task: id.optional(), run: id.optional() }),
  turns: schema({
    ...page,
    session: id,
    from: integer.optional(),
    through: integer.optional(),
    verbatim: z.boolean().optional(),
  }),
  search: schema({ ...page, ...filter, selection: id.optional() }),
  select: schema({ ...filter }),
  read: schema({
    ref: refType,
    lo: integer.optional(),
    hi: integer.optional(),
    maxBytes: integer.positive().max(65536).optional(),
    encoding: z.enum(["text", "base64"]).optional(),
  }),
  coverage: schema({ ...page, session: id.optional() }),
  neighbors: schema({
    ...page,
    ref: refType,
    direction: z.enum(["in", "out", "both"]).default("both"),
    relation: id.optional(),
  }),
  checkReceipt: schema({ key: id }),
  rebuild: schema({}),
  releaseEvidence: schema({ ref: refType }),
  withdraw: schema({ ref: refType.optional(), native: id.optional() }).refine((p) => !!p.ref !== !!p.native),
  ...reportInputs,
};
const permission = {
  capture: ["capture", "capture"],
  checkReceipt: ["capture", "capture"],
  withdraw: ["withdraw"],
  releaseEvidence: ["share", "sharing"],
  report: ["agent", "graph"],
  challenge: ["agent", "graph"],
  ground: ["agent", "capture"],
  curate: ["curate", "capture"],
  rebuild: ["repair"],
};

function sessions(v) {
  const list = v.rows("SELECT * FROM @.streams ORDER BY opened,sid LIMIT 2001");
  check(list.length <= 2000, "LIMIT");
  return list.map((stream) => {
    const events = v.rows("SELECT kind,action,fields,fidelity FROM @.events WHERE sid=? ORDER BY pos", stream.sid);
    const proposals = new Set();
    const returns = new Set();
    const missing = new Set();
    let gap = !!v.get("SELECT 1 FROM @.gaps WHERE sid=?", stream.sid);
    for (const event of events) {
      const fields = JSON.parse(event.fields);
      if (event.kind === "proposal") {
        proposals.add(event.action);
        if (!fields.grounding && !v.get("SELECT 1 FROM @.events WHERE kind='ground' AND action=?", event.action)) {
          missing.add(event.action);
        }
      }
      if (event.kind === "ground") missing.delete(event.action);
      if (["result", "test_result", "returned", "denied", "tool_error", "verified"].includes(event.kind))
        returns.add(event.action);
      if (event.kind === "gap" || ["withheld", "quota", "oversize"].includes(event.fidelity)) gap = true;
    }
    const incomplete = [...proposals].filter((action) => !returns.has(action));
    const first = events.length ? JSON.parse(events[0].fields) : {};
    return {
      session: stream.sid,
      actor: stream.actor,
      host: stream.host,
      child: !!stream.child,
      task: first.task,
      run: first.run,
      capability: stream.profile,
      started: stream.opened,
      closed: stream.closed,
      coverage: gap || incomplete.length ? "partial" : stream.closed ? "closed" : "open",
      incomplete: incomplete.length,
      unreported: missing.size,
      limitations:
        stream.profile === "callbacks/1"
          ? ["observed callbacks only", "no executor witness", "unknown host omissions"]
          : ["bound observations only"],
    };
  });
}

function materialize(v, op, p, selected) {
  if (op === "sessions" || op === "coverage") {
    return sessions(v).filter(
      (row) =>
        (!p.session || row.session === p.session) &&
        (!p.actor || row.actor === p.actor) &&
        (!p.task || p.task === row.task) &&
        (!p.run || p.run === row.run),
    );
  }
  if (op === "read") return [readSpan(v, p)];
  if (op === "search" || op === "select") {
    const hits = v.find(p.terms, 2001, { ...p, selected });
    check(hits.length <= 2000, "LIMIT");
    return hits.map((row) => card(v, row, p.terms));
  }
  if (op === "turns") {
    check(v.get("SELECT 1 FROM @.streams WHERE sid=?", p.session), "UNAVAILABLE");
    const events = v.rows("SELECT * FROM @.events WHERE sid=? ORDER BY pos LIMIT 2001", p.session);
    check(events.length <= 2000, "LIMIT");
    // Dense visible ordinals are assigned at the cut, never copied from a
    // private stream. Grouping a turn preserves every event and call identity.
    const turns = new Map();
    let ordinal = 0;
    let total = 0;
    for (const event of events) {
      const key = event.turn ?? event.ref;
      if (!turns.has(key)) turns.set(key, { turn: key, number: turns.size + 1, events: [] });
      const turn = turns.get(key);
      ordinal++;
      if (turn.number < (p.from ?? 0) || turn.number > (p.through ?? Infinity)) continue;
      const fields = JSON.parse(event.fields);
      const item = {
        ref: event.ref,
        ordinal,
        kind: event.kind,
        fidelity: event.fidelity,
        action: event.action,
        proof: event.proof,
        observed: event.observed,
        call: event.call,
        step: event.step,
        scope: event.scope,
        fields,
      };
      if (p.verbatim && event.media === "text/plain") {
        total += event.bytes;
        check(total <= 256 * 1024, "LIMIT");
        item.text = v.payload(event).toString("utf8");
      }
      turn.events.push(item);
    }
    return [...turns.values()].filter((turn) => turn.events.length);
  }
  v.event(p.ref);
  return v
    .rows(
      "SELECT * FROM @.edges WHERE source=? OR target=? ORDER BY source,relation,target LIMIT 2001",
      p.ref,
      p.ref,
    )
    .filter(
      (e) =>
        (!p.relation || e.relation === p.relation) &&
        (p.direction !== "out" || e.source === p.ref) &&
        (p.direction !== "in" || e.target === p.ref),
    );
}

export function history(extras = {}) {
  // Short, in-process continuations. Opaque references remain durable. Clearing
  // this cache never removes evidence and cannot revive an earlier permission.
  const views = new Map();
  const routes = { ...operations, ...extras.schemas };
  const grants = { ...permission, ...extras.grants };
  function allowed(ctx) {
    return ["capture", ...Object.keys(routes)].filter((op) => {
      const [verb, feature] = grants[op] ?? ["read", "history"];
      return (
        ctx.permissions.includes(verb) &&
        (!feature || ctx.policy.features.includes(feature)) &&
        (op !== "topics" || !!ctx.topicSample) &&
        (ctx.audience !== "project" || op === "withdraw" || ctx.policy.features.includes("sharing")) &&
        (verb !== "read" || ctx.policy.features.includes("history")) &&
        (verb !== "agent" || ctx.policy.features.includes("capture"))
      );
    });
  }
  function call(home, db, ctx, { op, params, requestId }) {
    check(op === "capture" || Object.hasOwn(routes, op), "UNSUPPORTED");
    const [verb, feature] = grants[op] ?? ["read", "history"];
    requireAccess(ctx, verb, feature);
    if (verb === "read") requireAccess(ctx, verb, "history");
    if (ctx.audience === "project" && op !== "withdraw")
      check(ctx.policy.features.includes("sharing"), "UNSUPPORTED");
    const p = op === "capture" ? params : parse(routes[op], params);
    const event = op === "capture" ? capture(ctx, p) : undefined;
    const v = new Vault(db, home, ctx, ctx.audience);
    if (op === "rebuild") return v.rebuild();
    if (op === "capture") {
      check(ctx.audience === "private", "UNAUTHENTICATED");
      const saved = append(v, ctx, event, requestId);
      if (
        !event.p.private &&
        ctx.policy.features.includes("sharing") &&
        ctx.policy.sharedKinds.includes(event.kind)
      ) {
        if (saved.replayed && !v.get("SELECT 1 FROM @.offered WHERE source=?", v.event(saved.ref).source))
          return saved;
        const team = new Vault(db, home, ctx, "project");
        const shared = publish(v, team, ctx, saved.ref, event);
        saved.publication = shared.ref;
      }
      return saved;
    }
    if (Object.hasOwn(reportInputs, op)) {
      const evidence = report(v, ctx, op, p, requestId);
      return append(v, ctx, evidence, requestId);
    }
    if (op === "checkReceipt") {
      const row = v.get(
        "SELECT ref,action,sid,fidelity FROM @.events WHERE nonce=? AND sid IN (SELECT sid FROM @.streams WHERE source=?)",
        keyed(ctx, v.id, p.key),
        keyed(ctx, v.id, streamKey(ctx)),
      );
      check(row && JSON.parse(v.event(row.ref).fields).actor === ctx.actor, "UNAVAILABLE");
      return row;
    }
    if (op === "releaseEvidence") {
      const row = v.event(p.ref);
      const fields = JSON.parse(row.fields);
      check(
        v.audience === "private" &&
          fields.actor === ctx.actor &&
          ctx.policy.manualKinds.includes(row.kind) &&
          row.scope === scope(ctx) &&
          v.get("SELECT 1 FROM @.streams WHERE sid=? AND source=?", row.sid, keyed(ctx, v.id, streamKey(ctx))) &&
          !row.action &&
          !row.origin &&
          !row.turn &&
          !fields.claim &&
          row.proof === "host",
        "UNAVAILABLE",
      );
      const team = new Vault(db, home, ctx, "project");
      return publish(v, team, ctx, row.ref, {
        fields,
        kind: row.kind,
        proof: row.proof,
        p: { observed: row.observed },
        edges: v.rows("SELECT relation,target FROM @.edges WHERE source=?", row.ref),
      });
    }
    if (op === "withdraw") {
      const source = p.native ? nativeSource(v, ctx, p.native) : v.event(p.ref).source;
      const row = v.get("SELECT * FROM @.events WHERE source=?", source);
      if (row) check(JSON.parse(row.fields).actor === ctx.actor, "UNAVAILABLE");
      v.block(source);
      if (
        v.audience === "private" &&
        (ctx.policy.features.includes("sharing") ||
          (row && v.get("SELECT 1 FROM @.offered WHERE source=?", source)))
      ) {
        const team = new Vault(db, home, ctx, "project");
        const alias = keyed(ctx, team.id, "publication/1", source);
        team.block(alias);
        const copy = team.get("SELECT ref FROM @.events WHERE source=?", alias);
        if (copy) team.erase([copy.ref]);
      }
      if (row) v.erase([row.ref]);
      return { withdrawn: true };
    }

    const earliest = v.get("SELECT MIN(expires) n FROM @.events").n;
    let validUntil = Math.min(ctx.expires, earliest ?? Infinity, ctx.time + 60000);
    const binding = keyed(
      ctx,
      ctx.lease,
      ctx.generation,
      v.id,
      v.meta.incarnation,
      v.meta.retention,
      ctx.destination,
      ctx.context,
    );
    for (const [key, value] of views) if (ctx.time >= value.expires) views.delete(key);
    function remember(key, data) {
      check(views.size < 128 && Buffer.byteLength(JSON.stringify(data)) <= 4 * 1024 * 1024, "LIMIT");
      views.set(key, { ...data, binding, expires: validUntil });
    }
    function restore(key, type) {
      const saved = views.get(key);
      check(saved?.binding === binding && saved.type === type && saved.expires > ctx.time, "STALE_VIEW");
      return saved;
    }
    const args = hash(canonical({ ...p, cursor: undefined }));
    const coverage = { state: "partial", basis: "admitted observations", roster: "unknown" };
    let view = uuid();
    let asOf = ctx.time;
    let items;
    let selection;
    if (p.cursor) {
      const saved = restore(p.cursor, op);
      check(saved.args === args, "STALE_VIEW");
      validUntil = Math.min(validUntil, saved.expires);
      ({ view, asOf, items } = saved);
      views.delete(p.cursor);
    } else if (Object.hasOwn(extras.schemas ?? {}, op)) {
      const result = extras.invoke(v, ctx, op, p, { home, requestId });
      if (!Array.isArray(result)) return { view, asOf, validUntil, coverage, ...result };
      items = result;
    } else {
      const selected = p.selection ? restore(p.selection, "selection").refs : undefined;
      items = materialize(v, op, p, selected);
      if (op === "select") {
        selection = uuid();
        remember(selection, { type: "selection", refs: items.map((row) => row.ref) });
      }
    }
    const limit = p.limit ?? (op === "select" ? 50 : 1);
    const shown = items.slice(0, limit);
    const next = items.length > limit && op !== "select" ? uuid() : undefined;
    if (next) remember(next, { type: op, args, items: items.slice(limit), view, asOf });
    return {
      view,
      asOf,
      validUntil,
      coverage,
      items: shown,
      selection,
      next,
      truncated: items.length > limit,
      warnings: [],
    };
  }
  return { call, allowed };
}
