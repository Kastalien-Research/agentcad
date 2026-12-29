import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { enabled, type Context } from "./authority.js";
import { canonical, expect, id, mac, parse, row, run } from "./kernel.js";
import { card, hitCards, search, terms, type Model, type RecordRow } from "./model.js";
import { activeRun } from "./registry.js";
import { lookup, refSchema, type Vault } from "./vault.js";

interface Claim {
  ref: string;
  subject: string;
  predicate: string;
  object: string;
  status: string;
  scope_ref: string;
  expires: number;
  origins: number;
  evidence: string[];
  falsifier: string;
  terms: string[];
  veto?: string;
}
function scopeCurrent(ctx: Context) {
  const a = ctx.access;
  if (!a.task || !a.snapshot || !a.validator) return false;
  if (a.run) {
    if (!a.attempt) return false;
    try {
      const run = activeRun(ctx, a.run, a.attempt);
      return (
        run.task === a.task &&
        run.body.pins.every(
          (p) =>
            !!row(
              ctx.db,
              "SELECT 1 FROM loads WHERE run=? AND generation=? AND actor=? AND edition=? AND digest=?",
              a.run!,
              a.attempt!,
              a.actor,
              p.edition,
              p.sha,
            ),
        )
      );
    } catch {
      return false;
    }
  }
  return (
    !row(ctx.db, "SELECT 1 FROM active WHERE task=?", a.task) &&
    !row(ctx.db, "SELECT 1 FROM watch WHERE task=?", a.task)
  );
}
const sameFact = (a: RecordRow, b: RecordRow) =>
  a.fields.fact &&
  b.fields.fact &&
  a.fields.fact.subject === b.fields.fact.subject &&
  a.fields.fact.predicate === b.fields.fact.predicate &&
  a.fields.fact.value === b.fields.fact.value;
const eligible = (s: string) => s === "working" || s === "verified";

export function beliefs(ctx: Context, m: Model) {
  const current = scopeCurrent(ctx);
  const claims: Claim[] = [];
  // Only backward edges can be admitted. Compute the validity of every
  // intermediate node before its dependents in the same database snapshot.
  const roots = new Map<string, Set<string>>();
  const valid = new Map<string, boolean>();
  const dependencies = new Map<string, RecordRow[]>();
  for (const edge of m.links)
    if (edge.relation === "based_on") {
      const list = dependencies.get(edge.source) ?? [];
      list.push(m.byId.get(edge.target)!);
      dependencies.set(edge.source, list);
    }
  for (const e of m.events) {
    const proof = new Set<string>();
    const support = dependencies.get(e.eid) ?? [];
    const veto = m.veto.get(e.eid);
    let status =
      veto ?? (!current || e.scope !== m.scope || support.some((s) => !valid.get(s.eid)) ? "stale" : "working");
    if (e.fields.root && e.witness === "executor") proof.add(e.fields.root);
    if (!veto && e.fields.fact) {
      for (const s of support) {
        if (sameFact(e, s)) for (const root of roots.get(s.eid) ?? []) proof.add(root);
      }
      for (const e2 of m.events) {
        if (e2.kind === "measurement" && e2.scope === e.scope && sameFact(e, e2) && e2.fields.root)
          proof.add(e2.fields.root);
      }
    }
    if (status === "working" && proof.size >= 2) status = "verified";
    roots.set(e.eid, proof);
    valid.set(e.eid, eligible(status) && !["gap", "timeout", "aborted"].includes(e.kind));
    if (!e.fields.fact || e.kind === "measurement") continue;
    const { subject, predicate, value } = e.fields.fact;
    claims.push({
      ref: e.ref,
      subject,
      predicate,
      object: value,
      status,
      scope_ref: e.scope,
      origins: proof.size,
      expires: e.expires,
      evidence: support.map((s) => s.ref),
      falsifier: e.fields.falsifier!,
      terms: e.fields.terms ?? [],
      veto,
    });
  }
  return claims;
}

const stateRequest = z
  .object({ kind: z.enum(["claims", "entities", "constraints", "unresolved", "changes"]).default("claims") })
  .strict();
export function state(ctx: Context, v: Vault, m: Model, input: unknown) {
  expect(enabled(ctx, "state"), "UNSUPPORTED");
  const { kind } = parse(stateRequest, input);
  const claims = beliefs(ctx, m);
  if (kind === "constraints")
    return m.events
      .filter((e) => e.kind === "measurement" && e.scope === m.scope)
      .map((e) => ({ ref: e.ref, measurement: e.fields.fact, scope: e.scope }));
  if (kind === "entities")
    return claims.filter((c) => ["entity", "relationship"].includes(lookup(ctx, v, c.ref).kind));
  if (kind === "unresolved") return claims.filter((c) => c.status !== "verified");
  if (kind === "changes")
    return m.events
      .filter((e) => ["challenge", "ground", "measurement"].includes(e.kind))
      .map((e) => ({ ...card(e), reason: e.fields.reason }));
  return claims;
}

const suggestion = z
  .object({
    terms,
    claim: refSchema.optional(),
    ref: refSchema.optional(),
    tool: id.optional(),
    limit: z.number().int().min(1).max(8).default(8),
    mode: z.enum(["raw", "shadow", "one", "full", "corroborated"]).default("raw"),
  })
  .strict();

function toolOrder(ctx: Context, words: string[]) {
  return ctx.project.policy.allowedTools
    .map((t) => {
      const score = words.reduce((n, w) => {
        const tag = w.toLowerCase();
        return (
          n +
          4 * Number(t.name.toLowerCase().includes(tag)) +
          Number(t.description.toLowerCase().includes(tag)) +
          2 * Number(t.tags.some((v) => v.toLowerCase() === tag))
        );
      }, 0);
      return { id: t.name, score };
    })
    .filter((t) => t.score)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .map((t) => t.id);
}

export function lane(raw: string[], guided: string[], mandatory: string[], limit: number, mode: string) {
  const unique = (ids: string[]) => Array.from(new Set(ids));
  const baseline = unique([...mandatory, ...raw]).slice(0, limit);
  if (!guided.length || mode === "raw" || mode === "shadow") return { selected: baseline, displaced: [] };
  let ranked = guided;
  if (mode === "one") {
    const protectedIds = baseline.slice(0, Math.min(6, limit - 1));
    const rank = (a: string[], s: string) => (a.includes(s) ? 1 / (5 + a.indexOf(s)) : 0);
    const utility = (s: string) => rank(raw, s) + 0.25 * rank(guided, s);
    const candidates = guided
      .filter((s) => !baseline.includes(s))
      .sort((a, b) => utility(b) - utility(a) || rank(raw, b) - rank(raw, a) || a.localeCompare(b));
    ranked = [...protectedIds, ...candidates.slice(0, 1)];
  }
  const selected = unique([...mandatory, ...ranked, ...raw]).slice(0, limit);
  return { selected, displaced: baseline.filter((s) => !selected.includes(s)) };
}
export function suggest(ctx: Context, v: Vault, m: Model, input: unknown) {
  const p = parse(suggestion, input);
  const policy = ctx.project.policy;
  const claims = enabled(ctx, "state") ? beliefs(ctx, m) : [];
  const candidates = claims.filter((c) => eligible(c.status));
  const selected = p.claim
    ? candidates.find((c) => c.ref === p.claim)
    : candidates.length === 1
      ? candidates[0]
      : undefined;
  const wiki = [ctx.access.tree, ctx.project.root].some((dir) =>
    existsSync(join(dir, ".claude/decision-wiki.json")),
  );
  const canGuide = !wiki && !!selected && (p.mode !== "corroborated" || selected.status === "verified");
  const hints = canGuide ? selected.terms.slice(0, 3) : [];
  const rank = (q: string[]) =>
    search(ctx, v, q)
      .filter((h) => m.byId.get(h.eid)?.scope === m.scope)
      .map((h) => h.eid)
      .slice(0, 64);
  const raw = p.ref ? [lookup(ctx, v, p.ref).eid] : rank(p.terms);
  const selectedTools = policy.allowedTools.map((t) => t.name);
  if (p.tool) expect(selectedTools.includes(p.tool), "UNAVAILABLE");
  const tools = p.tool ? [p.tool] : toolOrder(ctx, p.terms);
  // Reserve a recheck for evidence about the actual question. Unrelated
  // measurements from the same turn must never displace the raw result.
  const focus = p.claim ? claims.filter((c) => c.ref === p.claim) : claims;
  const targetIds = new Set(m.events.filter((e) => focus.some((c) => c.ref === e.ref)).map((e) => e.eid));
  const challenges = new Set(
    m.links.filter((l) => l.relation === "challenges" && targetIds.has(l.target)).map((l) => l.source),
  );
  const contrary = m.events
    .filter(
      (e) =>
        e.scope === m.scope &&
        (challenges.has(e.eid) ||
          (e.kind === "measurement" &&
            focus.some(
              (c) =>
                e.fields.fact?.subject === c.subject &&
                e.fields.fact.predicate === c.predicate &&
                e.fields.fact.value !== c.object,
            ))),
    )
    .at(-1);
  const recheck = policy.allowedTools.find((t) => t.recheck);
  const evidence = lane(
    raw,
    enabled(ctx, "evidence") && hints.length && !p.ref ? rank(hints) : [],
    contrary && !p.ref ? [contrary.eid] : [],
    p.limit,
    p.mode,
  );
  const operations = lane(
    tools,
    enabled(ctx, "tools") && hints.length && !p.tool ? toolOrder(ctx, hints) : [],
    contrary && recheck && !p.tool ? [recheck.name] : [],
    p.limit,
    p.mode,
  );
  const renderRaw = hitCards(ctx, v, p.ref ? undefined : p.terms);
  const renderHints = hitCards(ctx, v, hints);
  const cards = (ids: string[]) =>
    ids.map((key) => {
      const e = m.byId.get(key)!;
      if (raw.includes(key)) return renderRaw(e);
      return key === contrary?.eid ? card(e) : renderHints(e);
    });
  return {
    evidence: cards(evidence.selected),
    tools: operations.selected,
    raw: { evidence: cards(raw.slice(0, p.limit)), tools: tools.slice(0, p.limit) },
    displaced: { evidence: cards(evidence.displaced).map((e) => e.ref), tools: operations.displaced },
    hypothesis: canGuide ? selected.ref : null,
    conflicts: candidates.length > 1 ? candidates.map((c) => c.ref) : [],
    path: p.ref
      ? "explicit_ref"
      : canGuide && p.mode !== "raw" && p.mode !== "shadow"
        ? "conditioned_search"
        : raw.length
          ? "raw_search"
          : "unresolved",
  };
}

export function packet(ctx: Context, v: Vault, m: Model) {
  expect(enabled(ctx, "packets") && enabled(ctx, "state") && scopeCurrent(ctx), "UNSUPPORTED");
  expect(
    ![ctx.access.tree, ctx.project.root].some((dir) => existsSync(join(dir, ".claude/decision-wiki.json"))),
    "UNSUPPORTED",
  );
  const claims = beliefs(ctx, m).filter((c) => c.scope_ref === m.scope);
  const items: object[] = [];
  // A conservative byte budget for hosts without a qualified tokenizer.
  const result = {
    schema: "uc.state/1",
    task: ctx.access.task,
    scope: m.scope,
    items,
    untrusted: true,
    omitted: false,
  };
  for (let i = claims.length - 1; i >= 0; i--) {
    const c = claims[i];
    const entry = {
      ref: c.ref,
      status: c.status,
      subject: c.subject,
      predicate: c.predicate,
      value: c.object,
      check: c.falsifier,
    };
    if (items.length === 4 || Buffer.byteLength(canonical({ ...result, items: [...items, entry] })) > 512)
      result.omitted = true;
    else items.push(entry);
  }
  const token = mac(ctx.project.key, [result, ctx.access.key, v.cut, v.epoch]);
  run(
    ctx.db,
    "INSERT INTO " + v.alias + ".exposure VALUES(?,?,?,'built',?) ON CONFLICT DO NOTHING",
    token,
    ctx.access.key,
    v.cut,
    ctx.now,
  );
  return { packet: result, token, delivery: "built" };
}
