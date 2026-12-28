import { z } from "zod";
import { check, count, key, tag } from "./trust.js";
import { linksFor, ref, type Fields } from "./events.js";
import type { Vault } from "./vault.js";

const investigation = z
  .object({
    roots: ref.array().min(1).max(4),
    subject: key,
    predicate: key,
    unit: key.optional(),
    depth: count.max(2).default(2),
  })
  .strict();

/** A bounded, programmatic reduction of cited measurements. No delegated
 * credentials, tool execution, inferred truth from prose or model calls.
 * The parent owns one budget shared across every branch of the frozen cut. */
export function investigate(v: Vault, selected: Set<string>, raw: unknown) {
  const p = investigation.parse(raw);
  const deadline = performance.now() + 500;
  const missing = new Set<string>();
  const seen = new Set<string>();
  const origins = new Map<string, Set<string>>();
  const citations: {
    ref: string;
    session: string;
    run: string | null;
    scope: string;
    origin: string;
    value: string;
    range: number[] | null;
    digest: string | null;
  }[] = [];
  const cost = { reads: 0, exactBytes: 0, modelCalls: 0, children: 0 };
  const roots = new Set(p.roots);
  check(
    [...roots].every((id) => selected.has(id)),
    "UNAVAILABLE"
  );
  // Breadth first means a repeated reference is reached at its shortest depth.
  const pending = [...roots].map((id) => ({ id, depth: 0 }));
  for (const { id, depth } of pending) {
    if (seen.has(id)) continue;
    if (!selected.has(id)) {
      missing.add("outside selection");
      continue;
    }
    if (depth > p.depth) {
      missing.add("depth");
      continue;
    }
    if (cost.reads === 20 || performance.now() >= deadline) {
      missing.add("budget");
      break;
    }
    seen.add(id);
    cost.reads++;
    const event = v.event(id);
    const fields: Fields = JSON.parse(event.fields);
    if (event.kind === "gap") missing.add("gap");
    for (const link of linksFor(fields)) {
      if (["based_on", "derived_from", "observed_from", "challenges"].includes(link.relation))
        pending.push({ id: link.ref, depth: depth + 1 });
    }
    const m = fields.measure;
    if (
      !m ||
      !fields.root ||
      event.role !== "executor" ||
      m.subject !== p.subject ||
      m.predicate !== p.predicate ||
      m.unit !== p.unit
    )
      continue;
    if (event.size !== null) {
      if (event.size > 65536 || cost.exactBytes + event.size > 262144) {
        missing.add("exact byte budget");
        continue;
      }
      cost.exactBytes += v.bytes(event).length;
    }
    // Count observation families within the same scope, even across sessions.
    const origin = tag(v.ctx.secret, "reduction", event.scope, fields.root);
    if (!origins.has(origin)) origins.set(origin, new Set());
    origins.get(origin)!.add(m.value);
    citations.push({
      ref: id,
      session: event.sid,
      run: event.run,
      scope: event.scope,
      origin,
      value: m.value,
      range: event.size === null ? null : [0, event.size],
      digest: event.digest,
    });
  }
  const groups = [...origins].map(([origin, values]) => ({ origin, values: [...values] }));
  const outcomes = new Map<string, Set<string>>();
  for (const c of citations) {
    if (!outcomes.has(c.scope)) outcomes.set(c.scope, new Set());
    outcomes.get(c.scope)!.add(c.value);
  }
  const conflicts = [...outcomes]
    .filter(([, values]) => values.size > 1)
    .map(([scope, values]) => ({ scope, values: [...values] }));
  if (!citations.length) missing.add("no matching trusted measurement in selection");
  return {
    answer: "observed measurements only",
    citations,
    groups,
    conflicts,
    missing: [...missing],
    cost,
    complete: missing.size === 0,
    universalConclusion: false,
  };
}
