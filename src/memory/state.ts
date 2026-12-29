import { z } from "zod";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { canonical, check, distinct, id, sha, uid } from "./common.js";
import { scope } from "./intake.js";
import { card, hits, terms, windowOf } from "./search.js";
import type { Event, Vault } from "./vault.js";

export type Claim = {
  ref: string;
  subject: string;
  predicate: string;
  object: string;
  unit?: string;
  status: string;
  scope_ref: string;
  expires: number;
  basis: string[];
  falsifier: string;
  terms: string[];
  roots: number;
  contrary: string[];
  reason?: string;
};
type Fact = { subject: string; predicate: string; value: string; unit?: string };
const same = (a: Fact, b: Fact) => a.value === b.value && a.unit === b.unit;
const sameProperty = (a: Fact, b: Fact) => a.subject === b.subject && a.predicate === b.predicate;

// Rebuild from the authorized cut. Dependencies point backward only. Record
// origin identity at the measuring instrument, never from a report or a vote.
export function graph(v: Vault, events: Event[]) {
  const nodes = new Map<string, { eligible: boolean; origins: Set<string>; facts: Map<string, Fact> }>();
  const facts = events
    .filter((e) => e.kind === "measurement" && e.role === "executor" && e.fidelity !== "quota")
    .map((e) => ({ e, data: JSON.parse(e.payload) }));
  const claims: Claim[] = [];
  const denied = new Map(
    v.all<{ eid: string; reason: string }>("SELECT * FROM v.veto").map((row) => [row.eid, row.reason]),
  );
  const current = v.mask(scope(v.c));
  const u = v.c.user;
  for (const e of events) {
    const data = JSON.parse(e.payload);
    const links = v.links(e.eid);
    let eligible =
      e.scope === current &&
      !denied.has(e.eid) &&
      e.fidelity !== "quota" &&
      !!u.task &&
      !!u.snapshot &&
      !!u.environment &&
      !!u.toolVersion;
    const origins = new Set<string>();
    const evidence = new Map<string, Fact>();
    if (e.kind === "measurement" && e.role === "executor" && data.origin) {
      origins.add(data.origin);
      evidence.set(data.origin, data.measurement);
    }
    for (const link of links) {
      if (link.relation === "supersedes" || link.relation === "contradicts") continue;
      const node = nodes.get(link.target);
      if (!node?.eligible) {
        eligible = false;
        continue;
      }
      for (const [family, measurement] of node.facts) {
        origins.add(family);
        evidence.set(family, measurement);
      }
    }
    if (e.kind === "claim") {
      const b = data.belief;
      const contra = facts.filter(
        (row) =>
          row.e.scope === e.scope && sameProperty(b, row.data.measurement) && !same(b, row.data.measurement),
      );
      const supporting = [...evidence.values()].filter((m) => sameProperty(b, m) && same(b, m));
      const opposite = new Set(contra.map((r) => r.data.origin));
      const veto = denied.get(e.eid);
      let status = eligible ? (supporting.length >= 2 ? "verified" : "working") : "stale";
      if (veto) status = veto;
      if (opposite.size >= 2) status = "refuted";
      else if (opposite.size > 0) status = "questioned";
      eligible = ["working", "verified"].includes(status);
      claims.push({
        ref: v.ref(e.eid),
        subject: b.subject,
        predicate: b.predicate,
        object: b.value,
        unit: b.unit,
        scope_ref: e.scope,
        status,
        expires: e.expires,
        basis: links.map((l) => v.ref(l.target)),
        falsifier: b.falsifier,
        terms: b.terms,
        roots: supporting.length,
        contrary: contra.map((r) => v.ref(r.e.eid)),
        reason: veto,
      });
    }
    nodes.set(e.eid, { eligible, origins, facts: evidence });
  }
  return claims;
}

function allowed(v: Vault) {
  const c = v.c;
  const u = c.user;
  if (u.wiki || [u.tree, c.meta.source].some((dir) => existsSync(join(dir, ".claude/decision-wiki.json"))))
    return false;
  if (!u.snapshot || !u.environment || !u.toolVersion || !u.task) return false;
  if (!u.run) return !c.one("SELECT 1 FROM attempts WHERE work=?", u.task);
  const row = c.one<{ descriptor: string; digest: string; generation: number }>(
    `SELECT descriptor,digest,w.generation FROM manifests
    JOIN attempts USING(work,run) JOIN works w USING(work) WHERE work=? AND run=? AND w.active=1`,
    u.task,
    u.run,
  );
  if (!row) return false;
  const manifest = JSON.parse(row.descriptor);
  if (
    sha(row.descriptor) !== row.digest ||
    manifest.assignment !== row.generation ||
    manifest.tree !== sha(u.tree) ||
    manifest.snapshot !== u.snapshot ||
    manifest.environment !== u.environment
  )
    return false;
  const pins = manifest.pins as { edition: string; digest: string }[];
  return pins.every((pin) =>
    c.one(
      "SELECT 1 FROM editions WHERE edition=? AND digest=? AND withdrawn IS NULL",
      pin.edition,
      pin.digest,
    ),
  );
}

export function packet(v: Vault, claims: Claim[]) {
  const user = v.c.user;
  // Budget conservatively without assuming a particular model tokenizer.
  // References inside a packet are suffixes relative to its single base.
  const suffix = (ref: string) => ref.slice(v.prefix.length);
  const packet = {
    task: user.task,
    epoch: user.epoch,
    version: "projection-1",
    base: v.prefix,
    scope: v.mask(scope(v.c)),
    omitted: false,
    items: [] as Partial<Claim>[],
  };
  for (let index = claims.length - 1; index >= 0; index--) {
    const claim = claims[index];
    const item = {
      ref: suffix(claim.ref),
      subject: claim.subject,
      predicate: claim.predicate,
      object: claim.object,
      status: claim.status,
      falsifier: claim.falsifier,
      basis: claim.basis.map(suffix),
      contrary: claim.contrary.map(suffix),
    };
    if (
      packet.items.length === 4 ||
      Buffer.byteLength(JSON.stringify({ ...packet, items: [...packet.items, item] })) > 512
    ) {
      packet.omitted = true;
      continue;
    }
    packet.items.push(item);
  }
  check(Buffer.byteLength(JSON.stringify(packet)) <= 512, "LIMIT");
  return packet;
}

type Item = { id: string; [k: string]: unknown };
export function reorder(
  raw: Item[],
  hint: Item[],
  reserve: Item | undefined,
  policy: "full" | "one" | "off",
) {
  const unique = (list: Item[]) => [...new Map(list.map((i) => [i.id, i])).values()].slice(0, 8);
  const required = reserve ? [reserve] : [];
  const baseline = unique([...required, ...raw]);
  if (
    policy === "off" ||
    !hint.length ||
    canonical(raw.map((i) => i.id)) === canonical(hint.map((i) => i.id))
  )
    return baseline;
  if (policy === "full") return unique([...required, ...hint, ...raw]);
  const protect = unique([...required, ...raw.slice(0, 6)]);
  const score = (item: Item) => {
    const r = raw.findIndex((i) => i.id === item.id);
    return (r < 0 ? 0 : 1 / (r + 5)) + 0.25 / (5 + hint.indexOf(item));
  };
  const winner = hint
    .filter((h) => !baseline.some((b) => b.id === h.id))
    .sort((a, b) => score(b) - score(a) || a.id.localeCompare(b.id))[0];
  return winner ? unique([...protect, winner, ...raw]) : baseline;
}
function tools(v: Vault, query: string[]) {
  const score = (s: string) =>
    query.reduce((n, q) => n + Number(s.toLowerCase().includes(q.toLowerCase())), 0);
  return v.c.policy.tools
    .map((t) => ({
      id: t.name,
      schema: t.schema,
      weight: 4 * score(t.name) + score(t.description) + 2 * score(t.tags.join(" ")),
    }))
    .filter((t) => t.weight > 0)
    .sort((a, b) => b.weight - a.weight || a.id.localeCompare(b.id))
    .slice(0, 64)
    .map(({ id: key, schema }) => ({ id: key, schema }));
}

export function state(v: Vault, op: string, p: Record<string, unknown>) {
  const c = v.c;
  c.feature("state");
  const task = c.user.task;
  check(task, "UNAVAILABLE");
  const qualified = allowed(v);
  const events = windowOf(v, { task });
  const claims = graph(v, events);
  const active = claims.filter((k) => ["working", "verified"].includes(k.status));
  const current = v.mask(scope(c));
  const relevant = claims.filter((k) => k.scope_ref === current);
  const frozen = packet(v, relevant);
  if (op === "state") {
    switch (p.view ?? "claims") {
      case "claims":
        return claims;
      case "entities":
        return distinct(claims.map((k) => k.subject)).map((subject) => ({
          subject,
          assertions: claims.filter((k) => k.subject === subject).map((k) => k.ref),
        }));
      case "constraints":
        return events
          .filter((e) => e.kind === "measurement" && e.scope === current)
          .map((e) => ({ ref: v.ref(e.eid), observed: JSON.parse(e.payload).measurement }));
      case "unresolved":
        return claims.filter((k) => k.status !== "verified");
      case "changes":
        return claims.filter((k) => k.reason || k.contrary.length);
      case "packet":
        c.feature("packet");
        check(qualified && !c.user.wiki, "UNSUPPORTED");
        return [frozen];
      default:
        check(false);
    }
  }
  const policy = z.enum(["off", "one", "full", "corroborated"]).default("full").parse(p.policy);
  const search = terms.parse(p.terms);
  const rawTools = tools(v, search);
  const evidence = (q: string[]) =>
    hits(
      v,
      {
        scope: current,
        kinds: ["output", "test_result", "measurement", "report", "verified_result", "error", "returned"],
      },
      q,
      v.mark.head,
      64,
    ).map((h) => ({ id: v.ref(h.eid) }));
  const raw = evidence(search);
  const candidates = active.filter((k) => policy !== "corroborated" || k.status === "verified");
  const chosen = p.choose
    ? candidates.find((k) => k.ref === p.choose)
    : candidates.length === 1
      ? candidates[0]
      : undefined;
  const eligible =
    qualified &&
    !c.user.wiki &&
    chosen &&
    !events.some((e) => e.kind === "gap" || e.fidelity === "quota") &&
    chosen.terms.length > 0 &&
    chosen.terms.every((t) => c.policy.terms.includes(t));
  const hint = eligible ? chosen.terms : [];
  const treatment = policy === "one" ? "one" : policy === "off" ? "off" : "full";
  const opposite = relevant.flatMap((k) => k.contrary)[0];
  const recheck = c.policy.tools.find((t) => t.recheck);
  let fixed = typeof p.ref === "string" ? v.resolve(p.ref) : undefined;
  if (!fixed && p.key !== undefined) {
    const key = id.parse(p.key);
    check(Object.hasOwn(c.policy.keys, key) && qualified, "UNAVAILABLE");
    fixed = v.resolve(c.policy.keys[key]);
    check(fixed.scope === current, "UNAVAILABLE");
  }
  const selectedTool = typeof p.tool === "string" && c.policy.tools.find((t) => t.name === p.tool);
  if (p.tool) check(selectedTool, "UNAVAILABLE");
  const ranked = fixed
    ? [{ id: v.ref(fixed.eid) }]
    : reorder(
        raw,
        c.enabled("rank") && hint.length ? evidence(hint) : [],
        opposite ? { id: opposite } : undefined,
        treatment,
      );
  const suggested = selectedTool
    ? [{ id: selectedTool.name, schema: selectedTool.schema }]
    : reorder(
        rawTools,
        c.enabled("tools") && hint.length ? tools(v, hint) : [],
        recheck ? { id: recheck.name, schema: recheck.schema } : undefined,
        treatment,
      );
  const cards = ranked.map((row) => card(v, v.resolve(row.id)));
  const route = fixed
    ? p.ref
      ? "explicit_ref"
      : "binding_lookup"
    : eligible && treatment !== "off" && c.enabled("rank")
      ? "conditioned_search"
      : "raw_search";
  const observation = {
    route,
    claim: eligible ? chosen.ref : undefined,
    epoch: c.user.epoch,
    evidence: cards,
    tools: suggested,
    raw: raw.slice(0, 8),
    rawTools: rawTools.slice(0, 8),
    alternatives: active.map((k) => k.ref),
    conflict: active.length > 1 && !chosen,
  };
  if (!c.enabled("packet") || !qualified || c.user.wiki) return [observation];
  const token = uid();
  const expiry = Math.min(c.clock() + 60000, ...events.map((e) => e.expires));
  const digest = sha(canonical([frozen, cards, suggested]));
  v.run(
    "INSERT INTO v.exposures VALUES (?,?,?,?,?,?,?,'offered',?)",
    token,
    c.user.grant,
    v.mark.head,
    c.meta.generation,
    c.user.epoch,
    expiry,
    digest,
    c.clock(),
  );
  return [{ ...observation, packet: frozen, receipt: token, digest }];
}

export function exposure(v: Vault, p: Record<string, unknown>) {
  const c = v.c;
  c.require("witness");
  c.feature("packet");
  const row = v.one<{ fingerprint: string; kind: string }>(
    `SELECT * FROM v.exposures WHERE id=? AND grant_id=? AND cut=? AND policy=? AND epoch=? AND expires>?`,
    id.parse(p.receipt),
    c.user.grant,
    v.mark.head,
    c.meta.generation,
    c.user.epoch,
    c.clock(),
  );
  check(allowed(v) && row && row.fingerprint === p.digest && !c.user.wiki, "STALE_VIEW");
  const stages = ["offered", "approved", "included", "submitted", "dispatched"];
  check(stages[stages.indexOf(row.kind) + 1] === p.stage && typeof p.stage === "string", "FENCED");
  v.run("UPDATE v.exposures SET kind=?,observed=? WHERE id=?", p.stage, c.clock(), id.parse(p.receipt));
  return { stage: p.stage };
}
