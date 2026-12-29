import type { Context } from "./authority.js";
import { canonical, expect, hash, id, mac, rows, uid } from "./kernel.js";
import { type Metadata, scope } from "./observations.js";
import { bytes, cite, type Event, type Link, type Vault } from "./vault.js";
import { z } from "zod";

export const columns = {
  sessions: [
    "session_ref",
    "actor_ref",
    "host",
    "run_ref",
    "started",
    "closed",
    "coverage",
    "child",
    "adapter",
    "snapshot",
    "task",
  ],
  turns: ["session_ref", "turn_ref", "first_ordinal", "last_ordinal", "status"],
  events: [
    "ref",
    "session_ref",
    "turn_ref",
    "step_ref",
    "action_ref",
    "call_ref",
    "ordinal",
    "observed_at",
    "kind",
    "provenance",
    "fidelity",
    "scope_ref",
    "run_ref",
    "text",
    "excerpt",
    "epoch",
  ],
  links: ["source", "relation", "target"],
  claims: ["ref", "subject", "predicate", "object", "status", "scope_ref", "expires"],
  coverage: ["session_ref", "kind", "interval_ref", "state", "reason"],
  actions: ["action_ref", "proposal_ref", "declaration_ref", "grounding_status", "result", "outcome_ref"],
  action_sources: [
    "row_ref",
    "action_ref",
    "declaration_ref",
    "module_ref",
    "resource_ref",
    "revision_ref",
    "locator",
    "property",
    "relation",
    "result",
    "basis_ref",
    "mapping_ref",
  ],
  module_links: ["row_ref", "module_ref", "resource_ref", "revision_ref", "relation", "basis_ref", "mapping_ref"],
} as const;

export interface RecordRow extends Event {
  text: string | null;
  ref: string;
  fields: Metadata;
  snippet: string | null;
  ordinal: number;
}
export interface ActionSource {
  row_ref: string;
  action_ref: string | null;
  declaration_ref: string;
  module_ref: string | null;
  resource_ref: string;
  revision_ref: string | null;
  locator: string | null;
  property: string;
  relation: string;
  result: string;
  basis_ref: string;
  mapping_ref: string | null;
}
export interface Session {
  session_ref: string;
  actor_ref: string;
  host: string;
  run_ref: string | null;
  started: number | null;
  closed: number | null;
  coverage: string;
  child: number;
  adapter: string;
  snapshot: string;
  task: string | null;
}
const snippetLimit = 256;
const graphemes = new Intl.Segmenter("und", { granularity: "grapheme" });
function excerpt(s: string | null) {
  if (s == null || Buffer.byteLength(s) <= snippetLimit) return s;
  let output = "";
  for (const { segment } of graphemes.segment(s)) {
    if (Buffer.byteLength(output + segment) > snippetLimit) break;
    output += segment;
  }
  return output;
}

export const sessionFilters = z
  .object({
    actor: id.optional(),
    task: id.optional(),
    run: id.optional(),
    host: id.optional(),
  })
  .strict();

// Build the session catalog directly in the authorized database, so a single
// long session cannot make all the other sessions undiscoverable.
export function sessionCatalog(
  ctx: Context,
  v: Vault,
  filter: z.infer<typeof sessionFilters> = {},
  session?: string,
) {
  const a = v.alias;
  const where: string[] = [];
  const args: string[] = [];
  for (const [name, value] of Object.entries({ ...filter, sid: session })) {
    if (value !== undefined) {
      where.push("s." + name + "=?");
      args.push(value);
    }
  }
  const result = rows<Session>(
    ctx.db,
    `
    WITH terminal AS (
      SELECT DISTINCT coalesce(call,action) AS terminal_id
      FROM ${a}.events WHERE kind IN ('result','host_result','permission_denied','tool_error')
    )
    SELECT s.sid AS session_ref,s.actor AS actor_ref,s.host,s.run AS run_ref,s.child,s.adapter,s.snapshot,s.task,
      min(CASE WHEN e.kind='session_start' THEN e.observed END) AS started,
      CASE WHEN s.closed=1 THEN max(CASE WHEN e.kind='close' THEN e.observed END) END AS closed,
      CASE WHEN s.partial=1 OR s.closed=0 OR max(e.kind='session_start')=0 OR max(e.kind='close')=0
          OR max(e.kind IN ('gap','aborted') OR json_extract(e.meta,'$.coverage') IS NOT NULL
            OR (e.kind='proposal' AND t.terminal_id IS NULL))
        THEN 'partial' ELSE 'observed interval' END AS coverage
    FROM ${a}.streams s JOIN ${a}.events e ON e.sid=s.sid
    LEFT JOIN terminal t ON t.terminal_id=coalesce(e.call,e.action)
    ${where.length ? "WHERE " + where.join(" AND ") : ""}
    GROUP BY s.sid ORDER BY s.sid LIMIT 2001`,
    ...args,
  );
  expect(result.length <= 2000, "LIMIT");
  return result;
}

export function projectModel(ctx: Context, v: Vault, session?: string) {
  const { db } = ctx;
  const a = v.alias;
  const events = rows<RecordRow>(
    db,
    "SELECT e.*,substr(s.text,1,257) AS text FROM " +
      a +
      ".events e LEFT JOIN " +
      a +
      ".search s ON s.rowid=e.seq WHERE (? IS NULL OR e.sid=?) ORDER BY e.seq LIMIT 2001",
    session ?? null,
    session ?? null,
  );
  expect(events.length <= 2000, "LIMIT");
  const ordinals = new Map<string, number>();
  const byId = new Map<string, RecordRow>();
  const terminals = new Set<string>();
  const terminalActions = new Set<string>();
  const problems = new Map<string, Set<string>>();
  for (const e of events) {
    if (e.format === "text") expect(e.text != null, "INCOMPLETE");
    e.snippet = excerpt(e.text);
    e.text = null;
    e.ref = cite(v, e.eid);
    e.fields = JSON.parse(e.meta);
    e.ordinal = (ordinals.get(e.sid) ?? 0) + 1;
    ordinals.set(e.sid, e.ordinal);
    byId.set(e.eid, e);
    if (["result", "host_result", "permission_denied", "tool_error"].includes(e.kind)) {
      if (e.call) terminals.add(e.call);
      else if (e.action) terminalActions.add(e.action);
    }
  }
  const links = rows<Link>(
    db,
    "SELECT l.* FROM " +
      a +
      ".edges l JOIN " +
      a +
      ".events x ON x.eid=l.source JOIN " +
      a +
      ".events y ON y.eid=l.target WHERE (? IS NULL OR (x.sid=? AND y.sid=?)) ORDER BY source,target",
    session ?? null,
    session ?? null,
    session ?? null,
  );
  const latest = new Map<string, RecordRow>();
  for (const l of links) {
    if (l.relation !== "declares") continue;
    const next = byId.get(l.source)!;
    if ((latest.get(l.target)?.seq ?? 0) < next.seq) latest.set(l.target, next);
  }
  const sessions = sessionCatalog(ctx, v, {}, session);
  const grouped = new Map<
    string,
    { session_ref: string; turn_ref: string; first_ordinal: number; last_ordinal: number; status: string }
  >();
  const actions = [];
  const sources: ActionSource[] = [];
  function issue(sid: string, reason: string) {
    const gaps = problems.get(sid) ?? new Set();
    gaps.add(reason);
    problems.set(sid, gaps);
  }
  for (const e of events) {
    const incomplete =
      e.kind === "proposal" && !(e.call ? terminals.has(e.call) : e.action && terminalActions.has(e.action));
    if (e.turn) {
      const turn = grouped.get(e.turn) ?? {
        session_ref: e.sid,
        turn_ref: e.turn,
        first_ordinal: e.ordinal,
        last_ordinal: e.ordinal,
        status: "observed",
      };
      turn.last_ordinal = e.ordinal;
      if (incomplete || e.fields.coverage || e.kind === "gap") turn.status = "partial";
      grouped.set(e.turn, turn);
    }
    if (incomplete) issue(e.sid, "missing call result");
    if (e.fields.coverage) issue(e.sid, e.fields.coverage);
    if (e.kind === "gap" || e.kind === "aborted") issue(e.sid, e.kind);
    if (!["proposal", "curate", "document_open"].includes(e.kind)) continue;
    const declaration = latest.get(e.eid) ?? e;
    const grounding = declaration.fields.grounding;
    // Publication can expose the result before the proposal. An action
    // identity is scoped to its stream, independent of release order.
    const related = (o: RecordRow) => e.action && o.action === e.action && o.scope === e.scope;
    const outcomes = events.filter((o) => o.kind === "result" && related(o));
    const denied = events.some((o) => o.kind === "permission_denied" && related(o));
    const resultSet = new Set(outcomes.map((o) => o.fields.outcome!));
    if (denied) resultSet.add("denied");
    const result = resultSet.size > 1 ? "conflicting" : (Array.from(resultSet)[0] ?? "unknown");
    if (e.kind === "proposal") {
      actions.push({
        action_ref: e.action,
        proposal_ref: e.ref,
        declaration_ref: grounding ? declaration.ref : null,
        grounding_status: grounding?.status ?? "unreported",
        result,
        outcome_ref: outcomes.at(-1)?.ref ?? null,
      });
    }
    const pointers =
      grounding?.status === "cited"
        ? grounding.sources
        : e.fields.resource
          ? [
              {
                resource: e.fields.resource,
                revision: e.fields.revision,
                property: "opened",
                target: undefined,
                locator: undefined,
              },
            ]
          : [];
    const dedup = new Set<string>();
    for (const p of pointers) {
      const mappings = e.fields.targets ?? [];
      const target = p.target
        ? mappings.find((t) => t.target === p.target)
        : mappings.length === 1
          ? mappings[0]
          : undefined;
      for (const key of target?.modules.length ? target.modules : [null]) {
        const source = {
          action_ref: e.action,
          declaration_ref: declaration.ref,
          module_ref: key,
          resource_ref: p.resource,
          revision_ref: p.revision ?? null,
          locator: p.locator ?? null,
          property: p.property,
          result,
          relation: e.kind === "curate" ? "curated" : e.kind === "document_open" ? "opened" : "cited",
          basis_ref: e.ref,
          mapping_ref: target?.mapping ?? null,
        };
        const row_ref = mac(ctx.project.key, source);
        if (!dedup.has(row_ref)) sources.push({ row_ref, ...source });
        dedup.add(row_ref);
      }
    }
  }
  const coverage = [];
  const restricted = new Set(
    rows<{ sid: string }>(db, "SELECT sid FROM " + a + ".streams WHERE partial=1").map((r) => r.sid),
  );
  for (const s of sessions) {
    if (restricted.has(s.session_ref)) issue(s.session_ref, "partial retention");
    if (s.started === null) issue(s.session_ref, "start unknown");
    if (s.closed === null) issue(s.session_ref, "open or interrupted");
    const gaps = problems.get(s.session_ref);
    s.coverage = gaps ? "partial" : "observed interval";
    coverage.push({
      session_ref: s.session_ref,
      kind: "observations",
      interval_ref: s.session_ref,
      state: s.coverage,
      reason: gaps ? Array.from(gaps).join(", ") : "launcher roster unknown",
    });
  }
  const logical = {
    sessions,
    turns: [...grouped.values()],
    actions,
    coverage,
    events: events.map((e) => ({
      ref: e.ref,
      session_ref: e.sid,
      turn_ref: e.turn,
      step_ref: e.step,
      action_ref: e.action,
      call_ref: e.call,
      ordinal: e.ordinal,
      observed_at: e.observed,
      kind: e.kind,
      provenance: e.witness,
      fidelity: e.fidelity,
      scope_ref: e.scope,
      run_ref: e.run,
      text: e.snippet,
      excerpt: e.nbytes !== null && Buffer.byteLength(e.snippet ?? "") < e.nbytes,
      epoch: e.context,
    })),
    links: links.map((l) => ({ ...l, source: cite(v, l.source), target: cite(v, l.target) })),
    action_sources: sources.filter((s) => s.relation === "cited"),
    module_links: sources.filter((s) => s.module_ref),
  };
  const veto = new Map(
    rows<{ eid: string; status: string }>(db, "SELECT * FROM " + a + ".veto").map((r) => [r.eid, r.status]),
  );
  return { byId, events, logical, links, sources, veto, scope: scope(ctx, v) };
}
export type Model = ReturnType<typeof projectModel>;

export const terms = z.array(z.string().min(1).max(80)).min(1).max(12);
export interface SearchFilter {
  terms?: string[];
  session?: string;
  scope?: string;
  run?: string;
  kinds?: string[];
  after?: number;
  before?: number;
}

const literal = (terms: string[]) => terms.map((t) => '"' + t.replaceAll('"', '""') + '"').join(" OR ");

// Compute boundaries on the complete original text. FTS offsets and the API
// use bytes, whereas Intl.Segmenter.containing accepts UTF-16 code units.
function windowAround(data: Buffer, start: number, end: number) {
  const text = data.toString("utf8");
  const segments = graphemes.segment(text);
  const bounds = (at: number) => {
    if (at === data.length) return [at, at];
    while ((data[at] & 0xc0) === 0x80) at--;
    const index = data.toString("utf8", 0, at).length;
    const part = segments.containing(index)!;
    const lo = at - Buffer.byteLength(text.slice(part.index, index));
    return [lo, lo + Buffer.byteLength(part.segment)];
  };
  const first = bounds(start)[0];
  const last = bounds(end - 1)[1];
  const room = snippetLimit - (last - first);
  if (room < 0) return { snippet: null, lo: first };
  const desired = Math.min(data.length - snippetLimit, Math.max(0, first - Math.floor(room / 2)));
  const [left, right] = bounds(desired);
  const lo = left === desired ? left : right;
  const hi = bounds(Math.min(data.length, lo + snippetLimit))[0];
  return { snippet: data.toString("utf8", lo, hi), lo };
}

// Use the same tokenizer as ranking. A folded string can have a different
// length and a substring can be part of an unrelated token. Restrict the
// highlight to one selected row at a time so long bodies never fill a page.
export function hitCards(ctx: Context, v: Vault, terms?: string[]) {
  if (!terms?.length) return (e: RecordRow) => card(e);
  const query = literal(terms);
  const highlight = (table: "search" | "hit") =>
    ctx.db.prepare(
      "SELECT CAST(highlight(" +
        table +
        ",0,?1,?1) AS BLOB) AS marked FROM " +
        (table === "search" ? v.alias : "temp") +
        "." +
        table +
        " WHERE rowid=?2 AND " +
        table +
        " MATCH ?3",
    );
  const statement = highlight("search");
  return (e: RecordRow) => {
    if (e.nbytes === Buffer.byteLength(e.snippet ?? "")) return card(e);
    const data = bytes(ctx, v, e);
    if (data.length <= snippetLimit) return card(e, data.toString("utf8"));
    const marker = !data.includes(1) ? "\u0001" : !data.includes(2) ? "\u0002" : uid();
    expect(!data.includes(marker), "INCOMPLETE");
    let match;
    if (data.includes(0)) {
      // SQLite highlight truncates inter-token text at NULs. In an ephemeral
      // index an equally wide separator keeps every original byte offset.
      ctx.db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS temp.hit USING fts5(text,tokenize='unicode61')");
      ctx.db
        .prepare("INSERT OR REPLACE INTO temp.hit(rowid,text) VALUES(1,?)")
        .run(data.toString("utf8").replaceAll("\0", " "));
      match = highlight("hit").get(marker, 1, query);
    } else match = statement.get(marker, e.seq, query);
    expect(match?.marked instanceof Uint8Array, "INCOMPLETE");
    const marked = Buffer.from(match.marked.buffer, match.marked.byteOffset, match.marked.byteLength);
    const width = Buffer.byteLength(marker);
    const start = marked.indexOf(marker);
    const end = marked.indexOf(marker, start + width) - width;
    expect(start >= 0 && end > start && end <= data.length, "INCOMPLETE");
    const { snippet, lo } = windowAround(data, start, end);
    return card(e, snippet, lo);
  };
}

// Search the entire exact-audience index, then materialize only hits. A large
// archive must remain discoverable when optional projections hit their limit.
export function indexedCards(ctx: Context, v: Vault, q: SearchFilter) {
  const a = v.alias;
  const condition: string[] = [];
  const bindings: (number | string)[] = [];
  if (q.terms) {
    condition.push("search MATCH ?");
    bindings.push(literal(q.terms));
  }
  for (const [predicate, value] of [
    ["e.sid=?", q.session],
    ["e.scope=?", q.scope],
    ["e.run=?", q.run],
    ["e.observed>?", q.after],
    ["e.observed<?", q.before],
  ] as const) {
    if (value !== undefined) {
      condition.push(predicate);
      bindings.push(value);
    }
  }
  if (q.kinds) {
    if (!q.kinds.length) return [];
    condition.push("e.kind IN (" + q.kinds.map(() => "?").join(",") + ")");
    bindings.push(...q.kinds);
  }
  const result = rows<RecordRow>(
    ctx.db,
    "SELECT e.*,substr(search.text,1,257) AS text,(SELECT count(*) FROM " +
      a +
      ".events p WHERE p.sid=e.sid AND p.seq<=e.seq) AS ordinal " +
      "FROM " +
      a +
      ".events e " +
      (q.terms ? "JOIN " : "LEFT JOIN ") +
      a +
      ".search ON search.rowid=e.seq " +
      (condition.length ? "WHERE " + condition.join(" AND ") : "") +
      " ORDER BY " +
      (q.terms ? "bm25(search),e.eid" : "e.seq") +
      " LIMIT 2001",
    ...bindings,
  );
  expect(result.length <= 2000, "LIMIT");
  const render = hitCards(ctx, v, q.terms);
  return result.map((e) =>
    render({ ...e, ref: cite(v, e.eid), fields: JSON.parse(e.meta), snippet: excerpt(e.text) }),
  );
}
export function search(ctx: Context, v: Vault, q: string[]) {
  return rows<{ eid: string; score: number }>(
    ctx.db,
    "SELECT e.eid, bm25(search) AS score FROM " +
      v.alias +
      ".search JOIN " +
      v.alias +
      ".events e ON e.seq=search.rowid WHERE search MATCH ? ORDER BY score,e.eid LIMIT 2001",
    literal(q),
  );
}
export function card(e: RecordRow, snippet = e.snippet, lo = 0) {
  return {
    ref: e.ref,
    session: e.sid,
    turn: e.turn,
    kind: e.kind,
    scope: e.scope,
    run: e.run,
    range: [lo, lo + Buffer.byteLength(snippet ?? "")],
    snippet,
    fidelity: e.fidelity,
    provenance: e.witness,
    ordinal: e.ordinal,
    observed: e.observed,
    action: e.action,
    grounding: e.fields.grounding?.status,
  };
}

export const topicInput = z
  .object({
    terms,
    modules: z
      .array(z.object({ module: z.string().max(256), lines: z.number().int().positive() }).strict())
      .min(1)
      .max(256),
    tags: z
      .array(z.object({ resource: z.string().max(192), revision: id, topics: z.array(id) }).strict())
      .max(2048),
    b: z.number().min(0).max(1).default(0.75),
  })
  .strict();

export function scoreModules(model: Model, p: z.infer<typeof topicInput>) {
  const modules = new Set(p.modules.map((m) => m.module));
  expect(modules.size === p.modules.length);
  const mappings = new Set(p.modules.map((m) => m.module.split("@")[1]));
  expect(mappings.size === 1 && Array.from(mappings)[0], "INCOMPLETE");
  const complete =
    model.logical.actions.every((a) => a.grounding_status !== "unreported" && a.grounding_status !== "unknown") &&
    model.logical.sessions.every((s) => s.coverage === "observed interval");
  expect(complete, "INCOMPLETE");
  const population = p.modules.map((m) => {
    const links = model.sources.filter(
      (l) => l.relation === "cited" && l.module_ref === m.module && ["failure", "success"].includes(l.result),
    );
    expect(
      links.every((l) => l.revision_ref),
      "INCOMPLETE",
    );
    const families = new Map<string, Set<string>>();
    const missing = new Set<string>();
    for (const link of links) {
      const tag = p.tags.find((t) => t.resource === link.resource_ref && t.revision === link.revision_ref);
      if (!tag) missing.add(link.resource_ref);
      const set = families.get(link.resource_ref) ?? new Set();
      tag?.topics.forEach((t) => set.add(t));
      families.set(link.resource_ref, set);
    }
    return { ...m, links: links.map((l) => l.row_ref), families, unclassified: [...missing] };
  });
  const n = population.length;
  const average = population.reduce((sum, m) => sum + m.lines, 0) / n;
  const output = population.map((m) => {
    let score = 0;
    const counts = [];
    for (const topic of new Set(p.terms)) {
      const f = Array.from(m.families.values()).filter((tags) => tags.has(topic)).length;
      const df = population.filter((item) =>
        Array.from(item.families.values()).some((tags) => tags.has(topic)),
      ).length;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      score += (idf * 2.2 * f) / (f + 1.2 * (1 - p.b + (p.b * m.lines) / average));
      counts.push({ topic, f, df, idf, share: m.families.size ? f / m.families.size : null });
    }
    return {
      module: m.module,
      lines: m.lines,
      links: m.links,
      unclassified: m.unclassified,
      families: m.families.size,
      counts,
      score,
    };
  });
  return {
    n,
    average,
    method: "experimental supplied census",
    ranking: output.sort((a, b) => b.score - a.score || a.module.localeCompare(b.module)),
  };
}
