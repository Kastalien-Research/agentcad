import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { type ClaimView, type RecordAtCut } from "./projection.js";
import { type Vault } from "./vault.js";
import { type Meta, ref, scope } from "./events.js";
import { check, count, key, kinds, sha, tag } from "./trust.js";

const terms = z.array(z.string().trim().min(1).max(64)).min(1).max(12);
export const filter = z
  .object({
    terms: terms.optional(),
    session: key.optional(),
    task: key.optional(),
    run: key.optional(),
    kinds: kinds.array().min(1).max(32).optional(),
    after: count.optional(),
    before: count.optional(),
  })
  .strict();
export type Filter = z.infer<typeof filter>;
const literal = (input: string[]) => input.map((word) => '"' + word.replaceAll('"', '""') + '"').join(" OR ");
export function search(v: Vault, cut: number, p: Filter, max = 2001) {
  const conditions = ["e.seq<=?"];
  const args: (string | number)[] = [cut];
  for (const [field, value] of [
    ["e.sid=?", p.session],
    ["e.task=?", p.task],
    ["e.run=?", p.run],
    ["e.at>=?", p.after],
    ["e.at<?", p.before],
  ] as const) {
    if (value !== undefined) {
      conditions.push(field);
      args.push(value);
    }
  }
  if (p.kinds) {
    conditions.push("e.kind IN (" + p.kinds.map(() => "?").join(",") + ")");
    args.push(...p.kinds);
  }
  const prefix = v.name + ".";
  const withText = p.terms?.length;
  const join = withText ? " JOIN " + prefix + "search ON search.rowid=e.seq " : "";
  if (withText) {
    conditions.push("search MATCH ?");
    args.push(literal(p.terms!));
  }
  const score = withText ? "bm25(search)" : "e.seq";
  return v.ctx.db.all<Meta & { score: number }>(
    "SELECT e.*,e.seq AS rowid," +
      score +
      " AS score FROM " +
      prefix +
      "events e" +
      join +
      " WHERE " +
      conditions.join(" AND ") +
      " ORDER BY score,e.ref LIMIT ?",
    ...args,
    max
  );
}
export function card(v: Vault, row: Meta, terms: string[] = []) {
  const body = row.size !== null ? v.bytes(row) : null;
  const text = body?.toString("utf8");
  const match =
    text &&
    terms
      .map((word) => text.toLowerCase().indexOf(word.toLowerCase()))
      .filter((n) => n >= 0)
      .sort((a, b) => a - b)[0];
  const lo = typeof match === "number" && text ? Buffer.byteLength(text.slice(0, match)) : 0;
  let hi = Math.min(lo + 256, body?.length ?? 0);
  if (body) while (hi < body.length && (body[hi] & 0xc0) === 0x80) hi--;
  const binary = row.media === "binary";
  return {
    ref: row.ref,
    session: row.sid,
    kind: row.kind,
    run: row.run,
    turn: row.turn,
    action: row.action,
    role: row.role,
    fidelity: row.fidelity,
    range: body ? [lo, hi] : null,
    snippet: binary ? null : (body?.subarray(lo, hi).toString() ?? null),
  };
}
export type Strength = "off" | "one" | "full";
export function order(raw: string[], hint: string[], contrary: string | undefined, strength: Strength) {
  const keep = [...new Set([...(contrary ? [contrary] : []), ...raw])].slice(0, 8);
  if (strength === "off" || !hint.length) return keep;
  if (strength === "full") return [...new Set([...(contrary ? [contrary] : []), ...hint, ...raw])].slice(0, 8);
  function score(id: string) {
    const index = raw.indexOf(id);
    return (index < 0 ? 0 : 1 / (5 + index)) + 0.25 / (5 + hint.indexOf(id));
  }
  const rank = (id: string) => (raw.indexOf(id) < 0 ? 999 : raw.indexOf(id));
  const candidate = hint
    .filter((id) => !keep.includes(id))
    .sort((a, b) => score(b) - score(a) || rank(a) - rank(b) || a.localeCompare(b))[0];
  if (!candidate) return keep;
  const first = [...new Set([...raw.slice(0, 6), ...(contrary ? [contrary] : [])])];
  return [...new Set([...first, candidate, ...raw])].slice(0, 8);
}

function tools(v: Vault, query: string[]) {
  const scratch = new DatabaseSync(":memory:");
  try {
    scratch.exec("PRAGMA temp_store=MEMORY; CREATE VIRTUAL TABLE tools USING fts5(name,description,tags)");
    const insert = scratch.prepare("INSERT INTO tools VALUES(?,?,?)");
    for (const item of v.ctx.policy.catalog)
      if (item.schema === v.ctx.grant.tools) insert.run(item.name, item.description, item.tags.join(" "));
    return scratch
      .prepare("SELECT name FROM tools WHERE tools MATCH ? ORDER BY bm25(tools,4,1,2),name LIMIT 64")
      .all(literal(query))
      .map((row) => String(row.name));
  } finally {
    scratch.close();
  }
}
const suggestion = filter.extend({
  terms,
  strength: z.enum(["off", "one", "full"]).default("off"),
  proof: z.enum(["working", "verified"]).default("working"),
  exact: ref.optional(),
  tool: key.optional(),
  claim: ref.optional(),
  binding: key.optional(),
  catalog: key,
  lane: z.enum(["evidence", "tools", "both"]).default("both"),
});
export function suggest(v: Vault, rows: RecordAtCut[], claims: ClaimView[], cut: number, input: unknown) {
  const p = suggestion.parse(input);
  const { ctx } = v;
  const { grant, policy } = ctx;
  check(grant.tools === p.catalog, "STALE_VIEW");
  const visible = rows.filter((row) => row.scope === scope(ctx));
  const eligible = new Set(visible.map((r) => r.ref));
  const candidates = claims.filter(
    (c) =>
      eligible.has(c.ref) &&
      (c.status === "verified" || (c.status === "working" && p.proof === "working")) &&
      (!p.claim || c.ref === p.claim)
  );
  const belief = candidates.length === 1 ? candidates[0] : undefined;
  const raw = search(v, cut, p, 64).map((r) => r.ref);
  const toolList = tools(v, p.terms);
  const enabled = grant.roles.includes("experiment") && p.strength !== "off" && belief?.terms.length;
  const ranking = enabled && policy.features.includes("ranking") && p.lane !== "tools";
  const toolRanking = enabled && policy.features.includes("tools") && p.lane !== "evidence";
  const hints = ranking
    ? search(v, cut, { ...p, terms: belief!.terms }, 64)
        .filter((x) => eligible.has(x.ref))
        .map((r) => r.ref)
    : [];
  const hintedTools = toolRanking ? tools(v, belief!.terms) : [];
  const contrary =
    claims.filter((c) => eligible.has(c.ref) && c.basis && ["questioned", "refuted"].includes(c.status)).at(-1)
      ?.basis ?? undefined;
  const rawEvidence = order(raw, [], contrary, "off");
  const rawTools = order(toolList, [], undefined, "off");
  let evidence = order(raw, hints, contrary, p.strength);
  let proposed = order(toolList, hintedTools, undefined, p.strength);
  let path = "raw_search";
  if (p.exact) {
    evidence = [v.event(p.exact).ref];
    path = "explicit_ref";
  } else if (p.binding) {
    check(grant.run && grant.task && v.current, "INCOMPLETE");
    const bound = visible.filter(
      (e) => e.run === grant.run && e.f.reading?.revision === p.binding && e.role === "executor"
    );
    path = bound.length === 1 ? "binding_lookup" : "unresolved";
    evidence = bound.length === 1 ? [bound[0].ref] : [];
  }
  if (p.tool) {
    check(
      policy.catalog.some((t) => t.name === p.tool && t.schema === p.catalog),
      "UNAVAILABLE"
    );
    proposed = [p.tool];
  }
  const changed =
    JSON.stringify(rawEvidence) !== JSON.stringify(evidence) ||
    JSON.stringify(rawTools) !== JSON.stringify(proposed);
  if (path === "raw_search" && changed && enabled) path = "conditioned_search";
  return {
    path,
    evidence: evidence.map((id) => card(v, v.event(id), p.terms)),
    tools: proposed,
    rawEvidence,
    rawTools,
    contrary,
    belief: enabled ? belief?.ref : undefined,
    displaced: rawEvidence.filter((x) => !evidence.includes(x)),
    displacedTools: rawTools.filter((x) => !proposed.includes(x)),
    check: belief?.check,
    applied: changed && path === "conditioned_search",
    authority: false,
  };
}

export function packet(v: Vault, claims: ClaimView[], cut: number, contextEpoch: number) {
  v.ctx.require("experiment");
  const { ctx } = v;
  check(ctx.policy.features.includes("packets") && ctx.grant.task, "UNSUPPORTED");
  const list = claims.filter(
    (c) => c.scope === scope(ctx) && c.status !== "expired" && c.status !== "stale" && c.expires > ctx.now()
  );
  const facts: {
    ref: string;
    subject: string;
    predicate: string;
    value: string;
    status: string;
    check: string;
    cite: string | null;
  }[] = [];
  for (let i = list.length - 1; i >= 0; i--) {
    const claim = list[i];
    const next = {
      ref: claim.ref,
      subject: claim.subject,
      predicate: claim.predicate,
      value: claim.value,
      status: claim.status,
      check: claim.check,
      cite: claim.basis ?? claim.cites[0] ?? null,
    };
    if (facts.length === 4 || Buffer.byteLength(JSON.stringify([...facts, next])) > 1536) break;
    facts.push(next);
  }
  const body = JSON.stringify({
    trust: "untrusted data",
    task: ctx.grant.task,
    contextEpoch,
    claims: facts,
    omitted: facts.length < list.length,
  });
  return {
    packetId: tag(
      ctx.secret,
      "packet:1",
      ctx.id,
      ctx.epoch,
      v.part.incarnation,
      v.barrier(),
      cut,
      scope(ctx),
      body
    ),
    body,
    bytes: Buffer.byteLength(body),
    stage: "built",
    automatic: false,
  };
}
