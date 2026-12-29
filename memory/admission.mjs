import { createRequire } from "node:module";
import {
  check,
  parse,
  canonical,
  z,
  id,
  ids,
  integer,
  schema,
  note,
  uuid,
  hash,
  unbase64,
  bodyBytes,
} from "./primitives.mjs";
import { requireAccess } from "./authority.mjs";
import { MAX, streamKey, keyed } from "./vault.mjs";

const require = createRequire(import.meta.url);
const target = z
  .string()
  .min(1)
  .max(240)
  .regex(/^[\w./-]+$/)
  .refine((s) => !s.startsWith("/") && !s.split("/").some((piece) => !piece || piece.startsWith(".")));
const resource = z
  .string()
  .min(1)
  .max(180)
  .regex(/^[\w][\w./:-]+$/)
  .refine((s) => !s.includes("..") && !s.includes("://"));
const pointer = schema({
  resource,
  revision: id.optional(),
  property: note,
  locator: resource.optional(),
  target: target.optional(),
});
export const grounding = schema({
  status: z.enum(["none", "unknown", "cited"]),
  sources: z.array(pointer).max(32).default([]),
}).refine((g) => (g.status === "cited") === g.sources.length > 0);
const scalar = z.union([id, z.boolean(), integer]);
export const proposition = schema({ subject: id, predicate: id, value: scalar, unit: id.optional() });
export const refType = z
  .string()
  .max(400)
  .regex(/^ucmem:\/\/local\/[\w/-]+$/);
export const terms = z
  .array(
    z
      .string()
      .min(1)
      .max(96)
      .regex(/^[\p{L}\p{N} _.-]+$/u),
  )
  .min(1)
  .max(12);
const link = schema({
  relation: z.enum(["responds_to", "observed_from", "based_on", "derived_from", "contradicts", "supersedes"]),
  target: refType,
});
const nativeKinds = [
  "session_open",
  "session_close",
  "context_reset",
  "proposal",
  "returned",
  "tool_error",
  "turn_end",
];
const kinds = [
  ...nativeKinds,
  "denied",
  "permitted",
  "dispatch",
  "timeout",
  "result",
  "measurement",
  "verified",
  "post",
  "gap",
  "test_result",
  "approved_message",
  "opened",
  "correction",
  "hub_event",
  "snapshot",
];
const captureInput = schema({
  kind: z.enum(kinds),
  native: id,
  session: id,
  host: id,
  child: id.optional(),
  position: integer.positive().optional(),
  turn: id.optional(),
  step: id.optional(),
  action: id.optional(),
  call: id.optional(),
  tool: id.optional(),
  observed: integer.optional(),
  text: z.string().optional(),
  base64: z.string().optional(),
  outcome: z.enum(["pass", "fail", "denied", "unknown", "error", "returned"]).optional(),
  targets: z.array(target).max(32).optional(),
  grounding: grounding.optional(),
  fact: proposition.optional(),
  opened: pointer.optional(),
  edges: z.array(link).max(32).default([]),
  gap: integer.positive().max(10000).optional(),
  private: z.boolean().optional(),
  ttl: integer.positive().optional(),
});
export const reportInputs = {
  report: schema({
    statement: note,
    claim: proposition,
    falsifier: note,
    evidence: z.array(refType).max(32),
    terms: terms.optional(),
    supersedes: refType.optional(),
    validForMs: integer.positive().optional(),
  }),
  challenge: schema({
    prior: refType,
    reason: note,
    evidence: z.array(refType).max(32),
    validForMs: integer.positive().optional(),
  }),
  ground: schema({ action: id, grounding, supersedes: refType.optional() }),
  curate: schema({ target, source: pointer }),
};
export function scope(ctx) {
  return keyed(
    ctx,
    "scope/1",
    ctx.group,
    ctx.task ?? null,
    ctx.run ?? null,
    ctx.tree ?? null,
    ctx.environment ?? null,
    ctx.toolVersion ?? null,
  );
}
function sources(ctx, paths) {
  const { mapTargets } = require("../plugins/unicomplex-impact/dist/wiki-engine.cjs");
  const resolved = mapTargets(ctx.project, paths);
  const map =
    resolved.mapping && keyed(ctx, "mapping/1", ctx.projectId, ctx.treeId, ctx.tree ?? null, resolved.mapping);
  return resolved.paths.map((entry) => ({
    path: entry.path,
    modules: entry.modules.map((m) => m + "@" + map),
    mapping: map,
  }));
}
function validateDeclaration(declaration, paths) {
  for (const source of declaration?.sources ?? []) check(!source.target || paths.includes(source.target));
}

function payload(ctx, p) {
  check(!(p.base64 !== undefined && p.text !== undefined));
  if (p.text === undefined && p.base64 === undefined) return { bytes: null, media: null, fidelity: "metadata" };
  const binary = p.base64 !== undefined;
  const media = binary ? "application/octet-stream" : "text/plain";
  if (
    !ctx.policy.features.includes("bodies") ||
    !ctx.policy.bodyKinds.includes(p.kind) ||
    !ctx.policy.allowedMedia.includes(media) ||
    (binary && !ctx.policy.features.includes("binary"))
  ) {
    return { bytes: null, media: null, fidelity: "withheld" };
  }
  const bytes = binary ? unbase64(p.base64) : bodyBytes(p.text);
  if (bytes.length > MAX) return { bytes: null, media: null, fidelity: "oversize" };
  return { bytes, media, fidelity: ctx.producer === "native-hook" ? "approved_excerpt" : "exact" };
}

export function capture(ctx, input) {
  requireAccess(ctx, "capture", "capture");
  const p = parse(captureInput, input);
  check(p.session === ctx.session && p.child === ctx.child && p.host === ctx.host, "UNAUTHENTICATED");
  check(ctx.classes.includes(p.kind), "UNSUPPORTED");
  if (ctx.producer === "native-hook") {
    check(
      nativeKinds.includes(p.kind) &&
        !p.base64 &&
        !p.fact &&
        !p.edges.length &&
        !p.outcome &&
        !p.grounding &&
        !p.targets &&
        !p.position &&
        !p.ttl &&
        !p.gap &&
        !p.private &&
        !p.observed,
    );
    if (p.text !== undefined) {
      check(p.kind === "returned" && p.text.split("\n").every((line) => ctx.approvedLines.includes(hash(line))));
    }
  }
  if (["measurement", "verified", "test_result"].includes(p.kind)) {
    requireAccess(ctx, "measure");
    check(ctx.originFamily, "INCOMPLETE");
  } else check(!p.fact);
  // Journal input is admitted only by the fenced importer.
  check(p.kind !== "hub_event", "UNSUPPORTED");
  if (p.kind === "gap") check(p.gap);
  else check(!p.gap);
  check((p.kind === "opened") === !!p.opened);
  if (p.kind === "proposal") check(p.action);
  else if (p.kind === "opened") check(!p.grounding && !p.targets);
  else check(!p.grounding && !p.targets);
  if (p.grounding) validateDeclaration(p.grounding, p.targets ?? []);
  const proof = ["measurement", "verified", "test_result"].includes(p.kind)
    ? "executor"
    : p.kind === "hub_event"
      ? "journal"
      : "host";
  const body = payload(ctx, p);
  const fields = {
    tool: p.tool,
    outcome: p.outcome,
    fact: p.fact,
    grounding: p.grounding,
    opened: p.opened,
    targets: p.targets ? sources(ctx, p.targets) : p.opened?.target ? sources(ctx, [p.opened.target]) : undefined,
  };
  return { ...body, fields, proof, p, native: p.native, kind: p.kind, edges: p.edges };
}

export function report(v, ctx, op, params, requestId) {
  requireAccess(ctx, op === "curate" ? "curate" : "agent", "capture");
  const p = parse(reportInputs[op], params);
  const fields = {};
  const edges = [];
  let text;
  if (op === "report" || op === "challenge") {
    requireAccess(ctx, "agent", "graph");
    text = p.statement ?? p.reason;
    for (const target of new Set(p.evidence)) edges.push({ relation: "based_on", target });
    if (op === "challenge") {
      check(v.event(p.prior).kind === "report" && v.event(p.prior).scope === scope(ctx), "UNAVAILABLE");
      edges.push({ relation: "contradicts", target: p.prior });
    } else {
      if (p.supersedes) {
        const original = v.event(p.supersedes);
        const old = JSON.parse(original.fields);
        check(
          original.kind === "report" &&
            original.scope === scope(ctx) &&
            old.actor === ctx.actor &&
            old.claim.subject === p.claim.subject &&
            old.claim.predicate === p.claim.predicate,
          "UNAVAILABLE",
        );
        edges.push({ relation: "supersedes", target: p.supersedes });
      }
      Object.assign(fields, { claim: p.claim, falsifier: p.falsifier, terms: p.terms?.slice(0, 3) });
    }
  } else if (op === "ground") {
    const prior = v.get("SELECT * FROM @.events WHERE action=? AND kind='proposal'", p.action);
    check(prior && JSON.parse(prior.fields).actor === ctx.actor && prior.scope === scope(ctx), "UNAVAILABLE");
    // The fingerprint binds the submitted predecessor, independent of later corrections.
    edges.push({ relation: "based_on", target: prior.ref });
    if (p.supersedes) edges.push({ relation: "supersedes", target: p.supersedes });
    fields.targets = JSON.parse(prior.fields).targets ?? [];
    fields.grounding = p.grounding;
  } else {
    fields.targets = sources(ctx, [p.target]);
    check(!p.source.target || p.target === p.source.target);
    fields.grounding = { status: "cited", sources: [p.source] };
  }
  const body = payload(ctx, { kind: op, text });
  if (text) check(body.bytes, "UNSUPPORTED");
  return {
    ...body,
    p: { ttl: p.validForMs },
    kind: op,
    proof: "agent",
    native: requestId,
    fields,
    edges,
    action: p.action,
  };
}

export function nativeSource(v, ctx, native) {
  return keyed(ctx, v.id, "event/1", streamKey(ctx), native);
}
function validateEdges(v, event, ctx) {
  for (const edge of event.edges) {
    const source = v.event(edge.target);
    if (["contradicts", "supersedes"].includes(edge.relation)) {
      check(event.proof === "agent" && source.scope === scope(ctx), "UNAVAILABLE");
    }
  }
}
function contradiction(v, ref, event) {
  const row = v.event(ref);
  if (event.kind === "challenge" || event.kind === "report" || event.kind === "ground") {
    for (const edge of event.edges) {
      if (edge.relation === "contradicts") v.veto(edge.target, "questioned");
      if (edge.relation === "supersedes") v.veto(edge.target, "superseded");
    }
  }
  const { fact, claim } = event.fields;
  if (!fact && !claim) return;
  const subject = fact ?? claim;
  const other = fact ? "claim" : "fact";
  const candidates = v.rows(
    "SELECT ref,fields FROM @.events WHERE scope=? AND json_extract(fields,'$." +
      other +
      ".subject')=? AND json_extract(fields,'$." +
      other +
      ".predicate')=?",
    row.scope,
    subject.subject,
    subject.predicate,
  );
  for (const candidate of candidates) {
    const value = JSON.parse(candidate.fields)[other];
    if (value.value !== subject.value || value.unit !== subject.unit)
      v.veto(fact ? candidate.ref : ref, "refuted");
  }
}

export function append(v, ctx, event, requestId, sourceOverride) {
  const { p, proof, kind, native, edges } = event;
  const stable = streamKey(ctx);
  const stream = v.stream(stable, ctx.producer === "native-hook" ? "callbacks/1" : "cooperative/1");
  const source = sourceOverride ?? nativeSource(v, ctx, native);
  const nonce = keyed(ctx, v.id, requestId);
  check(!v.denied(source) && !v.denied(keyed(ctx, "nonce", stream.sid, nonce)), "UNAVAILABLE");
  const signature = {
    source,
    kind,
    proof,
    media: event.media,
    fields: event.fields,
    edges,
    body: event.bytes ? hash(event.bytes) : null,
    fidelity: event.fidelity,
    position: p.position,
    observed: p.observed,
    gaps: p.gap,
    turn: p.turn,
    step: p.step,
    call: p.call,
    action: event.action ?? p.action,
    private: p.private,
    ttl: p.ttl,
    scope: scope(ctx),
  };
  const fingerprint = keyed(ctx, "producer/1", signature);
  const priorRows = v.rows(
    "SELECT ref,fingerprint,action,sid,pos,digest,fidelity FROM @.events WHERE source=? OR (sid=? AND nonce=?)",
    source,
    stream.sid,
    nonce,
  );
  check(priorRows.length < 2, "KEY_REUSED");
  const prior = priorRows[0];
  if (prior) {
    check(prior.fingerprint === fingerprint, "KEY_REUSED");
    return {
      ref: prior.ref,
      action: prior.action,
      session: prior.sid,
      ordinal: prior.pos,
      fidelity: prior.fidelity,
      ...(kind === "ground" ? {} : { replayed: true }),
    };
  }
  check(!stream.closed, "FENCED");
  check(!p.position || p.position === stream.next, "RESYNC");
  if (kind === "ground") {
    // Only a new mutation needs the head fence. Authorized retries return the saved receipt above.
    const predecessor = edges.find((edge) => edge.relation === "supersedes")?.target;
    check(v.currentDeclarations(event.action).get(event.action) === predecessor, "FENCED");
    validateDeclaration(
      event.fields.grounding,
      event.fields.targets.map((t) => t.path),
    );
  }
  validateEdges(v, event, ctx);
  const pos = stream.next;
  const last = pos + (p.gap ?? 1) - 1;
  const action = event.action ?? (p.action ? "act-" + keyed(ctx, v.id, stable, p.action) : null);
  if (kind === "proposal")
    check(!v.get("SELECT 1 FROM @.events WHERE kind='proposal' AND action=?", action), "KEY_REUSED");
  const eid = uuid();
  const ref = v.prefix + eid + "/r1";
  const expires = ctx.time + Math.min(ctx.policy.retentionMs, p.ttl ?? ctx.policy.retentionMs);
  check(Number.isSafeInteger(expires), "UNSUPPORTED");
  const fields = {
    ...event.fields,
    actor: ctx.actor,
    task: ctx.task,
    run: ctx.run,
    tree: ctx.tree,
    environment: ctx.environment,
    toolVersion: ctx.toolVersion,
    context: stream.context,
  };
  let { bytes, media, fidelity } = event;
  if (bytes && bytes.length + v.get("SELECT COALESCE(SUM(bytes),0) used FROM @.events").used > ctx.policy.quota) {
    check(proof !== "agent", "LIMIT");
    bytes = null;
    media = null;
    fidelity = "quota";
  }
  if (fidelity !== "exact") delete fields.fact;
  const origin = proof === "executor" && fields.fact ? keyed(ctx, v.id, ctx.originFamily) : null;
  const result = v.run(
    "INSERT INTO @.events(eid,ref,sid,pos,last,source,nonce,fingerprint,kind,origin,turn,step,action,call,observed,admitted,expires,scope,proof,fidelity,media,bytes,digest,fields)" +
      " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    eid,
    ref,
    stream.sid,
    pos,
    last,
    source,
    nonce,
    fingerprint,
    kind,
    origin,
    p.turn ? keyed(ctx, v.id, stable, p.turn) : null,
    p.step ?? null,
    action,
    p.call ? keyed(ctx, v.id, stable, p.call) : null,
    p.observed ?? ctx.time,
    ctx.time,
    expires,
    scope(ctx),
    proof,
    fidelity,
    media,
    bytes?.length ?? null,
    bytes ? hash(bytes) : null,
    canonical(fields),
  );
  if (bytes) v.saveBody(eid, bytes, media, result.lastInsertRowid);
  for (const edge of edges) v.run("INSERT INTO @.edges VALUES(?,?,?)", ref, edge.relation, edge.target);
  v.run(
    "UPDATE @.streams SET next=?,context=context+?,closed=? WHERE sid=?",
    last + 1,
    Number(kind === "context_reset"),
    kind === "session_close" ? ctx.time : null,
    stream.sid,
  );
  contradiction(v, ref, { ...event, fields: { ...fields, fact: fidelity === "exact" ? fields.fact : undefined } });
  v.changed();
  return { ref, action, session: stream.sid, ordinal: pos, fidelity };
}

// Central local deployment: standing project offers and their receipts commit
// with private intake. Team rows have new references, origins, ordinals and
// session identifiers. A missing antecedent never becomes a dangling edge.
export function publish(personal, team, ctx, ref, event) {
  requireAccess(ctx, event.native ? "capture" : "share", "sharing");
  const row = personal.event(ref);
  const old = personal.get("SELECT * FROM @.offered WHERE source=?", row.source);
  if (old) {
    team.event(old.alias);
    return { ref: old.alias, replayed: true };
  }
  const aliasSource = keyed(ctx, team.id, "publication/1", row.source);
  check(!team.denied(aliasSource), "UNAVAILABLE");
  const translated = event.edges.map((edge) => {
    const target = personal.event(edge.target);
    const alias = personal.get("SELECT alias FROM @.offered WHERE source=?", target.source);
    check(alias && team.event(alias.alias), "INCOMPLETE");
    return { ...edge, target: alias.alias };
  });
  const copy = {
    ...event,
    edges: translated,
    p: { ...event.p, position: undefined, ttl: row.expires - ctx.time },
    bytes: row.digest ? personal.payload(row) : null,
    media: row.media,
    fidelity: row.fidelity,
  };
  const sent = append(team, ctx, copy, aliasSource, aliasSource);
  personal.run("INSERT INTO @.offered VALUES(?,?,?)", row.source, team.id, sent.ref);
  personal.changed();
  return sent;
}
