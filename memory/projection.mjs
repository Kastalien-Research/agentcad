import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { check, id, integer, QueryFault, schema, z } from "./primitives.mjs";
import { keyed } from "./vault.mjs";

export const columns = {
  sessions: ["session_ref", "actor_ref", "host", "run_ref", "started", "closed", "coverage"],
  turns: ["session_ref", "turn_ref", "first_ordinal", "last_ordinal", "status"],
  events: [
    "ref",
    "session_ref",
    "turn_ref",
    "step_ref",
    "action_ref",
    "call_ref",
    "ordinal",
    "observed_at",
    "kind",
    "provenance",
    "fidelity",
    "scope_ref",
    "run_ref",
    "text",
    "excerpt",
  ],
  links: ["source", "relation", "target"],
  claims: ["ref", "subject", "predicate", "object", "status", "scope_ref", "expires"],
  coverage: ["session_ref", "kind", "interval_ref", "state", "reason"],
  actions: ["action_ref", "proposal_ref", "declaration_ref", "grounding_status", "result", "outcome_ref"],
  action_sources: [
    "row_ref",
    "action_ref",
    "declaration_ref",
    "module_ref",
    "resource_ref",
    "revision_ref",
    "locator",
    "property",
    "relation",
    "result",
  ],
  module_links: ["row_ref", "module_ref", "resource_ref", "revision_ref", "relation", "basis_ref", "mapping_ref"],
};
const named = z.string().min(1).max(240);
export const querySchemas = {
  describe: schema({ relation: z.enum(Object.keys(columns)).optional() }),
  query: schema({
    sql: z.string().min(1).max(4096),
    bindings: z
      .array(z.union([z.string().max(256), z.number().int().safe(), z.null()]))
      .max(32)
      .default([]),
    session: id.optional(),
    scope: id.optional(),
  }),
  sources: schema({
    resource: named.optional(),
    module: named.optional(),
    relation: id.optional(),
    revision: id.optional(),
    limit: integer.min(1).max(50).default(8),
    cursor: id.optional(),
  }).refine((p) => !!p.resource || !!p.module),
};
export function evaluate(sql, bindings, view) {
  const rows = Object.fromEntries(
    Object.entries(columns).map(([table, names]) => [
      table,
      view[table].map((item) => names.map((name) => item[name] ?? null)),
    ]),
  );
  const payload = JSON.stringify({ sql, bindings, columns, rows });
  check(Buffer.byteLength(sql) <= 4096 && Buffer.byteLength(payload) <= 4 * 1024 * 1024, "LIMIT");
  const result = spawnSync("python3", ["-I", "-B", "-S", join(import.meta.dirname, "reader.py")], {
    cwd: "/",
    env: { PATH: process.env.PATH },
    timeout: 500,
    killSignal: "SIGKILL",
    input: payload,
    maxBuffer: 20000,
    encoding: "utf8",
  });
  // Check termination before reading any output. A killed or failed process
  // may already have flushed apparent rows. Never retry a statement here.
  if (result.error?.code === "ETIMEDOUT") throw new QueryFault("BUSY", "QUERY_TIMEOUT");
  if (result.signal === "SIGPROF" || result.signal === "SIGXCPU")
    throw new QueryFault("BUSY", "QUERY_CPU_TIMEOUT");
  const failed = new QueryFault("UNAVAILABLE", "QUERY_WORKER_FAILED");
  if (result.error || result.signal) throw failed;
  if (result.status === 64) throw new QueryFault("QUERY_REJECTED", "QUERY_REJECTED");
  if (result.status === 65) throw new QueryFault("LIMIT", "QUERY_INSTRUCTION_LIMIT");
  if (result.status === 66) throw new QueryFault("LIMIT", "QUERY_OUTPUT_LIMIT");
  if (result.status !== 0) throw failed;
  let response;
  try {
    response = JSON.parse(result.stdout);
  } catch {
    throw failed;
  }
  const items = response?.items;
  if (
    response?.stopReason !== "complete" ||
    !Array.isArray(items) ||
    items.length > 50 ||
    Buffer.byteLength(JSON.stringify(items)) > 16384 ||
    !items.every((row) => row && typeof row === "object" && !Array.isArray(row))
  )
    throw failed;
  return { items, stopReason: "complete", truncated: false, warnings: [] };
}

function links(v, action, record, fields, relation) {
  const entries = new Map();
  const targets = fields.targets ?? [];
  for (const src of fields.grounding?.sources ?? []) {
    // Without a target in a multi-target proposal keep an action-level
    // citation, never a product of all paths with all sources.
    const target = src.target
      ? targets.find((t) => t.path === src.target)
      : targets.length === 1
        ? targets[0]
        : undefined;
    for (const module of target?.modules.length ? target.modules : [null]) {
      const value = {
        declaration_ref: record.ref,
        action_ref: action.action_ref,
        module_ref: module,
        resource_ref: src.resource,
        revision_ref: src.revision ?? null,
        locator: src.locator ?? null,
        property: src.property,
        relation,
        result: action.result,
        mapping_ref: target?.mapping ?? null,
        resolution: src.revision ? "declared edition" : "unresolved",
      };
      const row_ref = keyed(v.ctx, "association/1", value);
      entries.set(row_ref, { row_ref, ...value });
    }
  }
  return [...entries.values()];
}

export function project(v, claims = [], filter = {}) {
  const tables = Object.fromEntries(Object.keys(columns).map((table) => [table, []]));
  const events = v.rows(
    "SELECT * FROM @.events WHERE (? IS NULL OR sid=?) AND (? IS NULL OR scope=?) ORDER BY seq LIMIT 2001",
    filter.session ?? null,
    filter.session ?? null,
    filter.scope ?? null,
    filter.scope ?? null,
  );
  check(events.length <= 2000, "LIMIT");
  const declarations = v.currentDeclarations();
  const retained = new Set(events.map((row) => row.ref));
  const actions = new Map();
  const turns = new Map();
  const counts = new Map();
  const sessions = new Map();
  for (const row of events) {
    const fields = JSON.parse(row.fields);
    const n = (counts.get(row.sid) ?? 0) + 1;
    counts.set(row.sid, n);
    if (!sessions.has(row.sid)) {
      const stream = v.get("SELECT * FROM @.streams WHERE sid=?", row.sid);
      sessions.set(row.sid, {
        session_ref: row.sid,
        actor_ref: stream.actor,
        host: stream.host,
        run_ref: fields.run,
        started: stream.opened,
        closed: stream.closed,
        coverage: stream.closed ? "closed" : "open",
      });
      if (v.get("SELECT 1 FROM @.gaps WHERE sid=?", row.sid)) sessions.get(row.sid).coverage = "partial";
    }
    const turn = row.turn ?? row.ref;
    if (!turns.has(turn))
      turns.set(turn, { session_ref: row.sid, turn_ref: turn, first_ordinal: n, status: "observed" });
    turns.get(turn).last_ordinal = n;
    let text = null;
    let excerpt = "missing";
    if (row.media === "text/plain") {
      // Never give SQL raw objects or unbounded event text.
      const bytes = v.payload(row);
      let length = Math.min(512, bytes.length);
      while (length > 0 && (bytes[length] & 0xc0) === 0x80) length--;
      text = bytes.subarray(0, length).toString();
      excerpt = length < row.bytes ? "truncated" : row.fidelity;
    }
    tables.events.push({
      ref: row.ref,
      session_ref: row.sid,
      turn_ref: turn,
      step_ref: row.step,
      action_ref: row.action,
      call_ref: row.call,
      ordinal: n,
      observed_at: row.observed,
      kind: row.kind,
      provenance: row.proof,
      fidelity: row.fidelity,
      scope_ref: row.scope,
      run_ref: fields.run,
      text,
      excerpt,
    });
    if (row.kind === "gap" || ["quota", "oversize", "withheld"].includes(row.fidelity)) {
      sessions.get(row.sid).coverage = "partial";
      tables.coverage.push({
        session_ref: row.sid,
        kind: row.kind,
        interval_ref: row.ref,
        state: "partial",
        reason: row.fidelity,
      });
    }
    if (row.kind === "curate") {
      tables.module_links.push(
        ...links(v, {}, row, fields, "curated").map((item) => ({ ...item, basis_ref: row.ref })),
      );
    }
    if (row.kind === "opened") {
      const input = { ...fields, grounding: { sources: [fields.opened] } };
      const observed = { action_ref: row.action, result: "observed" };
      tables.module_links.push(
        ...links(v, observed, row, input, "opened").map((item) => ({ ...item, basis_ref: row.ref })),
      );
    }
    if (!row.action) continue;
    if (!actions.has(row.action))
      actions.set(row.action, { action_ref: row.action, grounding_status: "unreported", result: "unknown" });
    const action = actions.get(row.action);
    if (row.kind === "proposal") {
      action.snapshot = fields.tree;
      action.proposal_ref = row.ref;
      action.turn = turn;
      action.session = row.sid;
    }
    if (fields.grounding && declarations.get(row.action) === row.ref) {
      action.fields = fields;
      action.declaration_ref = row.ref;
      action.grounding_status = fields.grounding.status;
    }
    if (["denied", "result", "returned", "tool_error", "test_result", "verified"].includes(row.kind)) {
      if (row.proof === "executor" && ["test_result", "verified"].includes(row.kind)) action.executed = true;
      const result = fields.outcome ?? (row.kind === "tool_error" ? "error" : row.kind);
      if (action.result === "unknown" || action.result === "returned") action.result = result;
      else if (result !== "returned" && result !== action.result) action.result = "conflicting";
      action.outcome_ref = row.ref;
    }
  }
  for (const action of actions.values()) {
    if (action.proposal_ref && action.result === "unknown") {
      turns.get(action.turn).status = "incomplete";
      sessions.get(action.session).coverage = "partial";
    }
    if (action.fields) {
      const rows = links(v, action, { ref: action.declaration_ref }, action.fields, "cited");
      tables.action_sources.push(...rows);
      tables.module_links.push(
        ...rows.filter((item) => item.module_ref).map((item) => ({ ...item, basis_ref: item.declaration_ref })),
      );
    }
    tables.actions.push(action);
  }
  tables.actions.sort((a, b) => a.action_ref.localeCompare(b.action_ref));
  tables.sessions = [...sessions.values()];
  tables.turns = [...turns.values()];
  tables.links = v
    .rows("SELECT * FROM @.edges ORDER BY source,relation,target")
    .filter((edge) => retained.has(edge.source) && retained.has(edge.target));
  tables.claims = claims
    .filter((item) => retained.has(item.ref))
    .map((item) => ({
      ref: item.ref,
      ...item.claim,
      object: String(item.claim.value),
      status: item.status,
      scope_ref: item.scope,
      expires: item.expires,
    }));
  return tables;
}

export function sources(tables, p) {
  return tables.module_links
    .filter(
      (row) =>
        (!p.resource || row.resource_ref === p.resource) &&
        (!p.module || row.module_ref === p.module) &&
        (!p.revision || row.revision_ref === p.revision) &&
        (!p.relation || row.relation === p.relation),
    )
    .concat(
      !p.module && (!p.relation || p.relation === "cited")
        ? tables.action_sources.filter(
            (row) =>
              !row.module_ref &&
              row.resource_ref === p.resource &&
              (!p.revision || row.revision_ref === p.revision),
          )
        : [],
    )
    .sort((a, b) => a.row_ref.localeCompare(b.row_ref));
}
