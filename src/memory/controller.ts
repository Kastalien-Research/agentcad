import type { Session } from "./authority.js";
import { invoke, protocol } from "./broker.js";
import { liveRun, packet, suggest } from "./beliefs.js";
import { scope } from "./evidence.js";
import { available } from "./intake.js";
import { type Data, canonical, hash, id, integer, object, oneOf, random, requireThat } from "./kernel.js";
import { usingVault } from "./vault.js";

// The cooperating host owns the context epoch, request construction and the
// optional evidence of submission. Do not expose this port through Code Mode.
export function offer(s: Session, epoch: number, selection: Data, wikiPresent: boolean) {
  s.check("witness");
  return usingVault(s.authority, s.principal.audience, v => {
    available(s, v, "witness");
    const built = packet(s, v, integer(epoch), wikiPresent);
    const cards = suggest(s, v, selection, wikiPresent);
    const digest = hash(canonical([built.body, cards]));
    v.db.run(`UPDATE exposure SET stage='offered',digest=? WHERE id=?`, digest, built.handle);
    return { ...built, cards, digest };
  });
}

export function witness(s: Session, data: Data, wikiPresent: boolean) {
  s.authority.require("inject");
  requireThat(!wikiPresent, "UNSUPPORTED");
  const p = object(data, "handle stage digest epoch");
  const stage = oneOf(p.stage, "approved included submitted unknown");
  s.check("witness");
  return usingVault(s.authority, s.principal.audience, v => {
    available(s, v, "witness");
    const row = v.db.one("SELECT * FROM exposure WHERE id=? AND principal=?", id(p.handle), s.principal.digest);
    requireThat(liveRun(s) && row && row.vault === v.meta.id && row.cut === v.meta.cut && row.expires > s.now
      && row.scope === scope(s) && row.epoch === s.authority.control().epoch
      && p.epoch === JSON.parse(row.details).epoch && row.digest === p.digest, "STALE_VIEW");
    const transitions = ["offered", "approved", "included", "submitted"];
    requireThat(row.stage !== "unknown" && row.stage !== "submitted"
      && (stage === "unknown" || transitions.indexOf(stage) === transitions.indexOf(row.stage) + 1), "FENCED");
    v.db.run("UPDATE exposure SET stage=? WHERE id=?", stage, row.id);
    return { stage, handle: row.id };
  });
}

// Programmatic reduction only. Every hop consumes the same view, deadline
// and read/byte budget. No untrusted data can request another tool or model.
export function investigate(s: Session, input: Data) {
  const p = object(input, "terms reads bytes depth");
  const maxReads = integer(p.reads ?? 20, 1, 20);
  const maxBytes = integer(p.bytes ?? 262144, 0, 262144);
  const depth = integer(p.depth ?? 2, 0, 2);
  const deadline = performance.now() + 2000;
  let view = "";
  let reads = 0;
  let bytes = 0;
  const seen = new Set<string>();
  const citations: Data[] = [];
  const pending: Data[] = [];
  const gaps: string[] = [];
  function call(op: string, params: Data) {
    requireThat(performance.now() < deadline && reads < maxReads, "LIMIT");
    reads++;
    const result = invoke(s, { schema: protocol, op, params, requestId: random(), ...(view ? { view } : {}) });
    view = result.view;
    return result;
  }
  const page = call("search", { terms: p.terms, limit: 4 });
  for (const hit of page.items) pending.push({ ref: hit.ref, level: 0 });
  while (pending.length && reads < maxReads && bytes < maxBytes && performance.now() < deadline) {
    const { ref, level } = pending.shift()!;
    if (seen.has(ref)) continue;
    seen.add(ref);
    if (maxBytes - bytes < 65536) { gaps.push("Insufficient budget for another full page"); break; }
    try {
      const result = call("read", { ref });
      const part = result.items[0];
      bytes += part.range[1];
      citations.push({ ref, range: part.range, digest: part.spanDigest, kind: part.kind, provenance: part.provenance });
      if (part.total > part.range[1]) gaps.push("Long evidence requires continuation");
      if (level < depth) {
        for (const edge of part.links.slice(0, 4)) pending.push({ ref: edge.ref, level: level + 1 });
        if (part.links.length > 4) gaps.push("Link budget");
      }
    } catch (e) {
      if (e instanceof Error && e.message === "UNAVAILABLE") gaps.push("A premise has no available body");
      else throw e;
    }
  }
  return { view, coverage: page.coverage, citations, missing: gaps, next: page.next,
    incomplete: page.truncated || pending.length > 0 || gaps.length > 0, cost: { reads, bytes } };
}
