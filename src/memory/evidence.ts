import type { Session } from "./authority.js";
import { type Data, base64, canonical, hash, id, integer, list, object, oneOf, requireThat, text } from "./kernel.js";
import type { Vault } from "./vault.js";

export type Mapper = (path: string) => { modules: string[]; revision: string };
export type Edge = { relation: string; target: string };

// Defense in depth for deliberately approved text. A separate grant controls
// every body class. Native hooks never copy stdout, prompts or arguments.
function sensitive(value: string): boolean {
  const raw = value.replace(/\\u([\da-f]{4})/gi, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/\\\//g, "/");
  return /(?:authorization|bearer\s|(?:password|api[_-]?key|secret|token|credential|cookie)[\s:=_"'-]|BEGIN [A-Z ]*PRIVATE KEY|(?:\b[a-z][a-z0-9+.-]{0,25}:\/\/[^/\s]*@)|https?:\/\/\S*\?|(?:^|\s)(?:\/Users|\/home)\/|\.claude\/|decision context for module|private[_ -]?wiki)/i.test(raw) || raw.includes("\0");
}
export function safe(value: unknown, max = 256) {
  const result = text(value, max);
  requireThat(!sensitive(result), "INVALID");
  return result;
}
export function payload(v: Vault, kind: string, input: Data) {
  const missing = { bytes: null, digest: null, body: null, media: null, fidelity: "metadata" };
  if (!Object.hasOwn(input, "text") && !Object.hasOwn(input, "base64")) return missing;
  requireThat(input.base64 === undefined || input.text === undefined);
  if (!v.a.enabled("bodies") || !v.config.bodies.includes(kind)) return missing;
  const binary = input.base64 !== undefined;
  if (binary && !v.config.binary.includes(kind)) return missing;
  requireThat(binary || typeof input.text === "string");
  const body = binary ? base64(input.base64) : Buffer.from(input.text);
  requireThat(body.length <= 8388608, "LIMIT");
  if (!binary) {
    requireThat(body.toString() === input.text);
    if (sensitive(input.text)) return { ...missing, fidelity: "withheld" };
  }
  return { bytes: body.length, digest: hash(body), body, media: binary ? "application/octet-stream" : "text/plain",
    fidelity: oneOf(input.fidelity ?? "exact", "exact redacted excerpt truncated") };
}

export function scope(s: Session) {
  const p = s.principal;
  return hash(canonical(["scope/1", p.task, p.run, p.snapshot, p.environment, p.destination]));
}

function resource(input: unknown) {
  const value = safe(input);
  requireThat(value.split("/").every(part => /^[a-z0-9][a-z0-9_@.:-]*$/i.test(part)));
  return value;
}
function declaration(v: Vault, input: Data, targets: Data[]) {
  object(input, "status sources");
  const status = oneOf(input.status, "cited none unknown");
  const sources = list(input.sources ?? [], raw => {
    const r = object(raw, "resource revision locator property target");
    const target = r.target ? hash(safe(r.target, 512)) : null;
    if (target) requireThat(targets.some(t => t.hash === target));
    return { resource: resource(r.resource), revision: r.revision ? id(r.revision) : null,
      locator: r.locator ? safe(r.locator) : null, property: safe(r.property), target,
      resolution: r.revision && v.db.one("SELECT 1 FROM editions WHERE id=? AND family=?", r.revision, r.resource)
        ? "registered" : "unverified" };
  }, 32);
  requireThat((status === "cited") === Boolean(sources.length));
  return { status, sources };
}

export function fieldsFor(v: Vault, s: Session, sid: string, action: string | null, p: Data, mapper?: Mapper): { fields: Data; edges: Edge[] } {
  const fields = object(p.fields ?? {});
  const edges: Edge[] = [];
  function add(ref: string, relation: string) {
    const target = v.event(ref);
    edges.push({ relation, target: target.eid });
    return target;
  }
  const kind = p.kind;
  if (kind === "proposal") {
    object(fields, "targets grounding tool");
    requireThat(action);
    const targets = list(fields.targets ?? [], raw => {
      const path = safe(raw, 512);
      requireThat(!path.startsWith("/") && !path.includes("\\") && !path.split("/").includes(".."));
      const found = mapper?.(path);
      const mapping = found ? v.seal("map", [s.principal.tree_id, s.principal.snapshot, found.revision]).slice(0, 20) : null;
      return { hash: hash(path), mapping, modules: found?.modules.map(name => id(name) + "@" + mapping) ?? [] };
    });
    const grounding = fields.grounding ? declaration(v, fields.grounding, targets) : { status: "unreported", sources: [] };
    return { fields: { targets, grounding, tool: fields.tool ? id(fields.tool) : null }, edges };
  }
  if (kind === "ground") {
    object(fields, "grounding proposal supersedes");
    const proposal = add(fields.proposal, "declares");
    requireThat(proposal.kind === "proposal" && proposal.sid === sid && proposal.action === action, "UNAVAILABLE");
    const last = v.db.one(`SELECT eid FROM ${v.slot}.events WHERE action=? AND kind IN ('ground','proposal') ORDER BY seq DESC LIMIT 1`, action);
    if (fields.supersedes) {
      const older = add(fields.supersedes, "supersedes");
      requireThat(last?.eid === older.eid && older.action === action, "FENCED");
    } else requireThat(last?.eid === proposal.eid && JSON.parse(proposal.fields).grounding.status === "unreported", "FENCED");
    return { fields: { grounding: declaration(v, fields.grounding, JSON.parse(proposal.fields).targets) }, edges };
  }
  if (kind === "association") {
    object(fields, "module resource revision");
    return { fields: { module: id(fields.module), resource: resource(fields.resource), revision: id(fields.revision) }, edges };
  }
  if (kind === "claim" || kind === "measurement") {
    object(fields, "subject predicate value falsifier terms supersedes family validator");
    const fact = { subject: id(fields.subject), predicate: id(fields.predicate), value: safe(fields.value, 128) };
    if (kind === "measurement") {
      return { fields: { ...fact, validator: id(fields.validator), family: id(fields.family) }, edges };
    }
    requireThat(!fields.validator && !fields.family);
    if (fields.supersedes) {
      const earlier = add(fields.supersedes, "supersedes");
      requireThat(earlier.kind === "claim" && earlier.sid === sid && earlier.scope === scope(s), "UNAVAILABLE");
    }
    return { fields: { ...fact, falsifier: safe(fields.falsifier), terms: list(fields.terms ?? [], id, 3) }, edges };
  }
  if (kind === "challenge") {
    object(fields, "claim reason check");
    const claim = add(fields.claim, "questions");
    requireThat(claim.kind === "claim" && claim.scope === scope(s), "UNAVAILABLE");
    return { fields: { reason: safe(fields.reason), check: safe(fields.check) }, edges };
  }
  if (kind === "test_result" || kind === "effect") {
    object(fields, "result");
    return { fields: { result: oneOf(fields.result, "success failure unknown") }, edges };
  }
  if (kind === "hub_post" || kind === "hub_change") {
    object(fields, "type");
    return { fields: { type: id(fields.type) }, edges };
  }
  object(fields, "");
  return { fields: {}, edges };
}

export function citations(v: Vault, raw: unknown): Edge[] {
  return list(raw ?? [], c => {
    object(c, "ref relation range");
    const t = v.event(c.ref);
    const relation = oneOf(c.relation ?? "based_on", "based_on observed_from responds_to derived_from contradicts");
    if (!c.range) return { relation, target: t.eid };
    requireThat(Array.isArray(c.range) && c.range.length === 2 && t.bytes !== null);
    const lo = integer(c.range[0], 0, t.bytes);
    const hi = integer(c.range[1], lo, t.bytes);
    return { relation: relation + "@" + lo + "-" + hi, target: t.eid };
  }, 32);
}

// Durable vetoes are independent of the continued availability of a challenge.
// Derivations are an append-only DAG because new edges point to earlier events.
export function reconcileBeliefs(v: Vault, event: Data, edges: Edge[]) {
  const veto = new Map<string, string>();
  for (const edge of edges) {
    if (edge.relation === "questions") veto.set(edge.target, "questioned");
    if (edge.relation === "supersedes") veto.set(edge.target, "superseded");
    if (v.db.one(`SELECT 1 FROM ${v.slot}.veto WHERE eid=?`, edge.target) &&
      /^(based_on|derived_from|observed_from)/.test(edge.relation)) veto.set(event.eid, "stale");
  }
  if (event.kind === "measurement" || event.kind === "claim") {
    const fact = JSON.parse(event.fields);
    const peers = v.db.all(`SELECT eid,kind,fields,origin FROM ${v.slot}.events
      WHERE scope=? AND kind IN ('measurement','claim') AND expires>?`, event.scope, v.a.now());
    const byValue = new Map<string, Set<string>>();
    const proven = new Set<string>();
    for (const row of peers) {
      const other = JSON.parse(row.fields);
      if (row.kind !== "measurement" || !row.origin || other.subject !== fact.subject || other.predicate !== fact.predicate) continue;
      // Only a direct measurement with no reported premise can establish
      // an independent disproof without further graph analysis.
      if (v.db.one(`SELECT 1 FROM ${v.slot}.edges WHERE source=?`, row.eid)) continue;
      if (other.validator === "direct-v1") proven.add(other.value);
      if (other.validator === "independent-v1") {
        if (!byValue.has(other.value)) byValue.set(other.value, new Set());
        const families = byValue.get(other.value)!;
        families.add(row.origin);
        if (families.size > 1) proven.add(other.value);
      }
    }
    for (const row of peers) {
      if (row.kind !== "claim") continue;
      const other = JSON.parse(row.fields);
      if (other.subject === fact.subject && other.predicate === fact.predicate &&
        [...proven].some(value => value !== other.value)) veto.set(row.eid, "refuted");
    }
  }
  for (const [eid, reason] of veto) {
    v.db.run(`INSERT INTO ${v.slot}.veto VALUES(?,?) ON CONFLICT(eid) DO UPDATE SET status='refuted' WHERE excluded.status='refuted'`, eid, reason);
    for (const r of v.db.all(`SELECT source,relation FROM ${v.slot}.edges WHERE target=?`, eid)) {
      if (!veto.has(r.source) && /^(based_on|derived_from|observed_from)/.test(r.relation)) veto.set(r.source, "stale");
    }
  }
}
