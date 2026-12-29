import { z } from "zod";
import { authenticate, enabled, openAuthority, permit, type Context } from "./authority.js";
import { control } from "./control.js";
import { beliefs, packet, state, suggest } from "./feedback.js";
import {
  atomic,
  canonical,
  expect,
  Fault,
  id,
  mac,
  natural,
  parse,
  request,
  required,
  row,
  rows,
  run,
  schema,
  uid,
  type Call,
} from "./kernel.js";
import {
  columns,
  card,
  hitCards,
  indexedCards,
  projectModel,
  scoreModules,
  search,
  sessionCatalog,
  sessionFilters,
  terms,
  topicInput,
  type Model,
} from "./model.js";
import { admit, writeOps } from "./observations.js";
import { query } from "./query.js";
import { coordinationOps } from "./registry.js";
import {
  attach,
  audience,
  evidence,
  lookup,
  rebuild,
  refSchema,
  sweep,
  type Audience,
  type Vault,
} from "./vault.js";

const readers = [
  "describe",
  "sessions",
  "turns",
  "search",
  "read",
  "neighbors",
  "select",
  "coverage",
  "sources",
  "investigate",
];
export function capabilities(ctx: Context) {
  const a = ctx.access;
  const operations = ["capabilities"];
  if (a.roles.includes("read")) {
    operations.push(...readers);
    if (enabled(ctx, "sql")) operations.push("query");
    if (enabled(ctx, "state")) operations.push("state", "suggest");
    if (enabled(ctx, "packets")) operations.push("packet");
    if (enabled(ctx, "score")) operations.push("score");
  }
  if (a.roles.includes("deliver") && enabled(ctx, "packets")) operations.push("exposure");
  if (a.roles.includes("manage")) operations.push("rebuild", "rotate", "purge");
  for (const [name, role] of Object.entries(writeOps)) {
    if (a.roles.includes(role) && (enabled(ctx, "capture") || ["withdraw", "release"].includes(name)))
      operations.push(name);
  }
  if (enabled(ctx, "coordination"))
    for (const [name, role] of Object.entries(coordinationOps)) if (a.roles.includes(role)) operations.push(name);
  return {
    schema,
    operations,
    audiences: a.audiences.filter((x) => x === "owner" || enabled(ctx, "team")),
    roles: a.roles,
    host: a.host,
    destination: a.destination,
    observation: "launcher v1, known callbacks only",
    formats: a.formats,
    bodyKinds: enabled(ctx, "bodies") ? ctx.project.policy.bodyKinds : [],
    maxPage: 50,
    readBytes: 65536,
    sql: enabled(ctx, "sql") ? "SELECT/v1" : null,
    grounding: "inline or ground",
    automaticDelivery: false,
  };
}
const pagination = z.object({ limit: natural.min(1).max(50).default(8), cursor: id.optional() });
interface Lease {
  id: string;
  principal: string;
  query: string;
  epoch: number;
  cut: number;
  items: string;
  expires: number;
}
interface Page {
  items: unknown[];
  next?: string;
  truncated: boolean;
  selection?: string;
  view?: string;
}
const allItems = (items: unknown[]): Page => ({ items, truncated: false });
function page(ctx: Context, v: Vault, call: Call, items?: unknown[]): Page {
  const { db, access, now } = ctx;
  const { cursor, limit } = parse(pagination, call.params);
  const fingerprint = mac(ctx.project.key, [call.op, { ...call.params, cursor: undefined }, v.incarnation]);
  const a = v.alias;
  let key = uid(),
    offset = 0,
    view = call.view;
  if (cursor) {
    const lease = row<Lease & { offset: number }>(
      db,
      "SELECT l.*,c.offset FROM " + a + ".leases l JOIN " + a + ".cursors c ON c.lease=l.id WHERE c.id=?",
      cursor,
    );
    expect(
      lease &&
        lease.principal === access.key &&
        lease.query === fingerprint &&
        lease.epoch === v.epoch &&
        lease.expires > now &&
        (!view || view === lease.id),
      "STALE_VIEW",
    );
    items = JSON.parse(lease.items) as unknown[];
    offset = lease.offset;
    key = lease.id;
    view = key;
  } else {
    expect(items);
    if (items.length > limit || call.op === "select") {
      const value = canonical(items);
      expect(Buffer.byteLength(value) <= 4 * 1024 * 1024, "LIMIT");
      const count = Number(
        db.prepare("SELECT count(*) AS n FROM " + a + ".leases WHERE principal=?").get(access.key)?.n,
      );
      expect(count < 32, "BUSY");
      run(
        db,
        "INSERT INTO " + a + ".leases VALUES(?,?,?,?,?,?,?)",
        key,
        access.key,
        fingerprint,
        v.epoch,
        v.cut,
        value,
        now + 60000,
      );
      view = key;
    }
  }
  const truncated = items.length > offset + limit;
  const next = truncated ? uid() : undefined;
  if (next) run(db, "INSERT INTO " + a + ".cursors VALUES(?,?,?)", next, key, offset + limit);
  return {
    items: items.slice(offset, offset + limit),
    next,
    truncated,
    view,
    selection: call.op === "select" ? key : undefined,
  };
}

const filters = z
  .object({
    session: id.optional(),
    scope: id.optional(),
    run: id.optional(),
    kinds: z.array(id).max(32).optional(),
    after: natural.optional(),
    before: natural.optional(),
    selection: id.optional(),
    terms: terms.optional(),
  })
  .strict();
function find(ctx: Context, v: Vault, m: Model, p: z.infer<typeof filters>) {
  let candidates = p.terms ? search(ctx, v, p.terms).map((r) => m.byId.get(r.eid)!) : m.events;
  if (p.selection) {
    const lease = row<Lease>(
      ctx.db,
      "SELECT * FROM " + v.alias + ".leases WHERE id=? AND principal=? AND epoch=? AND expires>?",
      p.selection,
      ctx.access.key,
      v.epoch,
      ctx.now,
    );
    expect(lease, "STALE_VIEW");
    const members = new Set(JSON.parse(lease.items).map((r: { ref: string }) => r.ref));
    candidates = candidates.filter((e) => members.has(e.ref));
  }
  return candidates.filter(
    (e) =>
      (!p.run || p.run === e.run) &&
      (!p.session || p.session === e.sid) &&
      (!p.scope || p.scope === e.scope) &&
      (!p.kinds || p.kinds.includes(e.kind)) &&
      (p.after === undefined || e.observed > p.after) &&
      (p.before === undefined || e.observed < p.before),
  );
}
function history(ctx: Context, v: Vault, call: Call): Page {
  permit(ctx, "read");
  const { limit, cursor, ...p } = call.params;
  if (cursor !== undefined) return page(ctx, v, call);
  expect(!call.view, "STALE_VIEW");
  if (call.op === "read") return allItems([evidence(ctx, v, call.params)]);
  if (call.op === "sessions") return page(ctx, v, call, sessionCatalog(ctx, v, parse(sessionFilters, p)));
  if (call.op === "describe")
    return allItems([
      {
        columns,
        ordinal: "dense per admitted session",
        observed_at: "Unix milliseconds",
        limitations:
          "Every row is a witness. Null text means withheld, binary or metadata only. Unknown launcher coverage.",
      },
    ]);
  if ((call.op === "select" || call.op === "search") && !p.selection) {
    const q = parse(filters, p);
    if (call.op === "search") expect(q.terms);
    return page(ctx, v, call, indexedCards(ctx, v, q));
  }
  const session =
    (call.op === "turns" || call.op === "query") && p.session !== undefined ? parse(id, p.session) : undefined;
  const m = projectModel(ctx, v, session);
  const l = m.logical;
  const paged = (items: unknown[]) => page(ctx, v, call, items);
  switch (call.op) {
    case "turns": {
      const f = parse(
        z
          .object({
            session: id,
            first: natural.optional(),
            last: natural.optional(),
            verbatim: z.boolean().default(false),
          })
          .strict(),
        p,
      );
      return paged(
        l.turns
          .filter(
            (t) =>
              t.session_ref === f.session &&
              t.last_ordinal >= (f.first ?? 0) &&
              t.first_ordinal <= (f.last ?? Infinity),
          )
          .map((t) => ({
            ...t,
            events: l.events
              .filter((e) => e.turn_ref === t.turn_ref)
              .map((e) => {
                if (!f.verbatim) return { ...e, text: undefined };
                return e;
              }),
          })),
      );
    }
    case "select":
    case "search": {
      if (call.op === "search") expect(p.terms);
      const q = parse(filters, p);
      return paged(find(ctx, v, m, q).map(hitCards(ctx, v, q.terms)));
    }
    case "neighbors": {
      const q = parse(
        z
          .object({
            ref: refSchema,
            direction: z.enum(["in", "out", "both"]).default("both"),
            relations: z.array(id).max(16).optional(),
          })
          .strict(),
        p,
      );
      lookup(ctx, v, q.ref);
      return paged(
        l.links.filter(
          (edge) =>
            (!q.relations || q.relations.includes(edge.relation)) &&
            ((q.direction !== "in" && edge.source === q.ref) || (q.direction !== "out" && edge.target === q.ref)),
        ),
      );
    }
    case "sources": {
      const q = parse(
        z
          .object({
            module: z.string().max(256).optional(),
            resource: z.string().max(192).optional(),
            revision: id.optional(),
            relation: id.optional(),
          })
          .strict(),
        p,
      );
      expect(q.resource || q.module);
      return paged(
        m.sources
          .filter(
            (x) =>
              (!q.resource || x.resource_ref === q.resource) &&
              (!q.module || x.module_ref === q.module) &&
              (!q.revision || x.revision_ref === q.revision) &&
              (!q.relation || x.relation === q.relation),
          )
          .sort((a, b) => a.row_ref.localeCompare(b.row_ref)),
      );
    }
    case "coverage":
      return paged([
        ...l.coverage,
        {
          state: "unknown",
          reason: "outside launcher",
          missingGrounding: l.actions.filter((a) => a.grounding_status === "unreported").length,
        },
      ]);
    case "query": {
      const { session: _, ...sql } = call.params;
      // Session-local windows must never imply global claim validity.
      return allItems([query(sql, { ...l, claims: enabled(ctx, "state") && !session ? beliefs(ctx, m) : [] })]);
    }
    case "state":
      return paged(state(ctx, v, m, p));
    case "score":
      return allItems([scoreModules(m, parse(topicInput, call.params))]);
    case "suggest":
      return allItems([suggest(ctx, v, m, call.params)]);
    case "packet":
      return allItems([packet(ctx, v, m)]);
    case "investigate": {
      const f = parse(
        z.object({ terms, depth: natural.max(2).default(2), budget: natural.max(20).default(20) }).strict(),
        p,
      );
      const seen = new Set<string>();
      const roots = new Set<string>();
      const frontier = find(ctx, v, m, { terms: f.terms }).map((e) => ({ eid: e.eid, depth: 0 }));
      const render = hitCards(ctx, v, f.terms);
      const evidence = [];
      while (frontier.length && evidence.length < f.budget) {
        const item = frontier.shift()!;
        if (seen.has(item.eid)) continue;
        const e = m.byId.get(item.eid)!;
        seen.add(item.eid);
        if (e.fields.root) roots.add(e.fields.root);
        evidence.push({ ...(item.depth ? card(e) : render(e)), depth: item.depth });
        if (item.depth < f.depth)
          for (const l of m.links.filter((l) => l.source === item.eid))
            frontier.push({ eid: l.target, depth: item.depth + 1 });
      }
      return allItems([
        {
          evidence,
          roots: roots.size,
          exhausted: frontier.length > 0,
          operations: seen.size,
          coverage: "partial",
          delegation: false,
        },
      ]);
    }
    default:
      throw new Fault("UNSUPPORTED");
  }
}

function archive(ctx: Context, call: Call, view: Audience): Page {
  const write = Object.hasOwn(writeOps, call.op);
  expect(ctx.access.audiences.includes(view), "UNAUTHENTICATED");
  if (write) expect(view === "owner", "UNAUTHENTICATED");
  if (view === "project") expect(enabled(ctx, "team"), "UNSUPPORTED");
  const v = attach(ctx, view, true);
  const shared =
    view === "owner" &&
    (enabled(ctx, "share") || row(ctx.db, "SELECT 1 FROM released WHERE owner=? LIMIT 1", v.audience))
      ? attach(ctx, "project", true)
      : undefined;
  if (shared) sweep(ctx, shared);
  sweep(ctx, v, shared);
  const finish = (page: Page) => {
    page.view ??= mac(ctx.project.key, [ctx.access.key, v.epoch, v.cut, v.incarnation, call.op, call.params]);
    return page;
  };
  if (write) return finish(allItems([admit(ctx, v, shared, call)]));
  if (call.op === "purge") return finish(allItems([{ swept: true }]));
  if (call.op === "rotate" || call.op === "rebuild")
    return finish(allItems([rebuild(ctx, v, call.op === "rotate")]));
  if (call.op === "exposure") {
    const p = parse(
      z.object({ token: id, phase: z.enum(["offered", "approved", "included", "submitted", "unknown"]) }).strict(),
      call.params,
    );
    expect(
      row(
        ctx.db,
        "SELECT 1 FROM " + v.alias + ".exposure WHERE packet=? AND principal=? AND cut=? AND phase='built'",
        p.token,
        ctx.access.key,
        v.cut,
      ),
      "STALE_VIEW",
    );
    run(
      ctx.db,
      "INSERT INTO " + v.alias + ".exposure VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING",
      p.token,
      ctx.access.key,
      v.cut,
      p.phase,
      ctx.now,
    );
    return finish(allItems([{ phase: p.phase }]));
  }
  return finish(history(ctx, v, call));
}

export interface Answer extends Page {
  schema: string;
  requestId: string;
  asOf: number;
  coverage: string;
  warnings: string[];
}
export function execute(home: string, token: string, raw: unknown, clock: () => number = Date.now): Answer {
  const call = parse(request, raw);
  const db = openAuthority(home);
  try {
    return atomic(db, () => {
      const ctx = authenticate(db, home, token, clock());
      const caps = capabilities(ctx);
      expect(caps.operations.includes(call.op), "UNSUPPORTED");
      const { audience: selection = "owner", ...params } = call.params;
      const view = parse(audience, selection);
      const op = { ...call, params };
      let result: Page;
      if (op.op === "capabilities") result = allItems([caps]);
      else if (Object.hasOwn(coordinationOps, op.op)) result = allItems([control(ctx, op)]);
      else result = archive(ctx, op, view);
      const answer = {
        schema,
        requestId: call.requestId,
        asOf: ctx.now,
        coverage: "observable admitted events only",
        warnings: [],
        ...result,
      };
      expect(Buffer.byteLength(canonical(answer)) <= 512 * 1024, "LIMIT");
      const now = clock();
      expect(ctx.access.expires > now, "REAUTHORIZE");
      for (const { name } of rows<{ name: string }>(db, "PRAGMA database_list")) {
        if (name === "personal" || name === "team") {
          expect(!row(db, "SELECT 1 FROM " + name + ".events WHERE expires<=?", now), "STALE_VIEW");
        }
      }
      return answer;
    });
  } finally {
    db.close();
  }
}
