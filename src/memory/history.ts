import { z } from "zod";
import { type Audience, type Context, type Role, canonical, check, count, key, kinds, tag, uid } from "./trust.js";
import {
  type EventInput,
  type Fields,
  type Meta,
  assertion,
  capture,
  grounding,
  nativeOrigin,
  pointer,
  ref,
  scope,
} from "./events.js";
import { type Vault, chunkSize, share, withVault } from "./vault.js";
import { card, filter, packet, search, suggest } from "./feedback.js";
import { graph, projection, rankModules, records, schema } from "./projection.js";
import { runQuery } from "./query.js";
import { investigate } from "./investigation.js";

const trusted = new Set(["dispatch", "result", "failure", "measurement", "denial", "read"]);
const internal = new Set(["claim", "challenge", "declaration", "association", "journal", "report"]);
const observational = new Set([
  "input",
  "response",
  "proposal",
  "opened",
  "aborted",
  "compacted",
  "resumed",
  "closed",
  "gap",
  "timeout",
  "observation",
  "returned",
  "stopped",
]);
const label = z.string().min(1).max(256);
const immutable = z.object({ ref }).strict();
const grantOps = {
  read: [
    "sessions",
    "turns",
    "search",
    "read",
    "neighbors",
    "select",
    "describe",
    "query",
    "state",
    "suggest",
    "coverage",
    "sources",
    "packet",
    "rankModules",
    "investigate",
  ],
  capture: ["capture", "batch", "sealStream", "checkReceipt", "reconcile"],
  report: ["report", "ground", "challenge"],
  release: ["publishEvidence"],
  erase: ["withdrawEvidence", "denySource", "sweep"],
  curate: ["associate"],
  experiment: ["recordExposure"],
  import: ["startFeed", "importPage", "backfillPlan"],
};
export const permissions = new Map<string, Role>(
  Object.entries(grantOps).flatMap(([role, ops]) => ops.map((op) => [op, role as Role]))
);
const flag: Record<string, string> = {
  query: "sql",
  state: "graph",
  suggest: "graph",
  packet: "packets",
  rankModules: "topics",
  publishEvidence: "share",
  recordExposure: "exposure",
};

export function allowed(ctx: Context, op: string) {
  const role = permissions.get(op);
  if (!role || !ctx.grant.roles.includes(role)) return false;
  const enabled = new Set<string>(ctx.policy.features);
  if (flag[op] && !enabled.has(flag[op])) return false;
  if (op === "packet" && (!enabled.has("graph") || !ctx.grant.roles.includes("experiment"))) return false;
  if (role === "capture" || role === "report" || role === "curate" || role === "import")
    return enabled.has("capture");
  return true;
}

function insert(v: Vault, team: Vault | undefined, input: EventInput, nonce: string, witness: string) {
  const receipt = v.append(input, nonce, witness);
  if (!receipt.ref || !team) return receipt;
  const { grant, policy } = v.ctx;
  if (grant.standing.includes(input.kind) && policy.standing.includes(input.kind)) {
    const publication = share(v, team, receipt.ref);
    return { ...receipt, publication };
  }
  return receipt;
}
function observe(v: Vault, team: Vault | undefined, p: unknown, requestId: string) {
  const input = capture.parse(p);
  check(!internal.has(input.kind) && (trusted.has(input.kind) || observational.has(input.kind)));
  if (trusted.has(input.kind)) v.ctx.require("executor");
  return insert(v, team, input, requestId, trusted.has(input.kind) ? "executor" : "host");
}
export function hostObservation(ctx: Context, input: EventInput, nonce: string) {
  ctx.require("capture");
  check(ctx.grant.destination === "host" && ctx.policy.features.includes("host"), "UNSUPPORTED");
  const publish =
    ctx.policy.features.includes("share") &&
    ctx.policy.standing.includes(input.kind) &&
    ctx.grant.standing.includes(input.kind);
  return withVault(ctx, "private", publish, (v, team) => insert(v, team, capture.parse(input), nonce, "host"));
}
function report(v: Vault, team: Vault | undefined, op: string, params: unknown, requestId: string) {
  const action = key;
  let input: EventInput;
  const native = "declaration:" + requestId;
  if (op === "report") {
    const p = z
      .object({
        statement: z.string().min(1).max(2048),
        claim: assertion.optional(),
        links: z.array(ref).max(32).default([]),
      })
      .strict()
      .parse(params);
    input = {
      native,
      kind: p.claim ? "claim" : "report",
      body: { type: "text", value: p.statement, fidelity: "exact" },
      claim: p.claim,
      links: p.links.map((id) => ({ ref: id, relation: "based_on" })),
    };
  } else if (op === "challenge") {
    const p = z
      .object({ claim: ref, reason: label, citations: z.array(ref).max(32).default([]) })
      .strict()
      .parse(params);
    input = {
      native,
      kind: "challenge",
      objection: { claim: p.claim, reason: p.reason },
      body: { type: "text", value: p.reason, fidelity: "exact" },
      links: p.citations.map((id) => ({ ref: id, relation: "based_on" })),
    };
  } else if (op === "ground") {
    const p = z.object({ action, grounding, replaces: ref.optional() }).strict().parse(params);
    const proposals = v.ctx.db.all<{ ref: string; fields: string }>(
      "SELECT ref,fields FROM " +
        v.name +
        ".events WHERE sid=? AND action=? AND kind IN ('proposal','declaration') ORDER BY seq",
      v.sid,
      p.action
    );
    check(proposals.length, "UNAVAILABLE");
    const effective = proposals.filter((row) => (JSON.parse(row.fields) as Fields).grounding).at(-1);
    // Compare-and-set the effective declaration. A retry of a committed correction remains idempotent.
    const prior = v.ctx.db.one("SELECT 1 FROM " + v.name + ".receipts WHERE sid=? AND nonce=?", v.sid, requestId);
    check(prior || p.replaces === effective?.ref, "FENCED");
    const original: Fields = JSON.parse(proposals[0].fields);
    input = {
      native,
      kind: "declaration",
      ...p,
      targets: original.targets,
      links: [{ ref: proposals[0].ref, relation: "based_on" }],
    };
  } else {
    const p = z
      .object({ module: z.string().regex(/^[a-z0-9-]+@[a-z0-9-]+$/), pointer })
      .strict()
      .parse(params);
    input = { native, kind: "association", association: p };
  }
  return insert(v, team, input, requestId, "report");
}

function erase(v: Vault, team: Vault | undefined, op: string, params: unknown) {
  const { ctx } = v;
  let target: string | undefined;
  if (op === "denySource") {
    const { native } = z.object({ native: key }).strict().parse(params);
    const origin = nativeOrigin(ctx, native);
    ctx.db.run("INSERT INTO denied VALUES(?,?) ON CONFLICT DO NOTHING", v.part.id, origin);
    target = ctx.db.one<{ ref: string }>("SELECT ref FROM " + v.name + ".receipts WHERE origin=?", origin)?.ref;
  } else {
    target = immutable.parse(params).ref;
    check(target.startsWith(v.base + "/e/"), "UNAVAILABLE");
  }
  if (target) {
    check(
      !ctx.db.one("SELECT 1 FROM " + v.name + ".events WHERE ref=? AND actor!=?", target, ctx.grant.actor),
      "UNAVAILABLE"
    );
    const removed = v.erase(target);
    for (const source of [target, ...removed]) {
      const copy = ctx.db.one<{ copy: string }>("SELECT copy FROM releases WHERE origin=?", source)?.copy;
      if (copy && team) team.erase(copy);
    }
  }
  return { state: "withheld", physicalReclamation: "unverified" };
}

const feed = z.object({ workspace: key, sourceEpoch: key }).strict();
function journal(v: Vault, op: string, params: unknown) {
  const { ctx } = v;
  const p = feed.passthrough().parse(params);
  check(ctx.policy.hub?.workspaceId === p.workspace && p.sourceEpoch === ctx.grant.sourceEpoch, "FENCED");
  const id = tag(ctx.secret, "journal", p.workspace, p.sourceEpoch);
  const cursor = ctx.db.one<{ fence: number; after: number; cut: number | null; started: number }>(
    "SELECT * FROM " + v.name + ".feeds WHERE feed=?",
    id
  );
  if (op === "backfillPlan") {
    const q = feed.extend({ after: count, head: count }).parse(params);
    check(q.head >= q.after);
    return {
      source: q.workspace,
      after: q.after,
      head: q.head,
      fidelity: "metadata",
      publication: "private only",
      omissions: "all bodies",
      upperBoundBytes: (q.head - q.after) * 2048,
    };
  }
  if (op === "startFeed") {
    const q = feed.extend({ after: count, head: count.optional(), expected: count }).parse(params);
    check((cursor?.fence ?? 0) === q.expected && (!cursor || cursor.after === q.after), "FENCED");
    if (q.head !== undefined) {
      check(q.head >= q.after && (!cursor?.cut || q.head >= cursor.cut), "FENCED");
      if (!cursor && q.head > q.after) check(ctx.policy.features.includes("backfill"), "UNSUPPORTED");
    }
    const fence = q.expected + 1;
    ctx.db.run(
      "INSERT INTO " +
        v.name +
        ".feeds VALUES(?,?,?,?,?) ON CONFLICT(feed) DO UPDATE SET fence=excluded.fence,cut=excluded.cut",
      id,
      fence,
      q.after,
      q.head ?? null,
      q.after
    );
    v.changed = true;
    return { fence, after: q.after };
  }
  const page = feed
    .extend({
      fence: count,
      head: count.optional(),
      events: z
        .array(
          z
            .object({
              sequence: count.positive(),
              eventId: key,
              type: key,
            })
            .strict()
        )
        .max(100),
    })
    .parse(params);
  check(cursor && cursor.fence === page.fence, "FENCED");
  let after = cursor.after;
  const head = page.head ?? cursor.cut;
  if (head !== null) check(head >= after && head >= (cursor.cut ?? 0), "FENCED");
  let last = 0;
  for (const event of page.events) {
    check(
      event.sequence > last && event.sequence <= after + 1 && (head === null || event.sequence <= head),
      "RESYNC"
    );
    const native = tag(ctx.secret, "journal-event", id, event.sequence);
    v.append(
      { native, position: event.sequence - cursor.started, kind: "journal", step: event.eventId, call: event.type },
      native,
      "journal",
      { sid: id, origin: native }
    );
    after = Math.max(after, event.sequence);
    last = event.sequence;
  }
  ctx.db.run("UPDATE " + v.name + ".feeds SET after=?,cut=? WHERE feed=?", after, head, id);
  v.changed = true;
  return { after, head, coverage: after === head ? "closed metadata interval" : "open" };
}

type Page = {
  id: string;
  cut: number;
  epoch: number;
  reader: string;
  filter: string;
  op: string;
  offset: number;
  expires: number;
  selected: string | null;
};
const pageArgs = z
  .object({ cursor: key.optional(), limit: count.min(1).max(50).default(8), selection: key.optional() })
  .passthrough();
function read(v: Vault, op: string, input: unknown) {
  const { ctx } = v;
  const { cursor, limit, selection, ...params } = pageArgs.parse(input);
  const db = ctx.db;
  const now = ctx.now();
  const reader = tag(
    ctx.secret,
    "reader",
    ctx.id,
    ctx.epoch,
    ctx.grant.destination,
    v.part.incarnation,
    scope(ctx)
  );
  const fingerprint = tag(ctx.secret, op, params, limit, selection);
  db.run("DELETE FROM " + v.name + ".views WHERE expires<=?", now);
  const barrier = Number(v.barrier());
  function view(id: string) {
    const row = db.one<Page>(
      "SELECT * FROM " + v.name + ".views WHERE id=? AND reader=? AND epoch=? AND expires>?",
      id,
      reader,
      barrier,
      ctx.now()
    );
    check(row, "STALE_VIEW");
    return row;
  }
  const previous = cursor ? view(cursor) : undefined;
  const selected = selection ? view(selection) : undefined;
  if (previous) check(previous.filter === fingerprint && previous.op === op, "STALE_VIEW");
  if (selected)
    check(
      selected.op === "select" &&
        selected.selected &&
        ["search", "turns", "query", "neighbors", "sources", "investigate"].includes(op),
      "STALE_VIEW"
    );
  const cut =
    previous?.cut ??
    selected?.cut ??
    Number(db.one("SELECT coalesce(max(seq),0) AS n FROM " + v.name + ".events")!.n);
  const visible = selected?.selected ? new Set<string>(JSON.parse(selected.selected)) : null;
  const start = previous?.offset ?? 0;
  const expires = Math.min(
    previous?.expires ?? now + 60000,
    selected?.expires ?? now + 60000,
    ctx.grant.expires,
    v.earliest
  );
  function save(offset: number, ids?: string[]) {
    const id = uid();
    db.run(
      "INSERT INTO " + v.name + ".views VALUES(?,?,?,?,?,?,?,?,?)",
      id,
      reader,
      op,
      fingerprint,
      cut,
      barrier,
      expires,
      offset,
      ids ? JSON.stringify(ids) : null
    );
    return id;
  }
  let items: unknown[] = [];
  let next: string | undefined;
  let warnings: string[] = [];
  let resultSelection: string | undefined;
  const coverage = { population: "authorized streams", state: "partial", roster: "unknown", absenceProven: false };
  if (op === "read") {
    const p = immutable
      .extend({
        lo: count.default(0),
        hi: count.optional(),
        encoding: z.enum(["text", "base64"]).default("base64"),
      })
      .parse(params);
    if (p.hi !== undefined) check(p.lo <= p.hi && p.hi - p.lo <= chunkSize, "LIMIT");
    const e = v.event(p.ref);
    const bytes = v.bytes(e);
    const hi = p.hi ?? Math.min(bytes.length, p.lo + chunkSize);
    check(p.lo <= hi && hi <= bytes.length);
    const range = bytes.subarray(p.lo, hi);
    let value: string;
    if (p.encoding === "base64") value = range.toString("base64");
    else {
      try {
        value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(range);
      } catch {
        check(false, "BYTE_BOUNDARY");
      }
    }
    items = [
      {
        ref: e.ref,
        range: [p.lo, hi],
        total: bytes.length,
        more: hi < bytes.length,
        digest: e.digest,
        fidelity: e.fidelity,
        role: e.role,
        kind: e.kind,
        observedAt: e.at,
        scope: e.scope,
        run: e.run,
        encoding: p.encoding,
        value,
        links: db.all("SELECT relation,target FROM " + v.name + ".links WHERE source=?", e.ref),
      },
    ];
  } else if (op === "investigate") {
    check(visible);
    items = [investigate(v, visible, params)];
  } else if (op === "describe") {
    z.object({}).strict().parse(params);
    items = [
      {
        schema,
        units: "milliseconds UTC, zero-based byte offsets",
        example: "SELECT kind,count(*) AS n FROM events GROUP BY kind LIMIT 25",
        limitation: "Only quoted, authorized excerpts. SQL text can be shorter than the admitted body.",
      },
    ];
  } else if (op === "search" || op === "select") {
    const p = filter.parse(params);
    if (op === "search") check(p.terms);
    // Later rows can change FTS5 corpus statistics, even with a sequence filter.
    // Carry the frozen order, never recalculate page two against a changed index.
    const matches = previous?.selected
      ? (JSON.parse(previous.selected) as string[]).map((id) => v.event(id))
      : search(v, cut, p).filter((r) => !visible || visible.has(r.ref));
    check(matches.length <= 2000, "LIMIT");
    if (op === "select")
      resultSelection = save(
        0,
        matches.map((r) => r.ref)
      );
    items = matches.slice(start, start + limit).map((r) => card(v, r, p.terms));
    if (matches.length > start + limit)
      next = save(
        start + limit,
        matches.map((r) => r.ref)
      );
  } else {
    const rows = records(v, cut, visible);
    const claims = ctx.policy.features.includes("graph") ? graph(v, rows) : [];
    const tables = projection(v, rows, claims);
    warnings = tables.coverage.filter((r) => r.state !== "closed").length ? ["Incomplete or open streams."] : [];
    if (op === "sessions") {
      const p = z
        .object({
          actor: key.optional(),
          task: key.optional(),
          run: key.optional(),
          after: count.optional(),
          before: count.optional(),
        })
        .strict()
        .parse(params);
      items = tables.sessions.filter(
        (x) =>
          (!p.actor || x.actor_ref === p.actor) &&
          (!p.task || x.task_ref === p.task) &&
          (!p.run || x.run_ref === p.run) &&
          Number(x.started) >= (p.after ?? 0) &&
          Number(x.started) < (p.before ?? Number.MAX_SAFE_INTEGER)
      );
    } else if (op === "turns") {
      const p = z
        .object({
          session: key,
          first: count.optional(),
          last: count.optional(),
          verbatim: z.boolean().default(false),
        })
        .strict()
        .parse(params);
      const window = tables.turns.filter(
        (t) =>
          t.session_ref === p.session &&
          Number(t.last_ordinal) >= (p.first ?? 0) &&
          Number(t.first_ordinal) <= (p.last ?? Number.MAX_SAFE_INTEGER)
      );
      let budget = 65536;
      const index = new Map(rows.map((row) => [row.ref, row]));
      items = window.map((t, i) => {
        if (i < start || i >= start + limit) return null;
        const members = tables.events
          .filter((e) => e.session_ref === p.session && e.turn_ref === t.turn_ref)
          .map((e) => {
            const row = index.get(String(e.ref))!;
            const member = { ...e, text: undefined };
            if (!p.verbatim) return member;
            if (row.size === null) return { ...member, omission: "metadata only" };
            if (row.size > budget) return { ...member, omission: "read separately by byte range", total: row.size };
            budget -= row.size;
            const body = v.bytes(row);
            return row.media === "binary"
              ? { ...member, base64: body.toString("base64"), digest: row.digest }
              : { ...member, text: body.toString("utf8"), digest: row.digest };
          });
        return { ...t, members };
      });
    } else if (op === "neighbors") {
      const p = immutable
        .extend({ direction: z.enum(["in", "out", "both"]).default("both"), relations: key.array().optional() })
        .parse(params);
      check(
        rows.some((x) => x.ref === p.ref),
        "UNAVAILABLE"
      );
      items = tables.links.filter(
        (l) =>
          ((p.direction !== "in" && l.source === p.ref) || (p.direction !== "out" && l.target === p.ref)) &&
          (!p.relations || p.relations.includes(String(l.relation)))
      );
    } else if (op === "sources") {
      const p = z
        .object({
          resource: z.string().optional(),
          module: z.string().optional(),
          revision: key.optional(),
          relation: key.optional(),
        })
        .strict()
        .parse(params);
      check(p.resource || p.module);
      items = [...tables.action_sources, ...tables.module_links.filter((x) => x.relation === "curated")].filter(
        (row) =>
          (!p.resource || row.resource_ref === p.resource) &&
          (!p.module || row.module_ref === p.module) &&
          (!p.revision || row.revision_ref === p.revision) &&
          (!p.relation || row.relation === p.relation)
      );
    } else if (op === "coverage") {
      z.object({}).strict().parse(params);
      items = [...tables.coverage, ...tables.actions.filter((row) => row.grounding_status === "unreported")];
    } else if (op === "query") items = runQuery(tables, params);
    else if (op === "rankModules") items = rankModules(tables, params);
    else if (op === "state") {
      const p = z
        .object({ kind: z.enum(["claims", "entities", "constraints", "unresolved", "changes"]).default("claims") })
        .strict()
        .parse(params);
      if (p.kind === "entities")
        items = claims.map((c) => ({ entity: c.subject, property: c.predicate, basis: c.ref }));
      else if (p.kind === "constraints") items = claims.filter((c) => c.status === "verified");
      else if (p.kind === "changes") items = claims.filter((c) => c.basis);
      else if (p.kind === "unresolved") items = claims.filter((c) => c.status !== "verified");
      else items = claims;
    } else if (op === "suggest") items = [suggest(v, rows, claims, cut, params)];
    else if (op === "packet") {
      const p = z.object({ contextEpoch: count }).strict().parse(params);
      items = [packet(v, claims, cut, p.contextEpoch)];
    } else check(false, "UNSUPPORTED");
    if (op !== "query") {
      if (items.length > start + limit) next = save(start + limit);
      items = items.slice(start, start + limit);
    }
  }
  check(ctx.now() < expires, "STALE_VIEW");
  check(Buffer.byteLength(JSON.stringify(items)) <= 256 * 1024, "LIMIT");
  const viewToken = tag(ctx.secret, reader, cut, barrier, fingerprint);
  return {
    view: viewToken,
    asOf: now,
    items,
    coverage,
    next,
    selection: resultSelection,
    truncated: Boolean(next),
    warnings,
  };
}

export function history(ctx: Context, audience: Audience, op: string, params: unknown, requestId: string) {
  check(allowed(ctx, op), "UNSUPPORTED");
  const role = permissions.get(op)!;
  if (audience === "project" && role !== "read" && role !== "erase" && role !== "experiment") {
    check(
      ["report", "curate"].includes(role) &&
        ctx.grant.roles.includes("release") &&
        ctx.policy.features.includes("share"),
      "UNSUPPORTED"
    );
  }
  const standing =
    ctx.policy.features.includes("share") && ctx.grant.standing.some((k) => ctx.policy.standing.includes(k));
  const secondary =
    role === "erase" || role === "release" || (standing && ["report", "capture", "curate"].includes(role));
  return withVault(
    ctx,
    audience,
    secondary,
    (v, team) => {
      if (role === "read") return read(v, op, params);
      if (op === "checkReceipt") {
        const { native } = z.object({ native: key }).strict().parse(params);
        const receipt = ctx.db.one(
          "SELECT ref,position,end FROM " + v.name + ".receipts WHERE origin=? AND sid=?",
          nativeOrigin(ctx, native),
          v.sid
        );
        return receipt ? { ...receipt, state: receipt.ref ? "admitted" : "withheld" } : { state: "unknown" };
      }
      if (op === "reconcile") {
        z.object({}).strict().parse(params);
        const row = ctx.db.one("SELECT next,epoch,closed FROM " + v.name + ".streams WHERE sid=?", v.sid);
        return row ?? { next: 1, epoch: 0, closed: null };
      }
      if (op === "capture") return observe(v, team, params, requestId);
      if (op === "batch") {
        const p = z
          .object({ events: z.array(capture).min(1).max(128) })
          .strict()
          .parse(params);
        return p.events.map((event, i) => observe(v, team, event, requestId + "." + i));
      }
      if (op === "sealStream") {
        const p = z
          .object({ native: key, aborted: z.boolean().default(false) })
          .strict()
          .parse(params);
        return observe(v, team, { native: p.native, kind: p.aborted ? "aborted" : "closed" }, requestId);
      }
      if (role === "report" || role === "curate") return report(v, team, op, params, requestId);
      if (op === "publishEvidence") {
        check(team);
        return { ref: share(v, team, immutable.parse(params).ref) };
      }
      if (op === "sweep") return { logical: "current", physical: "unverified" };
      if (role === "erase") return erase(v, team, op, params);
      if (role === "import") return journal(v, op, params);
      if (op === "recordExposure") {
        const p = z
          .object({
            packet: key,
            attempt: key,
            stage: z.enum(["offered", "approved", "included", "submitted", "unknown"]),
          })
          .strict()
          .parse(params);
        ctx.require("executor");
        ctx.db.run(
          "INSERT INTO " + v.name + ".exposures VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING",
          p.packet,
          ctx.id,
          p.stage,
          ctx.now(),
          p.attempt
        );
        v.changed = true;
        return { attempt: p.attempt, stage: p.stage };
      }
      check(false, "UNSUPPORTED");
    },
    ["state", "suggest", "packet", "query"].includes(op)
  );
}
