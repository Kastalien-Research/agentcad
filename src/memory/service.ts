/**
 * Authenticated service contract. Management, capture, proofs and dispatch
 * are deliberately absent. Mutable methods require a caller retry key.
 */
import { z } from "zod";
import {
  type Context,
  Fault,
  bodyAllowed,
  canonical,
  count,
  fingerprint,
  has,
  id,
  one,
  requireThat,
  transact,
  uid,
} from "./authority.js";
import { type Event, reference } from "./events.js";
import { type Vault, events, event, exact } from "./vault.js";
import { graph, packet, search, suggestions, suggestParams, terms } from "./feedback.js";
import { audience, report } from "./intake.js";
import { project, query, ranking, rankModules, schema } from "./projection.js";
import { activeScope } from "./registry.js";

export const mutations = ["ground", "report", "challenge"];
export const protocol = "uc.memory/1" as const;
const envelope = z
  .object({
    schema: z.literal(protocol),
    requestId: id,
    op: id,
    params: z.record(z.unknown()),
    view: id.optional(),
  })
  .strict();
export type Request = z.input<typeof envelope>;
export type Response = {
  schema: typeof protocol;
  requestId: string;
  items: unknown[];
  asOf: number;
  view: string;
  next?: string;
  coverage: object;
  warnings: string[];
  truncated: boolean;
  selection?: string;
};
export function capabilities(ctx: Context) {
  const read = [
    "describe",
    "sessions",
    "turns",
    "coverage",
    "search",
    "read",
    "select",
    "neighbors",
    "sources",
    "suggest",
    "investigate",
  ];
  if (ctx.policy.sql) read.push("query");
  if (ctx.policy.state) read.push("state", "rankModules");
  if (ctx.policy.state && ctx.policy.packets && has(ctx, "packet")) read.push("packet");
  const operations = [
    "capabilities",
    ...(has(ctx, "read") ? read : []),
    ...(ctx.policy.capture && bodyAllowed(ctx, "", "reported") && has(ctx, "report") ? mutations : []),
  ];
  return {
    schema: protocol,
    operations,
    roles: ctx.grant.roles,
    host: ctx.grant.host,
    task: ctx.grant.task,
    audiences: ["personal", ...(ctx.policy.projectReads && has(ctx, "project") ? ["project"] : [])],
    catalog: fingerprint(ctx.policy.catalog),
    limits: { rows: 50, sqlWindow: 2000, bytes: 65536, body: 8388608, viewMs: 60000 },
    dialect: ctx.policy.sql ? "structured-select/1" : "off",
    bodies: ctx.policy.bodies ? ctx.policy.bodyKinds : [],
    coverage:
      "Enrolled callbacks and trusted executor receipts only. Native callbacks do not prove execution.",
    automaticSteering: false,
    externalProcessors: false,
  };
}
const page = z.object({
  actor: id.optional(),
  session: id.optional(),
  task: id.optional(),
  run: id.optional(),
  after: count.optional(),
  before: count.optional(),
  kinds: z.array(id).max(32).optional(),
  selection: id.optional(),
  limit: count.positive().max(50).default(8),
});
const exactParams = z
  .object({
    ref: reference,
    lo: count.default(0),
    hi: count.optional(),
    encoding: z.enum(["text", "base64"]).default("base64"),
  })
  .strict();
const queryParams = page
  .extend({
    sql: z.string().max(4096),
    bindings: z
      .array(z.union([z.string().max(2048), z.number().int().safe()]))
      .max(32)
      .default([]),
  })
  .strict();
const sourceParams = page
  .extend({
    module: z.string().max(256).optional(),
    resource: z.string().max(256).optional(),
    revision: id.optional(),
    relation: id.optional(),
  })
  .strict();
const stateParams = z
  .object({ section: z.enum(["claims", "constraints", "unresolved", "entities", "changes", "conflicts"]) })
  .strict();
const neighbors = z
  .object({
    ref: reference,
    relation: id.optional(),
    direction: z.enum(["in", "out", "both"]).default("both"),
    nearby: count.max(16).default(0),
  })
  .strict();
type View = {
  token: string;
  identity: string;
  epoch: number;
  retention: number;
  expires: number;
  cut: number;
  scope: string;
  op: string;
  query: string;
  position: number;
  refs: string;
};
function snapshot(ctx: Context, v: Vault) {
  const current = one<{ head: number }>(
    ctx.db,
    `SELECT coalesce(max(seq),0) head FROM ${v.alias}.event`,
  )!.head;
  const retention = one<{ epoch: number }>(ctx.db, `SELECT epoch FROM ${v.alias}.watermark`)!.epoch;
  const until = one<{ deadline: number | null }>(
    ctx.db,
    `SELECT min(expires) deadline FROM ${v.alias}.event`,
  )!.deadline;
  const scope = fingerprint([
    ctx.identity,
    ctx.grant.destination,
    v.vault,
    activeScope(ctx),
    ctx.grant.task,
    ctx.grant.run,
  ]);
  const expires = Math.min(ctx.grant.expires, ctx.now + 60000, until ?? Infinity);
  return { current, retention, scope, expires };
}
function retrieve(
  ctx: Context,
  v: Vault,
  s: ReturnType<typeof snapshot>,
  token: string,
  op: string,
  q?: string,
) {
  const view = one<View>(ctx.db, `SELECT * FROM ${v.alias}.views WHERE token=?`, token);
  requireThat(
    view &&
      view.op === op &&
      view.identity === ctx.identity &&
      view.epoch === ctx.epoch &&
      view.retention === s.retention &&
      view.scope === s.scope &&
      view.expires > ctx.now &&
      (!q || q === view.query),
    "STALE_VIEW",
  );
  return view;
}
function store(
  ctx: Context,
  v: Vault,
  s: ReturnType<typeof snapshot>,
  cut: number,
  op: string,
  q: string,
  position: number,
  refs: string[] = [],
) {
  const token = uid();
  ctx.db.prepare(`DELETE FROM ${v.alias}.views WHERE expires<=?`).run(ctx.now);
  ctx.db
    .prepare(`INSERT INTO ${v.alias}.views VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
    .run(
      token,
      ctx.identity,
      ctx.epoch,
      s.retention,
      s.expires,
      cut,
      s.scope,
      op,
      q,
      position,
      canonical(refs),
    );
  return token;
}
function window(list: Event[], p: z.output<typeof page>) {
  return list.filter(
    (e) =>
      (!p.actor || e.actor === p.actor) &&
      (!p.session || e.session === p.session) &&
      (!p.task || e.task === p.task) &&
      (!p.run || e.run === p.run) &&
      (p.after === undefined || e.observed >= p.after) &&
      (p.before === undefined || e.observed < p.before) &&
      (!p.kinds || p.kinds.includes(e.kind)),
  );
}
function read(ctx: Context, v: Vault, p: z.output<typeof exactParams>) {
  if (p.hi !== undefined) requireThat(p.hi >= p.lo && p.hi - p.lo <= 65536, "LIMIT");
  const e = event(ctx, v, p.ref);
  const data = exact(ctx, v, e);
  const hi = p.hi ?? Math.min(p.lo + 65536, data.length);
  requireThat(p.lo <= hi && hi <= data.length, "BYTE_BOUNDARY");
  const slice = data.subarray(p.lo, hi);
  let content = slice.toString("base64");
  if (p.encoding === "text") {
    const whole = data.toString();
    requireThat(Buffer.from(whole).equals(data), "BYTE_BOUNDARY");
    const segments = new Intl.Segmenter("und", { granularity: "grapheme" }).segment(whole);
    for (const index of [p.lo, hi]) {
      if (index === data.length) continue;
      const offset = data.subarray(0, index).toString().length;
      requireThat(
        (data[index] & 0xc0) !== 0x80 && segments.containing(offset)?.index === offset,
        "BYTE_BOUNDARY",
      );
    }
    content = slice.toString();
  }
  return {
    ref: e.ref,
    range: [p.lo, hi],
    total: data.length,
    digest: e.digest,
    encoding: p.encoding,
    content,
    nextByte: hi < data.length ? hi : undefined,
    kind: e.kind,
    fidelity: e.fidelity,
    scope: e.scope,
    run: e.run,
    task: e.task,
    observed: e.observed,
    actor: e.actor,
    provenance: e.provenance,
    data: e.data,
  };
}

function readOp(ctx: Context, v: Vault, req: Request, a: Record<string, unknown>) {
  const q = fingerprint(a);
  const s = snapshot(ctx, v);
  const prior = req.view ? retrieve(ctx, v, s, req.view, req.op, q) : undefined;
  if (prior) {
    ctx.db.prepare(`DELETE FROM ${v.alias}.views WHERE token=?`).run(prior.token);
    s.expires = prior.expires;
    if (["sources", "suggest", "state", "rankModules"].includes(req.op))
      requireThat(prior.cut === s.current, "STALE_VIEW");
  }
  const selected =
    typeof a.selection === "string" ? retrieve(ctx, v, s, id.parse(a.selection), "selection") : undefined;
  const cut = prior?.cut ?? selected?.cut ?? s.current;
  if (selected) s.expires = Math.min(s.expires, selected.expires);
  const from = prior?.position ?? 0;
  let list = events(ctx, v, cut);
  if (selected) {
    const permitted = new Set<string>(JSON.parse(selected.refs));
    list = list.filter((e) => permitted.has(e.ref));
  }
  const response: Response = {
    schema: protocol,
    requestId: req.requestId,
    items: [],
    asOf: ctx.now,
    view: uid(),
    coverage: { population: "authorized events", state: "partial", roster: "unknown" },
    warnings: [],
    truncated: false,
  };
  function emit(items: unknown[], limit = 50) {
    response.items = items.slice(from, from + limit);
    if (from + limit < items.length) {
      response.truncated = true;
      response.next = store(ctx, v, s, cut, req.op, q, from + limit);
    }
  }
  switch (req.op) {
    case "describe": {
      const { table } = z
        .object({ table: z.enum(Object.keys(schema) as [keyof typeof schema, ...(keyof typeof schema)[]]) })
        .strict()
        .parse(a);
      emit([
        {
          table,
          columns: schema[table],
          text: "Approved leading excerpt up to 256 bytes. Use read for exact ranges.",
          units: "UTC milliseconds and half-open bytes",
          example: "SELECT count(*) FROM " + table,
        },
      ]);
      break;
    }
    case "read":
      emit([read(ctx, v, exactParams.parse(a))]);
      break;
    case "sessions":
    case "coverage":
    case "select": {
      const p = page.strict().parse(a);
      const matched = window(list, p);
      const view = project(ctx, v, matched);
      if (req.op === "select") {
        requireThat(matched.length <= 2000, "LIMIT");
        response.selection = store(
          ctx,
          v,
          s,
          cut,
          "selection",
          q,
          0,
          matched.map((e) => e.ref),
        );
        emit(view.events, p.limit);
      } else if (req.op === "coverage") {
        emit(view.coverage, p.limit);
        response.coverage = {
          ...response.coverage,
          unreported: view.actions.filter((x) => x.grounding_status === "unreported").length,
          gaps: matched.filter((e) => e.kind === "gap").length,
          missingResults: view.actions.filter((x) => x.result === "unknown").length,
        };
      } else emit(view.sessions, p.limit);
      break;
    }
    case "turns": {
      const p = page
        .extend({
          session: id,
          first: count.optional(),
          last: count.optional(),
          verbatim: z.boolean().default(false),
        })
        .strict()
        .parse(a);
      const view = project(ctx, v, window(list, p));
      const turns = view.turns
        .slice(p.first ?? 0, p.last)
        .map((t) => ({ ...t, events: view.events.filter((e) => t.refs.includes(e.ref)) }));
      emit(turns, p.limit);
      if (p.verbatim) {
        let budget = 65536;
        response.items = (response.items as typeof turns).map((t) => ({
          ...t,
          content: t.refs.map((ref) => {
            const e = event(ctx, v, ref);
            if (e.size === null || e.size > budget) return { ref, unavailable: true };
            budget -= e.size;
            return read(ctx, v, { ref, lo: 0, encoding: "base64" });
          }),
        }));
      }
      break;
    }
    case "search":
    case "investigate": {
      const p = page
        .extend({ terms: terms.min(1) })
        .strict()
        .parse(a);
      const subset = window(list, p);
      if (req.op === "search") {
        emit(search(ctx, v, subset, p.terms, 2000), p.limit);
        break;
      }
      // A deterministic controller can partition work without delegation or a
      // model call. Count original measurements separately from recitations.
      const partition = new Map<string, Event[]>();
      for (const e of subset) {
        const key = fingerprint([e.run, e.session]);
        if (!partition.has(key)) partition.set(key, []);
        partition.get(key)!.push(e);
      }
      const unique = new Set<string>();
      const work = [];
      let remaining = 262144;
      for (const group of [...partition.values()].slice(0, 4)) {
        const matches = search(ctx, v, group, p.terms, 4);
        const citations = [];
        for (const hit of matches) {
          const e = event(ctx, v, hit.ref);
          const [lo, hi] = hit.range;
          if (hi - lo > remaining) continue;
          const span = read(ctx, v, { ref: e.ref, encoding: "base64", lo, hi });
          remaining -= hi - lo;
          if (e.provenance === "executor" && e.data.origin) unique.add(e.data.origin);
          citations.push({ ref: e.ref, range: span.range, origin: e.data.origin, provenance: e.provenance });
        }
        work.push({ session: group[0].session, run: group[0].run, citations });
      }
      emit([
        {
          work,
          independentCandidates: unique.size,
          missing: partition.size > work.length,
          bytes: 262144 - remaining,
          modelCalls: 0,
          conclusion: "Evidence locations only. No universal inference.",
        },
      ]);
      break;
    }
    case "sources": {
      const p = sourceParams.parse(a);
      requireThat(p.resource || p.module);
      const view = project(ctx, v, window(list, p));
      emit(
        view.module_links
          .filter(
            (row) =>
              (!p.module || row.module_ref === p.module) &&
              (!p.resource || row.resource_ref === p.resource) &&
              (!p.revision || row.revision_ref === p.revision) &&
              (!p.relation || row.relation === p.relation),
          )
          .sort((x, y) => x.row_ref.localeCompare(y.row_ref)),
        p.limit,
      );
      break;
    }
    case "neighbors": {
      const p = neighbors.parse(a);
      const center = event(ctx, v, p.ref);
      const links = project(ctx, v, list).links.filter(
        (row) =>
          (!p.relation || row.relation === p.relation) &&
          ((p.direction !== "in" && row.source === p.ref) || (p.direction !== "out" && row.target === p.ref)),
      );
      const stream = list.filter((e) => e.session === center.session);
      const index = stream.findIndex((e) => e.ref === center.ref);
      emit([
        ...links,
        ...stream
          .filter((_, i) => i !== index && Math.abs(i - index) <= p.nearby)
          .map((e) => ({ source: p.ref, relation: "nearby", target: e.ref })),
      ]);
      break;
    }
    case "query": {
      const p = queryParams.parse(a);
      const selectedEvents = window(list, p);
      requireThat(selectedEvents.length <= 2000, "LIMIT");
      const claims = ctx.policy.state ? graph(ctx, v, selectedEvents).claims : [];
      const result = query(project(ctx, v, selectedEvents, claims, true), p.sql, p.bindings);
      response.items = result.items;
      response.truncated = result.truncated;
      break;
    }
    case "state": {
      const { section } = stateParams.parse(a);
      const result = graph(ctx, v, list);
      emit(result[section], 4);
      break;
    }
    case "rankModules": {
      emit(rankModules(ctx, project(ctx, v, list), ranking.parse(a)));
      break;
    }
    case "suggest": {
      const p = suggestParams.parse(a);
      if (p.ref) {
        emit([{ reason: "explicit_ref", evidence: read(ctx, v, { ref: p.ref, lo: 0, encoding: "base64" }) }]);
        break;
      }
      emit([suggestions(ctx, v, list, p)]);
      break;
    }
    case "packet": {
      const p = z
        .object({ epoch: id, gate: z.literal("clear") })
        .strict()
        .parse(a);
      emit([packet(ctx, v, list, p.epoch)]);
      break;
    }
    default:
      throw new Fault("UNSUPPORTED");
  }
  requireThat(ctx.clock() < s.expires, "STALE_VIEW");
  requireThat(Buffer.byteLength(JSON.stringify(response)) <= 1024 * 1024, "LIMIT");
  return response;
}

export function request(file: string, input: unknown, clock = Date.now): Response {
  return transact(
    file,
    undefined,
    (ctx) => {
      const req = envelope.parse(input);
      const caps = capabilities(ctx);
      requireThat(caps.operations.includes(req.op), "UNSUPPORTED");
      const { audience: requested = "personal", ...params } = req.params;
      const which = z.enum(["personal", "project"]).parse(requested);
      const reply = (item: unknown): Response => ({
        requestId: req.requestId,
        schema: protocol,
        view: uid(),
        asOf: ctx.now,
        items: [item],
        warnings: [],
        coverage: { state: "unknown" },
        truncated: false,
      });
      if (req.op === "capabilities") {
        z.object({ major: z.literal(1).optional() })
          .strict()
          .parse(params);
        return reply(caps);
      }
      const write = mutations.includes(req.op);
      const v = audience(ctx, which, write);
      if (write) {
        requireThat(!req.view);
        return reply(report(ctx, v, req.op, params, req.requestId));
      }
      return readOp(ctx, v, req, params);
    },
    clock,
  );
}
