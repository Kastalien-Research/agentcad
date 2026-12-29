// Programmatic fallback. The traversal operates on one materialized,
// authorized cut. There is no child process, delegated grant or model call.
import { z } from "zod";
import { canonical, check, id } from "./common.js";
import type { Event, Vault } from "./vault.js";
import { PAGE } from "./vault.js";

const budget = z
  .object({
    depth: z.number().int().min(0).max(2).default(2),
    reads: z.number().int().min(1).max(20).default(20),
    bytes: z
      .number()
      .int()
      .min(1)
      .max(256 * 1024)
      .default(256 * 1024),
  })
  .strict();
type Evidence = {
  ref: string;
  origin: string;
  value: string;
  unit?: string;
  run: string | null;
  scope: string;
  range: number[];
  digest: string;
};

export function investigate(v: Vault, events: Event[], p: Record<string, unknown>) {
  const limits = budget.parse(p.budget ?? {});
  const subject = id.parse(p.subject);
  const predicate = id.parse(p.predicate);
  const scope = id.parse(p.scope);
  check(
    events.every((e) => e.scope === scope),
    "INCOMPLETE",
  );
  const index = new Map(events.map((e) => [v.ref(e.eid), e]));
  const pending = z
    .array(z.string().max(512))
    .min(1)
    .max(20)
    .parse(p.seeds)
    .map((ref) => ({ ref, depth: 0 }));
  const seen = new Set<string>();
  const missing = new Set<string>();
  const citations: Evidence[] = [];
  const families = new Map<string, Set<string>>();
  const conflicts = new Set<string>();
  const cost = { reads: 0, bytes: 0, models: 0 };
  const deadline = performance.now() + 500;
  while (pending.length) {
    if (performance.now() >= deadline || cost.reads >= limits.reads || seen.size >= 64) break;
    const { ref, depth } = pending.shift()!;
    if (seen.has(ref)) continue;
    seen.add(ref);
    const e = index.get(ref);
    check(e, "UNAVAILABLE");
    if (
      e.kind === "measurement" &&
      e.role === "executor" &&
      e.fidelity === "exact" &&
      e.digest &&
      e.length !== null
    ) {
      const { origin, measurement } = JSON.parse(e.payload);
      if (measurement.subject !== subject || measurement.predicate !== predicate) continue;
      if (e.length > Math.min(PAGE, limits.bytes - cost.bytes)) {
        missing.add("span budget");
        continue;
      }
      // Verify the complete unit again. Only normalized facts from the
      // enrolled instrument count. Agent prose cannot manufacture support.
      const bytes = v.read(ref, 0, e.length);
      cost.reads++;
      cost.bytes += bytes.length;
      const family = v.mask(origin);
      const value = canonical([measurement.value, measurement.unit ?? null]);
      const values = families.get(family) ?? new Set<string>();
      if (values.has(value)) continue;
      values.add(value);
      families.set(family, values);
      if (values.size > 1) conflicts.add(family);
      citations.push({
        ref,
        origin: family,
        value: measurement.value,
        unit: measurement.unit,
        run: e.run,
        scope: e.scope,
        range: bytes.range,
        digest: e.digest,
      });
    } else {
      const links = v.links(e.eid);
      if (!links.length) missing.add("unverified leaf");
      else if (depth >= limits.depth) missing.add("depth budget");
      else
        for (const edge of links) {
          const next = v.ref(edge.target);
          if (index.has(next)) pending.push({ ref: next, depth: depth + 1 });
          else missing.add("selection boundary");
        }
    }
  }
  if (pending.length) missing.add("controller budget");
  const values = new Set(citations.map((c) => canonical([c.value, c.unit ?? null])));
  if (values.size > 1) for (const key of families.keys()) conflicts.add(key);
  return {
    answer: !citations.length ? "unresolved" : conflicts.size ? "disagreement" : "consistent observations",
    originRefs: [...families.keys()],
    citations,
    conflicts: [...conflicts],
    missing: [...missing, "roster unknown"],
    cost,
    coverage: "selected evidence only",
    remaining: pending.slice(0, 20).map((p) => p.ref),
  };
}
