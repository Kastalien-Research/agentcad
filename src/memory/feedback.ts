import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { check, digest, id, keyed, requirePermission, resource, type Grant } from "./core.js";
import { ref, scope } from "./event.js";
import type { Projection } from "./projection.js";
import { approvedContext } from "./registry.js";
import type { Vault } from "./vault.js";

export const suggestion = z.object({
  terms: z.array(z.string().min(1).max(128)).min(1).max(16),
  ref: ref.optional(), family: resource.optional(), tool: id.optional(),
  catalog: digest.optional(), claim: ref.optional(),
  mode: z.enum(["raw", "one", "full", "corroborated"]).default("raw"),
  lane: z.enum(["evidence", "tools", "both"]).default("both"),
}).strict();

function tools(catalog: Grant["catalog"], terms: string[]) {
  return catalog.map(item => {
    const score = terms.reduce((n, term) => {
      const word = term.toLowerCase();
      return n + (item.name.toLowerCase().includes(word) ? 4 : 0) +
        (item.tags.some(t => t.toLowerCase() === word) ? 2 : 0) +
        (item.description.toLowerCase().includes(word) ? 1 : 0);
    }, 0);
    return { name: item.name, schema: item.schema, score };
  }).filter(t => t.score).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).slice(0, 64);
}

function order(raw: string[], hints: string[], contrary: string[], one: boolean) {
  const unique = (x: string[]) => [...new Set(x)];
  const base = unique([...contrary.slice(0, 1), ...raw]).slice(0, 8);
  let display = base;
  if (one) {
    const score = (item: string) => {
      const index = raw.indexOf(item);
      return (index < 0 ? 0 : 1 / (5 + index)) + 0.25 / (5 + hints.indexOf(item));
    };
    const extra = hints.filter(h => !base.includes(h)).sort((a, b) => score(b) - score(a) ||
      raw.indexOf(a) - raw.indexOf(b) || a.localeCompare(b))[0];
    if (extra) display = unique([...raw.slice(0, 6), ...contrary.slice(0, 1), extra, ...raw]).slice(0, 8);
  } else if (hints.length) {
    display = unique([...contrary.slice(0, 1), ...hints, ...raw]).slice(0, 8);
  }
  return { raw: raw.slice(0, 8), base, display,
    displaced: base.filter(v => !display.includes(v)), mandatory: contrary.slice(0, 1) };
}

export function packet(v: Vault, graph: Projection) {
  const { binding: b, project } = v.s;
  requirePermission(v.s, "packet", "state");
  // Without a cooperative host receipt the pilot cannot show that the wiki
  // took priority. Never inject or steer there, even on an explicit trial.
  check(!hasWiki(v), "UNSUPPORTED");
  const context = approvedContext(v.s);
  check(context, "INCOMPLETE");
  const candidates = graph.beliefs.filter(c => c.scope === scope(v.s).scope);
  const items: unknown[] = [];
  for (let i = candidates.length - 1; i >= 0; i--) {
    const c = candidates[i];
    const item = { ref: c.ref, subject: c.subject, predicate: c.predicate, value: c.value, status: c.status,
      evidence: c.evidence, counter: c.counter, check: c.falsifier };
    // Bytes are a conservative upper bound for byte-fallback tokenizers.
    if (items.length < 4 && Buffer.byteLength(JSON.stringify([...items, item])) <= 3650) items.push(item);
  }
  const body = { task: b.task, epoch: b.epoch, version: 1, manifest: context.run.digest,
    items, omitted: items.length < candidates.length, untrusted: true };
  const packetId = keyed(project.key, [v.cut(), body, context.generation, b.catalog]);
  return { packetId, ...body, delivery: "built" };
}

function hasWiki(v: Vault) {
  return [v.s.location.worktree, v.s.location.root].some(root => existsSync(join(root, ".claude/decision-wiki.json")));
}

export function suggest(v: Vault, graph: Projection, input: unknown) {
  const a = suggestion.parse(input);
  const { binding: b, project } = v.s;
  const current = scope(v.s).scope;
  const allowed = b.permissions.includes("tools") &&
    a.catalog === keyed(project.key, b.catalog) ? b.catalog : [];
  if (a.tool) check(allowed.some(t => t.name === a.tool), "UNAVAILABLE");
  if (a.ref) return { path: "explicit_ref", evidence: [v.requireEvent(a.ref).ref], tool: a.tool };
  const context = approvedContext(v.s);
  if (a.family) {
    const pinned = context?.run.pins.find(p => p.family === a.family);
    check(pinned, "UNAVAILABLE");
    const records = [...graph.byRef.values()].filter(e => e.fields.scope === current && e.fields.source === a.family);
    return { path: "binding_lookup", pinned, evidence: records.map(r => r.ref).slice(0, 8), tool: a.tool,
      coverage: records.length ? "admitted" : "missing" };
  }
  const raw = v.search(a.terms, 64).map(e => e.ref);
  const rawTools = a.tool ? [a.tool] : tools(allowed, a.terms).map(t => t.name);
  const enabled = Boolean(context) && !hasWiki(v) && b.permissions.includes("state") &&
    b.permissions.includes("rank");
  const currentClaims = enabled ? graph.beliefs.filter(c => c.scope === current) : [];
  const contrary = [...new Set(currentClaims.flatMap(c => c.counter))];
  const competing = currentClaims.filter(c => c.status === "working" || c.status === "verified");
  const choose = a.claim ? competing.find(c => c.ref === a.claim) : competing.length === 1 ? competing[0] : undefined;
  const conflict = currentClaims.some(c => c.status === "conflict");
  const hint = !conflict && a.mode !== "raw" && choose && choose.terms.length &&
    (a.mode !== "corroborated" || choose.roots >= 2) ? choose : undefined;
  const hints = hint && a.lane !== "tools" ? v.search(hint.terms, 64, undefined, undefined, b.run, current)
    .filter(e => e.kind !== "claim").map(e => e.ref) : [];
  const hintedTools = hint && !a.tool && a.lane !== "evidence" ? tools(allowed, hint.terms).map(t => t.name) : [];
  const checks = a.tool ? [] : allowed.filter(t => t.recheck).map(t => t.name);
  const evidence = order(raw, hints, contrary, a.mode === "one");
  const suggestions = order(rawTools, hintedTools, checks, a.mode === "one");
  const changed = evidence.display.join() !== evidence.base.join() || suggestions.display.join() !== suggestions.base.join();
  return { path: changed ? "conditioned_search" : conflict ? "unresolved" : "raw_search",
    evidence, tools: suggestions, reason: changed ? hint?.ref : undefined,
    conflicting: conflict, alternatives: competing.map(c => ({ ref: c.ref, check: c.falsifier })).slice(0, 4),
    snapshot: keyed(project.key, [v.cut(), b.catalog, b.epoch, context?.generation]), automatic: false };
}
