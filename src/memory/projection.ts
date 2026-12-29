import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { type Context, Fault, canonical, fingerprint, id, requireThat, rows } from "./authority.js";
import { type Edge, type Event, type Declaration, issueKey } from "./events.js";
import { type Vault, exact } from "./vault.js";

export const schema = {
  sessions: ["session_ref", "actor_ref", "host", "child", "run_ref", "started", "closed", "coverage"],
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
  ],
  module_links: [
    "row_ref",
    "module_ref",
    "resource_ref",
    "revision_ref",
    "relation",
    "basis_ref",
    "mapping_ref",
  ],
};
type Join = {
  row_ref: string;
  module_ref: string | null;
  resource_ref: string;
  revision_ref?: string;
  relation: string;
  basis_ref: string;
  mapping_ref?: string;
  action_ref?: string;
  declaration_ref?: string;
  locator?: string;
  property?: string;
  result?: string;
};
function actionState(list: Event[]) {
  const actions = [];
  const sources = new Map<string, Join>();
  const curated: Join[] = [];
  const groups = new Map<string, Event[]>();
  for (const e of list) {
    if (e.data.curated) {
      const { source, module, mapping } = e.data.curated;
      curated.push({
        row_ref: fingerprint([e.ref, module]),
        module_ref: module + "@" + mapping,
        resource_ref: source.resource,
        revision_ref: source.revision,
        relation: "curated",
        basis_ref: e.ref,
        mapping_ref: mapping,
      });
    }
    if (!e.data.action) continue;
    const key = issueKey(e);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(e);
  }
  for (const [key, group] of groups) {
    const start = group.find((e) => e.kind === "proposal");
    if (!start) continue;
    const declaration = group
      .filter((e) => (e.ref === start.ref || e.data.target === start.ref) && e.data.grounding)
      .at(-1);
    const g: Declaration | undefined = declaration?.data.grounding;
    const results = group.filter(
      (e) => (e.provenance === "executor" && e.data.outcome) || e.kind === "denied",
    );
    const outcomes = new Set(results.map((e) => e.data.outcome ?? "denied"));
    const result =
      outcomes.size > 1 ? "conflicting" : (results[0]?.data.outcome ?? (results[0] ? "denied" : "unknown"));
    actions.push({
      action_ref: key,
      proposal_ref: start.ref,
      declaration_ref: declaration?.ref,
      grounding_status: g?.status ?? "unreported",
      result,
      outcome_ref: results.at(-1)?.ref,
    });
    if (g?.status !== "cited" || !declaration) continue;
    const targets = start.data.targets ?? [];
    for (const s of g.sources) {
      const mapped = s.target
        ? targets.find((t) => t.path === s.target)
        : targets.length === 1
          ? targets[0]
          : undefined;
      for (const module of mapped?.modules.length ? mapped.modules : [null]) {
        const module_ref = module && start.data.mapping ? module + "@" + start.data.mapping : null;
        const row_ref = fingerprint([
          key,
          module_ref,
          s.resource,
          s.revision,
          s.locator,
          s.property,
          declaration.ref,
        ]);
        sources.set(row_ref, {
          row_ref,
          module_ref,
          mapping_ref: start.data.mapping,
          action_ref: key,
          resource_ref: s.resource,
          revision_ref: s.revision,
          declaration_ref: declaration.ref,
          basis_ref: declaration.ref,
          property: s.property,
          locator: s.locator,
          relation: "cited",
          result,
        });
      }
    }
  }
  return { actions, action_sources: [...sources.values()], module_links: [...sources.values(), ...curated] };
}

export function excerpt(bytes: Buffer, limit = 256) {
  const slice = bytes.subarray(0, limit);
  let end = slice.length;
  while (end > 0 && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
  const text = slice.subarray(0, end).toString();
  return { text: Buffer.from(text).equals(slice.subarray(0, end)) ? text : null, end };
}
type ClaimRow = {
  ref: string;
  subject: string;
  predicate: string;
  object: string;
  status: string;
  scope_ref: string | null;
  expires: number;
};
export function project(ctx: Context, v: Vault, list: Event[], claims: ClaimRow[] = [], withText = false) {
  const grouped = new Map<string, Event[]>();
  const turnRows = new Map<string, Event[]>();
  const projected = [];
  for (const event of list) {
    const sid = event.session;
    const turn = fingerprint([sid, event.turn ?? event.ref]);
    if (!grouped.has(sid)) grouped.set(sid, []);
    if (!turnRows.has(turn)) turnRows.set(turn, []);
    grouped.get(sid)!.push(event);
    turnRows.get(turn)!.push(event);
    projected.push({
      ref: event.ref,
      session_ref: sid,
      turn_ref: event.turn ?? null,
      step_ref: event.data.step,
      action_ref: event.data.action ? issueKey(event) : null,
      call_ref: event.data.call,
      ordinal: grouped.get(sid)!.length,
      observed_at: event.observed,
      kind: event.kind,
      provenance: event.provenance,
      fidelity: event.fidelity,
      scope_ref: event.task,
      run_ref: event.run,
      text: withText && event.size !== null ? excerpt(exact(ctx, v, event)).text : null,
    });
  }
  const sessions = [...grouped].map(([session_ref, stream]) => {
    const first = stream[0];
    const closed = stream.at(-1)?.kind === "close";
    return {
      session_ref,
      actor_ref: first.actor,
      host: first.host,
      child: first.child,
      run_ref: first.run,
      started: stream.find((e) => e.kind === "start")?.observed ?? null,
      closed: closed ? stream.at(-1)!.observed : null,
      coverage: !closed
        ? "open"
        : stream.some((e) => e.kind === "gap") || first.kind !== "start"
          ? "partial"
          : "observed_close",
    };
  });
  const turns = [...turnRows.values()].map((group) => {
    const first = group[0];
    const all = grouped.get(first.session)!;
    const incomplete = group.some(
      (q) =>
        q.kind === "proposal" &&
        (!q.data.action ||
          !all.some(
            (e) =>
              e.data.action === q.data.action &&
              ["denied", "error", "returned", "result", "test_result"].includes(e.kind),
          )),
    );
    return {
      session_ref: first.session,
      turn_ref: first.turn,
      first_ordinal: all.indexOf(first) + 1,
      last_ordinal: all.indexOf(group.at(-1)!) + 1,
      status: incomplete ? "incomplete" : group.some((e) => e.size === null) ? "metadata" : "observed",
      refs: group.map((e) => e.ref),
    };
  });
  const coverage = sessions.map((s) => ({
    session_ref: s.session_ref,
    kind: "session",
    interval_ref: s.session_ref,
    state: s.coverage,
    reason: "Observable events only. Roster completeness unknown.",
  }));
  const included = new Set(list.map((e) => e.ref));
  const links = rows<Edge>(ctx.db, `SELECT * FROM ${v.alias}.edge ORDER BY source,relation,target`).filter(
    (e) => included.has(e.source) && included.has(e.target),
  );
  return { events: projected, links, sessions, turns, coverage, claims, ...actionState(list) };
}

const workerReply = z.union([
  z.object({ error: z.enum(["QUERY_REJECTED", "LIMIT"]) }).strict(),
  z
    .object({
      items: z.array(z.record(z.union([z.string(), z.number().finite(), z.null()]))).max(50),
      truncated: z.boolean(),
    })
    .strict(),
]);

export function query(tables: ReturnType<typeof project>, sql: string, bindings: (string | number)[]) {
  requireThat(tables.events.length <= 2000, "LIMIT");
  const input = canonical({ tables, schema, sql, bindings });
  requireThat(Buffer.byteLength(input) <= 4 * 1024 * 1024, "LIMIT");
  const script = fileURLToPath(new URL("../../scripts/memory-query.mjs", import.meta.url));
  const result = spawnSync(
    process.execPath,
    ["--permission", "--allow-fs-read=" + script, "--max-old-space-size=64", script],
    { input, encoding: "utf8", env: {}, cwd: "/", maxBuffer: 32768, timeout: 500, killSignal: "SIGKILL" },
  );
  // A killed worker may already have written plausible rows. Never parse
  // them or retry the query after a failed attempt.
  if (result.error && "code" in result.error && result.error.code === "ETIMEDOUT") throw new Fault("BUSY");
  requireThat(result.status === 0 && !result.signal && !result.error, "UNAVAILABLE");
  let response: unknown;
  try {
    response = JSON.parse(result.stdout);
  } catch {
    throw new Fault("UNAVAILABLE");
  }
  const parsed = workerReply.safeParse(response);
  requireThat(parsed.success, "UNAVAILABLE");
  if ("error" in parsed.data) throw new Fault(parsed.data.error);
  return parsed.data;
}

export const ranking = z
  .object({
    mapping: id,
    modules: z.record(z.number().int().positive().safe()),
    topics: z.array(id).min(1).max(8),
    b: z.number().min(0).max(1).default(0.75),
    k: z.number().positive().max(10).default(1.2),
  })
  .strict();
export function rankModules(
  ctx: Context,
  view: ReturnType<typeof project>,
  params: z.output<typeof ranking>,
) {
  const { topics, mapping, modules, b, k } = params;
  const names = Object.keys(modules);
  requireThat(names.length && view.actions.every((a) => a.grounding_status !== "unreported"), "INCOMPLETE");
  const avgL = Object.values(modules).reduce((a, n) => a + n, 0) / names.length;
  const counts = names.map((module) => {
    const links = view.action_sources.filter(
      (x) => x.module_ref === module + "@" + mapping && ["failed", "passed"].includes(x.result ?? ""),
    );
    const families = new Set(links.map((x) => x.resource_ref));
    const occurrences = [...new Set(topics)].map((topic) => ({
      topic,
      f: new Set(
        links
          .filter(
            (link) =>
              link.revision_ref &&
              ctx.policy.allowedTags[link.resource_ref + "@" + link.revision_ref]?.includes(topic),
          )
          .map((link) => link.resource_ref),
      ).size,
    }));
    const unknown = new Set(
      links
        .filter((x) => !x.revision_ref || !ctx.policy.allowedTags[x.resource_ref + "@" + x.revision_ref])
        .map((x) => x.resource_ref),
    );
    return { module, L: modules[module], D: families.size, links, occurrences, unclassified: [...unknown] };
  });
  return counts
    .map(({ occurrences, ...m }) => {
      const stats = occurrences.map(({ topic, f }) => {
        const df = counts.filter((row) => row.occurrences.some((n) => n.topic === topic && n.f)).length;
        const idf = Math.log(1 + (names.length - df + 0.5) / (df + 0.5));
        return {
          topic,
          df,
          f,
          idf,
          share: m.D && !m.unclassified.length ? f / m.D : null,
          contribution: (idf * (k + 1) * f) / (f + k * (1 - b + (b * m.L) / avgL)),
        };
      });
      return { ...m, stats, avgL, N: names.length, score: stats.reduce((sum, t) => sum + t.contribution, 0) };
    })
    .sort((a, b) => b.score - a.score || a.module.localeCompare(b.module));
}
