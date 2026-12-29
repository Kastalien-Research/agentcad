import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { type Context, canonical, fingerprint, id, requireThat, rows } from "./authority.js";
import { type Event, agrees, equivalent, reference } from "./events.js";
import { activeScope } from "./registry.js";
import { type Vault, exact } from "./vault.js";
import { excerpt } from "./projection.js";

export const terms = z.array(z.string().trim().min(1).max(96)).max(12);
export const suggestParams = z
  .object({
    terms,
    tool: id.optional(),
    ref: reference.optional(),
    selected: reference.optional(),
    limit: z.number().int().positive().max(8).default(8),
    strategy: z.enum(["raw", "shadow", "full", "one", "corroborated"]).default("raw"),
    catalog: id.optional(),
    epoch: id.optional(),
  })
  .strict();
type SearchRow = {
  ref: string;
  snippet: string;
  range: [number, number];
  rank: number;
  fidelity: string;
  kind: string;
  run: string | null;
  provenance: string;
};
type ToolRow = { name: string; rank: number; schema: string };

function literal(ts: string[]) {
  return [...new Set(ts)].map((t) => '"' + t.replaceAll('"', '""') + '"').join(" OR ");
}
function fts<T>(run: (db: DatabaseSync) => T) {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF");
    return run(db);
  } finally {
    db.close();
  }
}
export function search(ctx: Context, v: Vault, list: Event[], ts: string[], limit = 64): SearchRow[] {
  if (!ts.length) return [];
  requireThat(list.length <= 2000 && list.reduce((n, e) => n + (e.size ?? 0), 0) <= 4 * 1024 * 1024, "LIMIT");
  return fts((db) => {
    db.exec("CREATE VIRTUAL TABLE docs USING fts5(ref UNINDEXED,body)");
    const add = db.prepare("INSERT INTO docs VALUES(?,?)");
    const records = new Map<string, Event>();
    for (const e of list) {
      if (e.size === null) continue;
      const bytes = exact(ctx, v, e);
      const text = bytes.toString();
      if (!Buffer.from(text).equals(bytes)) continue;
      records.set(e.ref, e);
      add.run(e.ref, text);
    }
    return rows<{ ref: string; body: string; rank: number }>(
      db,
      "SELECT ref,body,bm25(docs) AS rank FROM docs WHERE docs MATCH ? ORDER BY rank,ref LIMIT ?",
      literal(ts),
      limit,
    ).map(({ ref, body, rank }) => {
      const e = records.get(ref)!;
      const first =
        ts
          .map((t) => body.toLowerCase().indexOf(t.toLowerCase()))
          .filter((n) => n >= 0)
          .sort((a, b) => a - b)[0] ?? 0;
      const buf = Buffer.from(body);
      let from = Math.max(0, Buffer.byteLength(body.slice(0, first)) - 32);
      while (from > 0 && (buf[from] & 0xc0) === 0x80) from--;
      const { text, end } = excerpt(buf.subarray(from));
      return {
        ref,
        snippet: text ?? "",
        range: [from, from + end] as [number, number],
        rank,
        fidelity: e.fidelity,
        kind: e.kind,
        run: e.run,
        provenance: e.provenance,
      };
    });
  });
}
function tools(ctx: Context, ts: string[], explicit?: string): ToolRow[] {
  if (explicit) {
    const tool = ctx.policy.catalog.find((t) => t.name === explicit);
    if (!tool) return [];
    return [{ name: tool.name, schema: tool.schema, rank: 0 }];
  }
  if (!ts.length) return [];
  return fts((db) => {
    db.exec("CREATE VIRTUAL TABLE catalog USING fts5(name,description,tags,schema UNINDEXED)");
    const add = db.prepare("INSERT INTO catalog VALUES(?,?,?,?)");
    for (const entry of ctx.policy.catalog)
      add.run(entry.name, entry.description, entry.tags.join(" "), entry.schema);
    return rows<ToolRow>(
      db,
      "SELECT name,schema,bm25(catalog,4,1,2) AS rank FROM catalog WHERE catalog MATCH ? ORDER BY rank,name LIMIT 64",
      literal(ts),
    );
  });
}
type Status = "stale" | "questioned" | "refuted" | "working" | "verified" | "superseded";
type Assessment = { status: Status; roots: string[] };
export function graph(ctx: Context, v: Vault, list: Event[]) {
  const by = new Map(list.map((e) => [e.ref, e]));
  const scope = activeScope(ctx);
  const vetoes = new Map(
    rows<{ ref: string; status: Status }>(ctx.db, `SELECT * FROM ${v.alias}.veto`).map((x) => [
      x.ref,
      x.status,
    ]),
  );
  const eligible = (e: Event) =>
    e.scope && e.scope === scope && e.task === ctx.grant.task && e.expires > ctx.now;
  const memo = new Map<string, Assessment>();
  const path = new Set<string>();
  function visit(e: Event): Assessment {
    const prior = memo.get(e.ref);
    if (prior) return prior;
    requireThat(!path.has(e.ref) && path.size < 32, "INCOMPLETE");
    const claim = e.data.claim;
    let status: Status = eligible(e) && claim && ctx.policy.state ? "working" : "stale";
    const roots = new Set<string>();
    if (status === "working" && claim) {
      path.add(e.ref);
      for (const citation of claim.evidence) {
        const premise = by.get(citation.ref);
        if (!premise || !eligible(premise) || vetoes.has(premise.ref)) {
          status = "stale";
          continue;
        }
        if (premise.data.claim) {
          const parent = visit(premise);
          if (!["verified", "working"].includes(parent.status)) status = "stale";
          if (agrees(claim, premise.data.claim)) for (const origin of parent.roots) roots.add(origin);
        }
        if (
          premise.data.fact &&
          agrees(claim, premise.data.fact) &&
          premise.provenance === "executor" &&
          premise.data.origin
        )
          roots.add(premise.data.origin);
      }
      path.delete(e.ref);
      if (status === "working" && roots.size >= 2 && ctx.policy.validators.includes(claim.predicate))
        status = "verified";
    }
    const assessment = { status: vetoes.get(e.ref) ?? status, roots: [...roots].sort() };
    memo.set(e.ref, assessment);
    return assessment;
  }
  const claims = list
    .filter((e) => e.data.claim)
    .map((e) => {
      const claim = e.data.claim!;
      const result = visit(e);
      return {
        ref: e.ref,
        subject: claim.subject,
        predicate: claim.predicate,
        object: claim.value,
        unit: claim.unit,
        status: result.status,
        scope_ref: e.task,
        expires: e.expires,
        basis: claim.evidence,
        originCount: result.roots.length,
        falsifier: claim.falsifier,
        terms: claim.terms,
      };
    });
  const constraints = list
    .filter((e) => eligible(e) && e.data.fact && e.provenance === "executor")
    .map((e) => ({ ref: e.ref, fact: e.data.fact! }));
  const conflicts = constraints.filter((c) =>
    constraints.some((d) => equivalent(c.fact, d.fact) && !agrees(c.fact, d.fact)),
  );
  const entities = list.filter((e) => e.data.entity).map((e) => ({ ref: e.ref, ...e.data.entity }));
  const unresolved = claims.filter((c) => !["verified", "working"].includes(c.status));
  const changes = list
    .filter((e) => eligible(e) && (e.kind === "challenge" || e.data.supersedes))
    .map((e) => ({ ref: e.ref, target: e.data.target ?? e.data.supersedes, reason: e.data.reason }));
  return { claims, constraints, conflicts, unresolved, entities, changes };
}

function rank<T>(
  base: T[],
  hint: T[],
  key: (t: T) => string,
  limit: number,
  strategy: string,
  required: T[] = [],
) {
  const unique = (items: T[]) =>
    items.filter((item, i) => items.findIndex((other) => key(item) === key(other)) === i);
  const baseline = unique([...required, ...base]).slice(0, limit);
  if (!hint.length || strategy === "raw" || strategy === "shadow") return baseline;
  const protectedRows = strategy === "one" ? baseline.slice(0, Math.min(6, limit - 1)) : required;
  const remaining = hint.filter((t) => !protectedRows.some((b) => key(b) === key(t)));
  if (strategy === "one") {
    const score = (t: T) => {
      const r = base.findIndex((v) => key(t) === key(v));
      return (r >= 0 ? 1 / (5 + r) : 0) + 0.25 / (5 + hint.indexOf(t));
    };
    remaining.sort((a, b) => score(b) - score(a) || key(a).localeCompare(key(b)));
    remaining.splice(1);
  }
  return unique([...protectedRows, ...remaining, ...base]).slice(0, limit);
}
export function suggestions(ctx: Context, v: Vault, list: Event[], p: z.output<typeof suggestParams>) {
  const scope = activeScope(ctx);
  const eligible = list.filter((e) => e.scope === scope && e.task === ctx.grant.task);
  const current = ctx.policy.state ? graph(ctx, v, list) : undefined;
  const candidates = current?.claims.filter((c) => ["working", "verified"].includes(c.status)) ?? [];
  const chosen =
    candidates.find((c) => c.ref === p.selected) ??
    (!p.selected && candidates.length === 1 ? candidates[0] : undefined);
  const portal =
    ctx.policy.state &&
    scope &&
    chosen &&
    current &&
    !current.conflicts.length &&
    (p.strategy !== "corroborated" || chosen.originCount >= 2);
  const hints = portal ? chosen!.terms : [];
  const raw = search(ctx, v, scope ? eligible : list, p.terms);
  const catalog = fingerprint(ctx.policy.catalog);
  const available = p.catalog === catalog;
  const rawTools = available ? tools(ctx, p.terms, p.tool) : [];
  const guided = ctx.policy.evidence && !p.ref ? search(ctx, v, eligible, hints) : [];
  const guidedTools = ctx.policy.tools && !p.tool && available ? tools(ctx, hints) : [];
  const forced =
    ctx.policy.evidence && p.strategy !== "raw" && p.strategy !== "shadow" && current?.changes.at(-1)?.ref;
  const counter = forced
    ? search(
        ctx,
        v,
        eligible.filter((e) => e.ref === forced),
        [current?.changes.at(-1)?.reason ?? ""],
      ).slice(0, 1)
    : [];
  const evidence = rank(raw, guided, (row) => row.ref, p.limit, p.strategy, counter);
  const cards = rank(rawTools, guidedTools, (row) => row.name, p.limit, p.strategy);
  return {
    evidence,
    tools: cards,
    raw: raw.slice(0, p.limit),
    rawTools: rawTools.slice(0, p.limit),
    catalog,
    reason: !chosen
      ? "unresolved"
      : hints.length && p.strategy !== "raw" && p.strategy !== "shadow"
        ? "conditioned_search"
        : "raw_search",
    displacement: raw
      .slice(0, p.limit)
      .filter((t) => !evidence.some((e) => e.ref === t.ref))
      .map((t) => t.ref),
    check: portal ? chosen!.falsifier : undefined,
    conflicts: current?.conflicts,
    claim: portal ? chosen!.ref : undefined,
    staleCatalog: !available,
  };
}

export function packet(ctx: Context, v: Vault, list: Event[], epoch: string) {
  requireThat(ctx.policy.packets && ctx.policy.state && activeScope(ctx) && ctx.grant.task, "UNSUPPORTED");
  const state = graph(ctx, v, list);
  // Byte count <= 512 is a deliberately conservative bound in lieu of a
  // trusted model tokenizer. Include only complete normalized records.
  const result = { task: ctx.grant.task, epoch, untrusted: true, omitted: false, claims: [] as object[] };
  for (let index = state.claims.length - 1; index >= 0; index--) {
    const c = state.claims[index];
    if (!["working", "verified"].includes(c.status)) continue;
    const claim = {
      ref: c.ref,
      subject: c.subject,
      predicate: c.predicate,
      value: c.object,
      status: c.status,
      check: c.falsifier,
    };
    if (
      result.claims.length >= 4 ||
      Buffer.byteLength(canonical({ ...result, claims: [...result.claims, claim] })) > 512
    )
      result.omitted = true;
    else result.claims.push(claim);
  }
  return result;
}
