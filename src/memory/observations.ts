import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type Context, enabled, permit, type Role } from "./authority.js";
import {
  canonical,
  expect,
  Fault,
  hash,
  id,
  label,
  mac,
  natural,
  parse,
  required,
  row,
  rows,
  run,
  uid,
  type Call,
} from "./kernel.js";
import {
  type Vault,
  type Event,
  type Link,
  advance,
  block,
  bytes,
  cite,
  lookup,
  maxBytes,
  pageSize,
  refSchema,
  remove,
} from "./vault.js";

export const writeOps: Record<string, Role> = {
  capture: "observe",
  report: "report",
  challenge: "report",
  ground: "report",
  curate: "curate",
  release: "release",
  withdraw: "release",
  measurement: "execute",
  result: "execute",
};
const locator = z
  .string()
  .min(1)
  .max(192)
  .regex(/^[A-Za-z0-9_.:/#@-]+$/)
  .refine((s) => !s.startsWith("/") && !s.includes("..") && !s.includes("://") && !s.includes("@/"));
const text = z
  .string()
  .max(maxBytes)
  .refine((s) => !/[\uD800-\uDFFF]/u.test(s));
const pointer = z
  .object({
    resource: locator,
    revision: id.optional(),
    locator: locator.optional(),
    property: label,
    target: locator.optional(),
  })
  .strict();
const grounding = z.union([
  z.object({ status: z.literal("cited"), sources: z.array(pointer).min(1).max(32) }).strict(),
  z.object({ status: z.enum(["none", "unknown"]) }).strict(),
]);
export type Grounding = z.infer<typeof grounding>;
export interface Mapping {
  target: string;
  modules: string[];
  mapping: string | null;
}
const base = {
  nativeKey: id.optional(),
  pos: natural.min(1).optional(),
  observed: natural.optional(),
  turn: id.optional(),
  step: id.optional(),
  call: id.optional(),
  action: id.optional(),
  private: z.boolean().optional(),
  validForMs: natural.min(1).optional(),
};
const body = {
  text: text.optional(),
  base64: z
    .string()
    .max(Math.ceil((maxBytes * 4) / 3) + 4)
    .optional(),
  fidelity: z.enum(["exact", "redacted", "truncated"]).optional(),
};
const proposals = z
  .object({
    ...base,
    ...body,
    kind: z.enum([
      "session_start",
      "close",
      "resume",
      "reset",
      "proposal",
      "permission_denied",
      "timeout",
      "tool_error",
      "host_result",
      "dispatch",
      "gap",
      "document_open",
      "input",
      "response",
      "aborted",
      "hub_event",
      "interruption",
      "turn_stop",
    ]),
    gapEnd: natural.optional(),
    targets: z.array(locator).max(32).optional(),
    grounding: grounding.optional(),
    tool: id.optional(),
    resource: locator.optional(),
    revision: id.optional(),
    adapter: id.optional(),
  })
  .strict();
const fact = z.object({ subject: id, predicate: id, value: label }).strict();
const citations = z
  .array(z.object({ ref: refSchema, range: z.tuple([natural, natural]).optional() }).strict())
  .max(16);
const reports = z
  .object({
    ...base,
    kind: z.enum(["observation", "claim", "entity", "relationship"]),
    text,
    evidence: citations,
    fact: fact.optional(),
    falsifier: label.optional(),
    terms: z.array(id).max(3).optional(),
    supersedes: refSchema.optional(),
  })
  .strict();
const challenges = z.object({ ...base, claim: refSchema, reason: label, evidence: citations }).strict();
const measures = z.object({ ...base, ...body, fact }).strict();
const results = z
  .object({ ...base, ...body, action: id, outcome: z.enum(["success", "failure", "unknown", "denied"]) })
  .strict();
const corrections = z.object({ ...base, proposal: refSchema, grounding, replaces: refSchema.optional() }).strict();
const curated = z.object({ ...base, target: locator, source: pointer }).strict();

export type Fact = z.infer<typeof fact>;
export interface Metadata {
  tool?: string;
  targets?: Mapping[];
  grounding?: Grounding;
  proposal?: string;
  replaces?: string;
  resource?: string;
  revision?: string;
  adapter?: string;
  outcome?: string;
  fact?: Fact;
  falsifier?: string;
  terms?: string[];
  root?: string;
  reason?: string;
  count?: number;
  ranges?: ([number, number] | null)[];
  coverage?: string;
}
interface Prepared {
  kind: string;
  witness: string;
  data?: Buffer;
  format: "metadata" | "text" | "binary";
  fidelity: string;
  meta: Metadata;
  fields: z.infer<typeof baseSchema>;
  links: { eid: string; relation: string }[];
}
const baseSchema = z.object(base);

export function mapping(ctx: Context, target: string): Mapping {
  const { access, project } = ctx;
  const path = ".claude/decision-wiki.json";
  const source = existsSync(join(access.tree, path)) ? access.tree : project.root;
  if (!existsSync(join(source, path))) return { target, modules: [], mapping: null };
  const engine = createRequire(import.meta.url)("../../plugins/unicomplex-impact/dist/wiki-engine.cjs");
  const resolved: { revision: string; modules: string[] } = engine
    .open({ worktree: access.tree }, source)
    .map(target);
  const revision = mac(project.key, [
    project.project,
    access.treeKey,
    source,
    access.snapshot,
    resolved.revision,
  ]).slice(0, 24);
  return { target, modules: resolved.modules.map((m) => m + "@" + revision), mapping: revision };
}
function supports(targets: Mapping[], g?: Grounding) {
  if (g?.status === "cited") {
    for (const p of g.sources) expect(!p.target || targets.some((t) => t.target === p.target));
  }
}

function representation(ctx: Context, kind: string, p: z.infer<typeof bodySchema>, out: Prepared) {
  expect(p.text === undefined || p.base64 === undefined);
  if (p.text === undefined && p.base64 === undefined) return;
  const format = p.text === undefined ? "binary" : "text";
  // Only an explicitly approved body class can supply arbitrary visible
  // content. Native callback adapters never pass raw tool output here.
  if (
    !enabled(ctx, "bodies") ||
    !ctx.project.policy.bodyKinds.includes(kind) ||
    !ctx.access.formats.includes(format)
  ) {
    out.meta.coverage = "body withheld";
    return;
  }
  const data = p.text === undefined ? Buffer.from(p.base64!, "base64") : Buffer.from(p.text, "utf8");
  expect(data.length <= maxBytes, "LIMIT");
  if (p.base64 !== undefined) expect(data.toString("base64") === p.base64);
  if (format === "text") {
    const s = data.toString("utf8");
    // A final refusal for common accidental disclosures, never a classifier
    // for arbitrary input. Typed grants remain the primary admission policy.
    if (
      /authorization\s*:|sk-[a-z0-9]{16}|password\s*[=:]|[?&](token|key|secret)=|-----BEGIN .*PRIVATE KEY|\.claude\/decision-wiki/i.test(
        s,
      )
    ) {
      out.meta.coverage = "body withheld";
      return;
    }
  }
  out.format = format;
  out.fidelity = p.fidelity ?? "exact";
  out.data = data;
}
const bodySchema = z.object(body);

export function actorKey(ctx: Context, v: Vault) {
  return mac(ctx.project.key, [v.audience, ctx.access.actor]);
}
function sourceIdentity(ctx: Context, v: Vault) {
  const a = ctx.access;
  return [v.audience, a.actor, a.host, a.nativeSession, a.child, a.sourceEpoch, a.treeKey];
}
export function stream(ctx: Context, v: Vault) {
  return mac(ctx.project.key, sourceIdentity(ctx, v));
}
export function scope(ctx: Context, v: Vault) {
  const a = ctx.access;
  return mac(ctx.project.key, [
    v.audience,
    a.task,
    a.run,
    a.attempt,
    a.snapshot,
    a.environment,
    a.validator,
    a.toolVersion,
  ]);
}
function native(ctx: Context, v: Vault, key: string) {
  return mac(ctx.project.key, [sourceIdentity(ctx, v), key]);
}
function prepare(ctx: Context, v: Vault, call: Call): Prepared {
  const { access: a } = ctx;
  const out: Prepared = {
    kind: call.op,
    witness: "agent",
    format: "metadata",
    fidelity: "metadata",
    meta: {},
    fields: parse(baseSchema, call.params),
    links: [],
  };
  const associate = (ref: string, relation: string, local = false) => {
    const target = lookup(ctx, v, ref);
    if (local) expect(target.scope === scope(ctx, v), "UNAVAILABLE");
    out.links.push({ eid: target.eid, relation });
    return target;
  };
  const citeAll = (inputs: z.infer<typeof citations>) => {
    out.meta.ranges = inputs.map((c) => {
      const target = associate(c.ref, "based_on");
      if (c.range) expect(c.range[0] < c.range[1] && c.range[1] <= (target.nbytes ?? -1), "INVALID");
      return c.range ?? null;
    });
  };
  switch (call.op) {
    case "capture": {
      const p = parse(proposals, call.params);
      expect(p.kind !== "hub_event" || a.host === "hub", "UNAUTHENTICATED");
      if (p.kind === "gap") {
        expect(p.pos && p.gapEnd && p.gapEnd >= p.pos && p.gapEnd - p.pos <= 10000);
        out.meta.count = p.gapEnd - p.pos + 1;
      } else expect(p.gapEnd === undefined);
      if (p.kind === "proposal") {
        expect(p.action);
        out.meta.targets = (p.targets ?? []).map((t) => mapping(ctx, t));
        supports(out.meta.targets, p.grounding);
        if (p.grounding) out.meta.grounding = p.grounding;
      } else expect(!p.targets && !p.grounding);
      Object.assign(out.meta, { tool: p.tool, resource: p.resource, revision: p.revision, adapter: p.adapter });
      out.kind = p.kind;
      out.witness = a.host === "hub" ? "journal" : "host";
      representation(ctx, out.kind, p, out);
      break;
    }
    case "measurement": {
      const p = parse(measures, call.params);
      expect(a.origin, "UNAUTHENTICATED");
      out.witness = "executor";
      out.meta.fact = p.fact;
      out.meta.root = mac(ctx.project.key, [v.audience, a.origin]);
      representation(ctx, out.kind, p, out);
      break;
    }
    case "result": {
      const p = parse(results, call.params);
      out.meta.outcome = p.outcome;
      out.witness = "executor";
      representation(ctx, out.kind, p, out);
      break;
    }
    case "report": {
      const p = parse(reports, call.params);
      out.kind = p.kind;
      if (p.kind !== "observation") {
        expect(p.fact && p.falsifier);
        out.meta.fact = p.fact;
        out.meta.falsifier = p.falsifier;
        out.meta.terms = p.terms;
      } else expect(!p.fact && !p.terms && !p.falsifier);
      citeAll(p.evidence);
      if (p.supersedes) {
        const old = associate(p.supersedes, "supersedes", true);
        expect(old.actor === actorKey(ctx, v) && old.kind === out.kind, "UNAVAILABLE");
      }
      representation(ctx, out.kind, p, out);
      break;
    }
    case "challenge": {
      const p = parse(challenges, call.params);
      const old = associate(p.claim, "challenges", true);
      expect(["claim", "entity", "relationship"].includes(old.kind));
      out.meta.reason = p.reason;
      citeAll(p.evidence);
      break;
    }
    case "ground": {
      const p = parse(corrections, call.params);
      const proposal = associate(p.proposal, "declares", true);
      expect(proposal.kind === "proposal" && proposal.sid === stream(ctx, v), "UNAVAILABLE");
      const previous = row<{ eid: string }>(
        ctx.db,
        "SELECT e.eid FROM " +
          v.alias +
          ".events e JOIN " +
          v.alias +
          ".edges l ON l.source=e.eid WHERE l.target=? AND l.relation='declares' ORDER BY e.seq DESC LIMIT 1",
        proposal.eid,
      );
      const effective = previous?.eid ?? (JSON.parse(proposal.meta).grounding ? proposal.eid : null);
      expect((p.replaces ?? null) === (effective ? cite(v, effective) : null), "FENCED");
      if (p.replaces) associate(p.replaces, "corrects", true);
      supports(JSON.parse(proposal.meta).targets, p.grounding);
      out.meta.grounding = p.grounding;
      break;
    }
    case "curate": {
      const p = parse(curated, call.params);
      out.meta.targets = [mapping(ctx, p.target)];
      out.meta.grounding = { status: "cited", sources: [{ ...p.source, target: p.target }] };
      out.witness = "curator";
      break;
    }
    default:
      throw new Fault("UNSUPPORTED");
  }
  expect(Buffer.byteLength(canonical(out.meta)) <= 32768, "LIMIT");
  return out;
}

function veto(ctx: Context, v: Vault, eid: string, status: string) {
  run(
    ctx.db,
    "INSERT INTO " + v.alias + ".veto VALUES(?,?) ON CONFLICT(eid) DO UPDATE SET status=excluded.status",
    eid,
    status,
  );
}
function invalidate(ctx: Context, v: Vault, obs: Prepared, eid: string) {
  for (const l of obs.links) {
    if (l.relation === "challenges") veto(ctx, v, l.eid, "questioned");
    if (["corrects", "supersedes"].includes(l.relation)) veto(ctx, v, l.eid, "superseded");
  }
  const fact = obs.meta.fact;
  if (!fact) return;
  const sameKey = rows<Event>(
    ctx.db,
    "SELECT eid,kind,meta FROM " +
      v.alias +
      ".events WHERE scope=? AND kind IN ('claim','measurement','entity','relationship') AND expires>? AND eid<>?",
    scope(ctx, v),
    ctx.now,
    eid,
  );
  for (const other of sameKey) {
    const old: Fact = JSON.parse(other.meta).fact;
    if (old.subject !== fact.subject || old.predicate !== fact.predicate || old.value === fact.value) continue;
    if (obs.kind === "measurement" && other.kind !== "measurement") veto(ctx, v, other.eid, "refuted");
    if (obs.kind !== "measurement" && other.kind === "measurement") veto(ctx, v, eid, "refuted");
  }
}

interface Identity {
  source: string;
  nonce: string;
  fingerprint: string;
  sid: string;
}
function identity(ctx: Context, v: Vault, call: Call): Identity {
  const sid = stream(ctx, v);
  const nonce = mac(ctx.project.key, [sid, call.requestId]);
  const nativeKey = parse(baseSchema, call.params).nativeKey ?? call.requestId;
  const source = native(ctx, v, nativeKey);
  const fingerprint = mac(ctx.project.key, [call.op, call.params, scope(ctx, v)]);
  return { source, nonce, fingerprint, sid };
}
function prior(ctx: Context, v: Vault, ident: Identity) {
  const { source, nonce, sid, fingerprint } = ident;
  expect(
    !row(
      ctx.db,
      "SELECT 1 FROM denied WHERE audience=? AND source IN (?,?)",
      v.audience,
      source,
      "nonce:" + sid + ":" + nonce,
    ),
    "FENCED",
  );
  const matches = rows<Event>(
    ctx.db,
    "SELECT * FROM " + v.alias + ".events WHERE source=? OR (sid=? AND nonce=?)",
    source,
    sid,
    nonce,
  );
  if (!matches.length) return;
  const e = matches[0];
  expect(matches.length === 1 && e.fingerprint === fingerprint && e.source === source, "KEY_REUSED");
  expect(e.expires > ctx.now, "FENCED");
  return e;
}

function persist(ctx: Context, v: Vault, obs: Prepared, ident: Identity, copy?: Event): Event {
  const { db, access: a, now } = ctx;
  const { sid, nonce, fingerprint, source } = ident;
  const { fields: f, meta: m } = obs;
  const table = v.alias;
  const actor = actorKey(ctx, v);
  const credit = row<{ next: number; epoch: number }>(db, "SELECT next,epoch FROM credits WHERE stream=?", sid);
  run(
    db,
    "INSERT INTO " + table + ".streams VALUES(?,?,?,?,?,?,?,?,?,0,?,?) ON CONFLICT DO NOTHING",
    sid,
    actor,
    a.host,
    a.snapshot,
    a.task ?? null,
    a.run ?? null,
    +(a.child !== "parent"),
    credit?.next ?? 1,
    credit?.epoch ?? 0,
    m.adapter ?? "cooperator-1",
    Number(!!credit),
  );
  const state = required<{ next: number; epoch: number; closed: number }>(
    db,
    "SELECT * FROM " + table + ".streams WHERE sid=?",
    sid,
  );
  const pos = copy ? state.next : (f.pos ?? state.next);
  expect(pos === state.next, pos > state.next ? "RESYNC" : "KEY_REUSED");
  expect(!state.closed || obs.kind === "resume", "FENCED");
  const last = pos + (m.count ?? 1) - 1;
  const epoch = state.epoch + Number(obs.kind === "reset");
  const expires = Math.min(
    copy?.expires ?? Infinity,
    now + ctx.project.policy.retentionMs,
    now + (f.validForMs ?? Infinity),
  );
  expect(expires > now && Number.isSafeInteger(expires));
  const used = Number(db.prepare("SELECT coalesce(sum(nbytes),0) AS used FROM " + table + ".events").get()?.used);
  if (obs.data && used + obs.data.length > ctx.project.policy.quotaBytes) {
    obs = {
      ...obs,
      data: undefined,
      fidelity: "metadata",
      format: "metadata",
      meta: { ...m, coverage: "body quota" },
    };
  }
  const eid = uid();
  const logical = (s?: string) => (s ? mac(ctx.project.key, [sid, s]) : null);
  const data = obs.data;
  const seq = run(
    db,
    "INSERT INTO " +
      table +
      ".events(eid,source,sid,pos,end,fingerprint,nonce,actor,kind,fidelity,witness,turn,step,action,call,observed,admitted,expires,format,nbytes,sha,scope,task,run,meta,context) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    eid,
    source,
    sid,
    pos,
    last,
    fingerprint,
    nonce,
    actor,
    obs.kind,
    obs.fidelity,
    obs.witness,
    logical(f.turn),
    logical(f.step),
    logical(f.action),
    logical(f.call),
    f.observed ?? now,
    now,
    expires,
    obs.format,
    data?.length ?? null,
    data ? hash(data) : null,
    scope(ctx, v),
    a.task ?? null,
    a.run ?? null,
    canonical(obs.meta),
    epoch,
  ).lastInsertRowid;
  if (data) {
    for (let i = 0; i < data.length; i += pageSize)
      run(db, "INSERT INTO " + table + ".chunks VALUES(?,?,?)", eid, i / pageSize, data.subarray(i, i + pageSize));
    if (obs.format === "text")
      run(db, "INSERT INTO " + table + ".search(rowid,text) VALUES(?,?)", seq, data.toString("utf8"));
  }
  for (const l of obs.links)
    run(db, "INSERT INTO " + table + ".edges VALUES(?,?,?) ON CONFLICT DO NOTHING", eid, l.relation, l.eid);
  invalidate(ctx, v, obs, eid);
  run(
    db,
    "UPDATE " + table + ".streams SET next=?,epoch=?,closed=? WHERE sid=?",
    last + 1,
    epoch,
    Number(["close", "aborted"].includes(obs.kind)),
    sid,
  );
  run(
    db,
    "INSERT INTO credits VALUES(?,?,?) ON CONFLICT(stream) DO UPDATE SET next=excluded.next,epoch=excluded.epoch",
    sid,
    last + 1,
    epoch,
  );
  advance(ctx, v);
  return required<Event>(db, "SELECT * FROM " + table + ".events WHERE eid=?", eid);
}

// Shared IDs have an independent order, source namespace and stream identity.
// Never copy owner handles. All prerequisites must have been released first.
function publish(ctx: Context, v: Vault, team: Vault, e: Event, admitted?: Prepared) {
  expect(enabled(ctx, "share") && ctx.access.shareKinds.includes(e.kind), "UNAUTHENTICATED");
  const previous = row<{ shared: string }>(
    ctx.db,
    "SELECT shared FROM released WHERE owner=? AND local=?",
    v.audience,
    e.eid,
  );
  if (previous) return lookup(ctx, team, cite(team, previous.shared));
  const links =
    admitted?.links ??
    rows<Link>(ctx.db, "SELECT * FROM " + v.alias + ".edges WHERE source=?", e.eid).map((l) => ({
      eid: l.target,
      relation: l.relation,
    }));
  const translated = links.map((l) => {
    const { shared } = required<{ shared: string }>(
      ctx.db,
      "SELECT shared FROM released WHERE owner=? AND local=?",
      v.audience,
      l.eid,
    );
    lookup(ctx, team, cite(team, shared));
    return { relation: l.relation, eid: shared };
  });
  const sid = stream(ctx, team);
  const source = mac(ctx.project.key, ["publication", e.source]);
  const ident = { source, sid, nonce: source, fingerprint: mac(ctx.project.key, [e.fingerprint, "project"]) };
  const meta: Metadata = JSON.parse(e.meta);
  if (meta.root) meta.root = mac(ctx.project.key, ["project", meta.root]);
  // Both release modes start from the same saved receipt. persist keys these
  // opaque correlations again under the destination stream. Neither native
  // values nor the owner's identifiers enter the project history.
  const projection: Prepared = {
    kind: e.kind,
    witness: e.witness,
    meta,
    fidelity: e.fidelity,
    format: e.format as Prepared["format"],
    fields: {
      observed: e.observed,
      turn: e.turn ?? undefined,
      step: e.step ?? undefined,
      action: e.action ?? undefined,
      call: e.call ?? undefined,
    },
    data: e.sha ? (admitted?.data ?? bytes(ctx, v, e)) : undefined,
    links: translated,
  };
  const copy = prior(ctx, team, ident) ?? persist(ctx, team, projection, ident, e);
  run(ctx.db, "INSERT INTO released VALUES(?,?,?)", v.audience, e.eid, copy.eid);
  return copy;
}

export function admit(ctx: Context, v: Vault, team: Vault | undefined, call: Call) {
  permit(ctx, writeOps[call.op]);
  if (call.op === "withdraw") {
    const p = parse(
      z.union([z.object({ ref: refSchema }).strict(), z.object({ nativeKey: id }).strict()]),
      call.params,
    );
    const e =
      "ref" in p
        ? lookup(ctx, v, p.ref)
        : row<Event>(ctx.db, "SELECT * FROM " + v.alias + ".events WHERE source=?", native(ctx, v, p.nativeKey));
    if ("nativeKey" in p) block(ctx, v, native(ctx, v, p.nativeKey));
    if (e) remove(ctx, v, team, [e.eid]);
    return { withdrawn: true };
  }
  if (call.op === "release") {
    expect(team, "UNSUPPORTED");
    const p = parse(z.object({ ref: refSchema }).strict(), call.params);
    const e = lookup(ctx, v, p.ref);
    expect(e.sid === stream(ctx, v), "UNAVAILABLE");
    const copy = publish(ctx, v, team, e);
    return { ref: cite(team, copy.eid) };
  }
  expect(enabled(ctx, "capture"), "UNSUPPORTED");
  const ident = identity(ctx, v, call);
  const old = prior(ctx, v, ident);
  const receipt = (e: Event) => ({
    ref: cite(v, e.eid),
    session: e.sid,
    fidelity: e.fidelity,
    kind: e.kind,
    grounding: e.kind === "proposal" ? (JSON.parse(e.meta).grounding?.status ?? "unreported") : undefined,
    warning: JSON.parse(e.meta).coverage,
  });
  if (old) return receipt(old);
  const obs = prepare(ctx, v, call);
  const e = persist(ctx, v, obs, ident);
  if (
    !obs.fields.private &&
    enabled(ctx, "share") &&
    ctx.project.policy.standing.includes(e.kind) &&
    ctx.access.shareKinds.includes(e.kind)
  ) {
    expect(team, "UNAVAILABLE");
    // A public statement cannot disclose that a private dependency exists.
    // Keep the complete owner event and withhold the entire projection.
    if (
      obs.links.every((l) =>
        row(
          ctx.db,
          "SELECT 1 FROM released r JOIN team.events t ON t.eid=r.shared WHERE r.owner=? AND r.local=? AND t.expires>?",
          v.audience,
          l.eid,
          ctx.now,
        ),
      )
    ) {
      publish(ctx, v, team, e, obs);
    }
  }
  return receipt(e);
}
