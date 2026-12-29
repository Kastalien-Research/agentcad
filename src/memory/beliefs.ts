import type { Owner, Session } from "./authority.js";
import { type Data, canonical, hash, id, list, object, oneOf, random, requireThat } from "./kernel.js";
import { scope, safe } from "./evidence.js";
import { inventory, search } from "./history.js";
import type { Vault } from "./vault.js";

// Rebuild directly from the permitted cut. Vetoes survive the removal or
// expiry of the material that caused them. One measurement family = one root.
export function graph(s: Session, v: Vault): {claims: Data[]; changes: Data[]} {
  s.authority.require("state");
  const rows = inventory(v);
  const edges = new Map<string, Data[]>();
  for (const edge of v.db.all("SELECT * FROM v.edges")) {
    if (!edges.has(edge.source)) edges.set(edge.source, []);
    edges.get(edge.source)!.push(edge);
  }
  const blocked = new Map(v.db.all("SELECT * FROM v.veto").map(r => [r.eid, r.status]));
  const facts = new Map<string, Data>();
  const claims: Data[] = [];
  const changes: Data[] = [];
  const current = scope(s);
  for (const row of rows) {
    const fields = JSON.parse(row.fields);
    const bases = edges.get(row.eid) ?? [];
    const evidence = bases.filter(e => /^(based_on|derived_from|observed_from)/.test(e.relation));
    const support = evidence.map(e => facts.get(e.target));
    const origins = new Set<string>();
    const witnesses = new Map<string, Data>();
    const stale = support.some(item => !item?.eligible) || blocked.has(row.eid) || row.scope !== current;
    const direct = row.kind === "measurement" && row.provenance === "executor" && row.origin;
    if (direct) {
      origins.add(row.origin);
      witnesses.set(row.origin, fields);
    }
    for (const item of support) {
      for (const root of item?.origins ?? []) origins.add(root);
      for (const [root, measurement] of item?.witnesses ?? []) witnesses.set(root, measurement);
    }
    facts.set(row.eid, { origins, witnesses, eligible: !stale });
    if (row.kind === "challenge") changes.push({ ref: v.ref(row.eid), ...fields,
      target: bases.find(e => e.relation === "questions")?.target, scope: row.scope });
    if (row.kind !== "claim" && !direct) continue;
    const agreeing = [...witnesses.values()].filter(m => m.subject === fields.subject && m.predicate === fields.predicate
      && m.value === fields.value && ["direct-v1", "independent-v1"].includes(m.validator));
    const verified = agreeing.some(m => m.validator === "direct-v1") || agreeing.length >= 2;
    const status = blocked.get(row.eid) ?? (stale ? "stale" : verified ? "verified" : "working");
    claims.push({ ...fields, status, ref: v.ref(row.eid), scope: row.scope, expires: row.expires,
      origins: origins.size, agreeing: agreeing.length, basis: bases.map(e => ({ ref: v.ref(e.target), relation: e.relation })),
      type: row.kind, task: row.task });
  }
  // A pair of proven, inconsistent observations requires reconciliation.
  const conflict = new Set<string>();
  for (const left of claims.filter(c => c.status === "verified")) {
    for (const right of claims) {
      if (left.subject !== right.subject || left.predicate !== right.predicate || left.value === right.value ||
        left.scope !== right.scope) continue;
      if (right.status === "verified") {
        conflict.add(left.ref);
        conflict.add(right.ref);
      } else if (right.status === "working") right.status = "refuted";
    }
  }
  for (const c of claims) if (conflict.has(c.ref)) c.status = "conflict";
  return { claims, changes: changes.map(r => ({ ...r, target: r.target ? v.ref(r.target) : null })) };
}

export function state(s: Session, v: Vault, name: string): Data[] {
  const { claims, changes } = graph(s, v);
  const current = claims.filter(c => c.scope === scope(s));
  switch (name) {
    case "claims": return claims;
    case "constraints": return current.filter(c => ["verified", "conflict"].includes(c.status));
    case "unresolved": return current.filter(c => !["verified", "superseded"].includes(c.status));
    case "changes": return changes.filter(r => r.scope === scope(s));
    case "entities":
      return [...new Set(current.map(c => c.subject))].map(subject => ({
        subject, assertions: current.filter(c => c.subject === subject).map(c => ({ ref: c.ref, value: c.value, status: c.status })),
      }));
    default: requireThat(false);
  }
}

export function setCatalog(a: Owner, version: string, tools: Data[]) {
  a.db.transaction(() => {
    a.db.run("DELETE FROM catalog");
    for (const tool of tools) {
      object(tool, "name description tags check");
      a.db.run("INSERT INTO catalog VALUES(?,?,?,?,?)", id(tool.name), safe(tool.description),
        list(tool.tags, id, 16).join(" "), id(version), tool.check === true ? 1 : 0);
    }
    a.bump();
  });
}

function rankTools(tools: Data[], query: string[]) {
  const keywords = [...new Set(query.map(q => q.toLowerCase()))];
  return tools.map(t => {
    const score = keywords.reduce((sum, term) => sum + (t.name.toLowerCase().includes(term) ? 4 : 0)
      + (t.tags.toLowerCase().includes(term) ? 2 : 0) + (t.description.toLowerCase().includes(term) ? 1 : 0), 0);
    return { name: t.name, score, check: Boolean(t.is_check) };
  }).filter(t => t.score > 0).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).slice(0, 64);
}

export function lane(raw: string[], hint: string[], contrary: string[], arm: string) {
  const unique = (items: string[]) => [...new Set(items)];
  const base = unique([...contrary, ...raw]).slice(0, 8);
  if (arm === "control" || !hint.length || canonical(raw) === canonical(hint)) return base;
  if (arm === "one") {
    const rank = (list: string[], value: string) => list.includes(value) ? list.indexOf(value) + 1 : Infinity;
    const score = (v: string) => 1 / (4 + rank(raw, v)) + 0.25 / (4 + rank(hint, v));
    const best = unique([...hint, ...raw]).filter(x => !base.includes(x))
      .sort((a, b) => score(b) - score(a) || rank(raw, a) - rank(raw, b) || a.localeCompare(b))[0];
    return best ? unique([...contrary, ...raw.slice(0, 6), best, ...raw]).slice(0, 8) : base;
  }
  return unique([...contrary, ...hint, ...raw]).slice(0, 8);
}

export function liveRun(s: Session) {
  const p = s.principal;
  if (!s.authority.enabled("registry") || !s.authority.enabled("contacts") || !p.snapshot || !p.environment || !p.run || !p.task) return false;
  const run = s.db.one(`SELECT r.*, t.generation FROM runs r JOIN active t ON t.run=r.id
    WHERE r.id=? AND r.work=?`, p.run, p.task);
  if (!run || run.owner !== s.actor || hash(run.manifest) !== run.digest) return false;
  const manifest = JSON.parse(run.manifest);
  if (manifest.snapshot !== p.snapshot || manifest.environment !== p.environment) return false;
  const assignment = s.db.one("SELECT * FROM assignments WHERE problem=? AND lease>? AND active=1", p.task, s.now);
  if (!assignment || assignment.owner !== s.actor || assignment.generation !== manifest.assignment) return false;
  return manifest.pins.length > 0 && manifest.pins.every((pin: Data) => {
    const material = s.db.one(`SELECT e.contents FROM loaded l JOIN editions e ON l.edition=e.id JOIN families f ON f.id=e.family
      WHERE (f.required IS NULL OR f.required=e.id) AND l.run=? AND l.attempt=? AND l.actor=? AND l.edition=?
      AND e.digest=l.digest AND e.withdrawn IS NULL AND e.family=? AND e.digest=?`,
    run.id, run.generation, s.actor, pin.edition, pin.family, pin.digest);
    return material && hash(material.contents) === pin.digest;
  });
}

export function suggest(s: Session, v: Vault, p: Data, wikiPresent: boolean) {
  object(p, "terms version arm choice tool ref corroborated binding");
  const terms = list(p.terms, t => safe(t, 80), 12);
  const arm = oneOf(p.arm ?? "control", "control one full");
  const tools = s.db.all("SELECT * FROM catalog WHERE version=?", id(p.version));
  if (p.tool) requireThat(tools.some(t => t.name === p.tool), "UNAVAILABLE");
  const binding = p.binding ? object(p.binding, "subject predicate") : undefined;
  const live = liveRun(s);
  const { claims, changes } = graph(s, v);
  const current = claims.filter(c => c.scope === scope(s));
  const keyed = binding && live ? inventory(v).filter(e => {
    if (e.kind !== "measurement" || e.scope !== scope(s) || e.provenance !== "executor") return false;
    const fact = JSON.parse(e.fields);
    return fact.subject === binding.subject && fact.predicate === binding.predicate && fact.validator === "direct-v1"
      && current.some(c => c.ref === v.ref(e.eid) && c.status === "verified");
  }) : [];
  const rawEvidence = p.ref ? [v.ref(v.event(p.ref).eid)] : binding ? keyed.map(e => v.ref(e.eid))
    : search(v, { terms }, 64).map(r => r.ref);
  const rawTools = p.tool ? [id(p.tool)] : rankTools(tools, terms).map(t => t.name);
  const applicable = current.filter(c => c.type === "claim" && ["working", "verified"].includes(c.status)
    && !current.some(other => other.subject === c.subject && other.predicate === c.predicate
      && other.value !== c.value && other.status === "verified"));
  const chosen = p.choice ? applicable.find(c => c.ref === p.choice) : applicable.length === 1 ? applicable[0] : undefined;
  const use = !p.ref && !binding && live && !wikiPresent && (p.choice || applicable.length === 1) && !current.some(c => c.status === "conflict") && chosen
    && (!p.corroborated || chosen.agreeing >= 2) && chosen.terms.length;
  const query = use ? chosen!.terms : [];
  const contrary = changes.filter(r => r.scope === scope(s)).slice(-1).map(r => r.ref);
  const check = contrary.length || (applicable.length > 1 && !p.choice) || current.some(c => c.status === "conflict") ? tools.filter(t => t.is_check).slice(0, 1).map(t => t.name) : [];
  const evidence = query.length && !p.ref && s.authority.enabled("evidence")
    ? search(v, { terms: query, scope: scope(s) }, 64).map(r => r.ref) : [];
  const toolHints = query.length && !p.tool && s.authority.enabled("tools") ? rankTools(tools, query).map(t => t.name) : [];
  const evidenceCards = lane(rawEvidence, evidence, p.ref || binding ? [] : contrary, arm);
  const toolCards = lane(rawTools, toolHints, p.tool ? [] : check, arm);
  return { evidence: evidenceCards, tools: toolCards,
    path: p.ref ? "explicit_ref" : binding ? (keyed.length === 1 ? "binding_lookup" : "unresolved") : (toolHints.length || evidence.length) && arm !== "control" ? "conditioned_search" : "raw_search",
    current: live, competing: applicable.length > 1 && !p.choice, counterevidence: contrary,
    raw: { evidence: rawEvidence.slice(0, 8), tools: rawTools.slice(0, 8) },
    displaced: { evidence: rawEvidence.slice(0, 8).filter(r => !evidenceCards.includes(r)),
      tools: rawTools.slice(0, 8).filter(r => !toolCards.includes(r)) } };
}

// A witness must attest exact inclusion separately. A preview, MCP read or
// selection alone never marks a packet delivered.
export function packet(s: Session, v: Vault, epoch: number, wikiPresent: boolean) {
  s.authority.require("inject");
  requireThat(!wikiPresent && liveRun(s) && v.config.model, "UNSUPPORTED");
  const claims = state(s, v, "claims").filter(c => c.scope === scope(s) && c.status !== "stale");
  const cards: Data[] = [];
  const render = (data: Data[]) => JSON.stringify({ schema: 1, task: s.principal.task, scope: scope(s),
    epoch, generation: v.meta.cut, omitted: data.length < claims.length, data });
  // A conservative UTF-8 byte budget also bounds byte-fallback tokens.
  for (let i = claims.length - 1; i >= 0; i--) {
    const c = claims[i];
    const card = { ref: c.ref, status: c.status, subject: c.subject, value: c.value, check: c.falsifier };
    if (cards.length < 4 && Buffer.byteLength(render([...cards, card])) <= 512) cards.push(card);
  }
  const body = render(cards);
  requireThat(Buffer.byteLength(body) <= 512, "LIMIT");
  const handle = random();
  v.db.run("INSERT INTO exposure VALUES(?,?,?,?,?,?,?,?,?,?)", handle, s.principal.digest, v.meta.id, v.meta.cut,
    s.authority.control().epoch, scope(s), hash(body), "built", JSON.stringify({ epoch }), s.now + 60000);
  return { handle, body };
}
