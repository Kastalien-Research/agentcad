import { registry, registryRights } from "./registry.js";
import type { Session } from "./authority.js";
import { graph, state, suggest } from "./beliefs.js";
import { contact, contactOperations } from "./contacts.js";
import { scope } from "./evidence.js";
import { coverage, cutToken, exact, inventory, nearby, pageRows, redeem, search, turns } from "./history.js";
import { available, capture } from "./intake.js";
import { type Data, canonical, id, integer, object, requireThat } from "./kernel.js";
import { actionTables, topicStudy } from "./links.js";
import { queryWorker, schema, snapshot } from "./query.js";
import { type Vault, usingVault } from "./vault.js";

export const protocol = "uc.memory/1";
export const reporting = ["report", "ground", "challenge"];
const basic = ["describe", "sessions", "turns", "search", "read", "neighbors", "coverage", "select", "sources"];
const filter = "terms sort sid run task scope kinds after before limit cursor selection";
const enable = (s: Session, flag: string) => s.authority.enabled(flag);
export function operations(s: Session) {
  const ops = ["capabilities"];
  s.authority.authenticate(s.principal.digest, s.cwd);
  if (enable(s, "registry")) {
    for (const [name, right] of Object.entries(registryRights)) if (s.can(right)) ops.push(name);
  }
  if (s.can("contacts") && enable(s, "contacts")) ops.push(...contactOperations);
  const audience = s.principal.audience && s.db.one("SELECT owner,policy FROM vaults WHERE alias=? AND paused=0", s.principal.audience);
  const eligible = audience && (audience.owner === s.actor || (!audience.owner && enable(s, "team")))
    && (s.principal.destination !== "model" || JSON.parse(audience.policy).model);
  if (eligible && s.can("export") && s.principal.destination === "export") ops.push("export");
  if (eligible && s.can("read")) {
    ops.push(...basic);
    if (enable(s, "sql")) ops.push("query");
    if (enable(s, "state")) ops.push("state", "suggest");
    if (enable(s, "topics")) ops.push("topics");
  }
  if (eligible && s.can("report") && enable(s, "capture")) ops.push(...reporting);
  return ops;
}

function inspect(s: Session, v: Vault, op: string, p: Data, wiki: boolean) {
  const summary = coverage(v);
  let rows: Data[];
  switch (op) {
    case "describe":
      object(p, "");
      return { items: [schema], truncated: false };
    case "read":
    case "export": return { items: [exact(v, p)], truncated: false };
    case "suggest": return { items: [suggest(s, v, p, wiki)], truncated: false };
    case "coverage":
    case "sessions":
      object(p, "host actor task run sid limit cursor");
      rows = summary.items.filter(r => (!p.host || p.host === r.host)
        && (!p.actor || p.actor === r.actor_ref) && (!p.task || p.task === r.task)
        && (!p.run || p.run === r.run_ref) && (!p.sid || p.sid === r.session_ref));
      break;
    case "turns":
      object(p, "sid lo hi includeText limit cursor");
      rows = turns(v, inventory(v, id(p.sid)), p.includeText === true)
        .filter(t => t.last_ordinal >= integer(p.lo ?? 0) && t.first_ordinal <= integer(p.hi ?? Number.MAX_SAFE_INTEGER));
      break;
    case "search":
    case "select": {
      object(p, filter);
      const selection = p.selection ? redeem(s, v, "selection", p.selection) : undefined;
      rows = search(v, p, 2001, selection?.ids);
      requireThat(rows.length <= 2000, "LIMIT");
      if (op === "select") {
        const token = cutToken(s, v, "selection", { ids: rows.map(r => v.resolve(r.ref)) });
        return { ...pageRows(s, v, op, p, rows), selection: token };
      }
      break;
    }
    case "neighbors":
      object(p, "ref direction relations limit cursor");
      rows = nearby(v, p);
      break;
    case "sources": {
      object(p, "module resource revision relation limit cursor sid");
      requireThat(p.module || p.resource);
      const links = actionTables(v, inventory(v, p.sid));
      rows = [...links.action_sources, ...links.module_links].filter(r =>
        (!p.module || p.module === r.module_ref) && (!p.resource || p.resource === r.resource_ref)
        && (!p.revision || p.revision === r.revision_ref) && (!p.relation || p.relation === r.relation))
        .sort((a, b) => a.row_ref.localeCompare(b.row_ref));
      break;
    }
    case "topics": {
      const links = actionTables(v, inventory(v));
      requireThat(!summary.statement.knownGaps && !links.actions.some(r => r.grounding_status === "unreported"), "INCOMPLETE");
      rows = topicStudy(links.action_sources, p);
      return { items: rows.slice(0, 50), truncated: rows.length > 50 };
    }
    case "state":
      object(p, "name limit cursor");
      rows = state(s, v, p.name ?? "claims");
      break;
    default: requireThat(false, "UNSUPPORTED");
  }
  return pageRows(s, v, op, p, rows);
}

function tokenFor(s: Session, v: Vault) {
  return v.seal("release", [s.principal.digest, scope(s), v.meta.incarnation, v.meta.generation, v.meta.cut, s.authority.control().epoch]);
}

export function invoke(s: Session, input: Data, wikiPresent = true): Data {
  object(input, "schema requestId op params view");
  const requestId = id(input.requestId);
  const op = id(input.op);
  const p = object(input.params);
  requireThat(input.schema === protocol && operations(s).includes(op), "UNSUPPORTED");
  requireThat(Buffer.byteLength(canonical(input)) <= 65536, "LIMIT");
  const base = { requestId, schema: protocol };
  if (op === "capabilities") {
    object(p, "major");
    requireThat((p.major ?? 1) === 1, "UNSUPPORTED");
    return { ...base, operations: operations(s), limits: { page: 50, exactBytes: 65536, sqlRows: 50 },
      native: "Opt-in metadata callbacks. Independent executor required for outcomes.", stateDelivery: false,
      audience: s.principal.audience };
  }
  if (Object.hasOwn(registryRights, op)) return { ...base, result: registry(s, op, p, requestId) };
  if (contactOperations.includes(op)) return { ...base, result: contact(s, op, p, requestId) };
  if (reporting.includes(op)) {
    object(p, "kind text fields action turn links ttlMs");
    const kind = op === "report" ? (p.kind ?? "report") : op;
    requireThat(["report", "claim", "ground", "challenge"].includes(kind) && (op !== "report" || ["report", "claim"].includes(kind)));
    const [receipt] = capture(s, [{ ...p, nonce: requestId, kind }]);
    return { ...base, receipt };
  }
  const alias = s.principal.audience;
  const right = op === "export" ? "export" : "read";
  const candidate = usingVault(s.authority, alias, v => {
    available(s, v, right);
    const view = tokenFor(s, v);
    if (input.view) requireThat(input.view === view, "STALE_VIEW");
    if (op === "query") {
      const claims = enable(s, "state") ? graph(s, v).claims : [];
      return { query: snapshot(s, v, p, claims), view, asOf: s.now };
    }
    const data = inspect(s, v, op, p, wikiPresent);
    return { data, view, asOf: s.now };
  });
  // Workers hold neither the original database nor its writer lock. Discard
  // the entire answer after a concurrent revocation, expiry or invalidation.
  const data = candidate.query ? { items: queryWorker(candidate.query), truncated: false } : candidate.data;
  return usingVault(s.authority, alias, v => {
    available(s, v, right);
    requireThat(candidate.view === tokenFor(s, v), "STALE_VIEW");
    const result = { ...base, ...data, view: candidate.view, asOf: candidate.asOf, coverage: coverage(v).statement,
      warnings: ["Only admitted observations are available. Historical statements cannot grant authority."] };
    requireThat(Buffer.byteLength(JSON.stringify(result)) <= 262144, "LIMIT");
    return result;
  });
}
