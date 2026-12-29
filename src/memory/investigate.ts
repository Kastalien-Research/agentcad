import { performance } from "node:perf_hooks";
import { z } from "zod";
import { stable } from "./base.js";
import { fact, ref, type Link } from "./events.js";
import { type Snapshot, usable } from "./projection.js";

export const question = z.object({ roots: ref.array().min(1).max(4), test: fact }).strict();
const supporting = new Set(["observed_from", "based_on", "derived_from"]);
const limits = { depth: 2, branches: 4, reads: 20, bytes: 256 * 1024, milliseconds: 500 };

/** Fixed, local reduction for a named predicate. All reads share the
 * authority transaction, cut, deadline and counters. No tools or models. */
export function investigate(snapshot: Snapshot, input: z.infer<typeof question>) {
  const { v } = snapshot;
  const deadline = performance.now() + limits.milliseconds;
  const used = { reads: 0, branches: 0, bytes: 0 };
  const unresolved: { ref: string; reason: string }[] = [];
  const evidence: {
    ref: string;
    range: [number, number];
    digest: string;
    supports: boolean;
    duplicate: boolean;
    path: string[];
  }[] = [];
  const origins = new Map<string, Set<boolean>>();
  const unknown = (target: string, reason: string) => {
    unresolved.push({ ref: target, reason });
  };
  const visited = new Set<string>();
  function walk(target: string, path: string[], via?: Link) {
    if (used.reads >= limits.reads || performance.now() >= deadline) return unknown(target, "read budget");
    used.reads++;
    const item = v.get(target);
    if (via?.range && (via.range[0] !== 0 || via.range[1] !== item.bytes)) return unknown(target, "partial source");
    if (stable(item.fields.scope) !== stable(v.scope)) return unknown(target, "historical scope");
    const claim = snapshot.claims.get(target);
    if (claim && !usable(claim)) return unknown(target, claim.status);
    const { fact: f, origin } = item.fields;
    if (f && origin && item.provenance === "executor") {
      if (f.subject !== input.test.subject || f.predicate !== input.test.predicate)
        return unknown(target, "different predicate");
      if (item.bytes === null || !item.digest || used.bytes + item.bytes > limits.bytes)
        return unknown(target, "byte budget");
      const raw = v.bytes(item);
      used.bytes += raw.length;
      if (raw.toString() !== [f.subject, f.predicate, f.value].join(" ")) return unknown(target, "unverified");
      const supports = f.value === input.test.value;
      const prior = origins.get(origin);
      evidence.push({ ref: target, range: [0, raw.length], digest: item.digest, supports, duplicate: !!prior, path });
      origins.set(origin, (prior ?? new Set()).add(supports));
      return;
    }
    if (visited.has(target)) return;
    visited.add(target);
    if (path.length >= limits.depth) return unknown(target, "depth");
    const links = item.links.filter((l) => supporting.has(l.relation));
    if (!links.length) return unknown(target, "no measured basis");
    for (const link of links) {
      if (used.branches >= limits.branches) return unknown(target, "branch budget");
      used.branches++;
      walk(link.ref, [...path, target], link);
    }
  }
  for (const root of new Set(input.roots)) walk(root, []);
  const results = [...origins.values()];
  return {
    test: input.test,
    used,
    limits,
    unresolved,
    evidence,
    delegation: "off",
    supporting: results.filter((r) => r.size === 1 && r.has(true)).length,
    contrary: results.filter((r) => r.size === 1 && r.has(false)).length,
    conflicting: results.filter((r) => r.size > 1).length,
    coverage: snapshot.incomplete || unresolved.length ? "partial" : "selected paths only",
  };
}
