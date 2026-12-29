import { z } from "zod";
import { canonical, check, id, int, label } from "./common.js";
import type { Context } from "./control.js";
import { declare, grounding, resolveMapping, source, target } from "./grounding.js";
import { MAX, Vault } from "./vault.js";
import type { Draft, Event, Link, Receipt } from "./vault.js";

const host = [
  "start",
  "resume",
  "close",
  "proposal",
  "denied",
  "returned",
  "stop",
  "host_error",
  "timeout",
  "reset",
  "gap",
  "open",
  "input",
  "output",
] as const;
const executor = ["dispatch", "error", "measurement", "test_result", "verified_result"] as const;
const reports = ["report", "claim", "challenge", "ground", "curated"] as const;
export const fact = z.object({ subject: id, predicate: id, value: label, unit: id.optional() }).strict();
const belief = fact.extend({ falsifier: label, terms: z.array(id).max(3).default([]) }).strict();
const citation = z
  .object({
    ref: z.string().max(512),
    range: z.tuple([int, int]).optional(),
    relation: z
      .enum(["based_on", "observed_from", "responds_to", "derived_from", "contradicts", "supersedes"])
      .default("based_on"),
  })
  .strict();
const position = {
  nativeKey: id.optional(),
  position: int.positive().optional(),
  end: int.positive().optional(),
};
const envelope = z
  .object({
    ...position,
    kind: z.enum([...host, ...executor, ...reports, "journal"]),
    turn: id.optional(),
    step: id.optional(),
    call: id.optional(),
    action: id.optional(),
    targets: z.array(target).max(64).optional(),
    grounding: grounding.optional(),
    tool: id.optional(),
    body: z.string().optional(),
    base64: z.string().optional(),
    fidelity: z.enum(["exact", "excerpt", "redacted"]).optional(),
    links: z.array(citation).max(32).default([]),
    validMs: int.positive().optional(),
    result: z.enum(["success", "failure"]).optional(),
    measurement: fact.optional(),
    belief: belief.optional(),
    curated: source.omit({ target: true }).extend({ module: id, mapping: id }).strict().optional(),
  })
  .strict();
export type Capture = z.input<typeof envelope>;

export function scope(c: Context) {
  const { task, run, snapshot, environment, toolVersion } = c.user;
  return { task, run, snapshot, environment, toolVersion, validator: c.policy.validator };
}

function sensitive(text: string) {
  // Deny common high-risk material as a second line of defense. Body approval
  // remains explicit and class-specific, including for otherwise plain text.
  return /(?:authorization\s*[:=]|bearer\s|(?:api[-_]?key|password|secret|token)\s*["']?\s*[:=]|-----BEGIN |[?&]\w+=|:\/\/[^\s/]*@|\/(?:Users|home|private)\/|\.claude\/|decision-wiki|## (?:Reversal conditions|Rationale)|ucmem:\/\/|(?:\\u00[0-9a-f]{2})|(?:%[0-9a-f]{2}){2})/i.test(
    text,
  );
}
function approved(text: string) {
  check(!sensitive(text) && Buffer.from(text).toString() === text, "UNAVAILABLE");
  // Opaque encoded strings are not an approved text class. Ignore long runs
  // of one repeated character (padding is useful for exact-boundary tests).
  for (const m of text.matchAll(/[a-zA-Z0-9+/_-]{24,}={0,2}/g)) {
    if (new Set(m[0]).size > 12 && !/^[a-f0-9-]+$/i.test(m[0])) {
      const decoded = Buffer.from(m[0], "base64").toString();
      check(!sensitive(decoded) && !/^[\u0020-\u007E]{12}/.test(decoded), "UNAVAILABLE");
    }
  }
}
function classify(c: Context, o: z.output<typeof envelope>) {
  check(o.body === undefined || o.base64 === undefined);
  if (o.body === undefined && o.base64 === undefined) return { bytes: null, media: "metadata" };
  if (!c.user.bodyKinds.includes(o.kind)) return { bytes: null, media: "metadata" };
  if (o.base64 !== undefined) {
    c.require("executor");
    c.feature("binary");
    const bytes = Buffer.from(o.base64, "base64");
    check(bytes.toString("base64") === o.base64 && bytes.length <= MAX, "LIMIT");
    approvedBinary(bytes);
    return { bytes, media: "binary" };
  }
  c.feature("text");
  check(o.body !== undefined && Buffer.byteLength(o.body) <= MAX, "LIMIT");
  approved(o.body);
  return { bytes: Buffer.from(o.body), media: "text" };
}
function approvedBinary(b: Buffer) {
  check(!sensitive(b.toString()), "UNAVAILABLE");
}

export function assertProducer(c: Context, kind: string) {
  if ((host as readonly string[]).includes(kind)) c.require("observer");
  else if ((executor as readonly string[]).includes(kind)) c.require("executor");
  else if (kind === "journal") {
    c.require("importer");
    c.feature("import");
  } else if (kind === "curated") c.require("curator");
  else c.require("report");
}

function validate(c: Context, v: Vault, o: z.output<typeof envelope>) {
  assertProducer(c, o.kind);
  if (o.kind === "measurement") check(o.measurement && c.user.origin);
  else check(!o.measurement);
  if (o.kind === "test_result" || o.kind === "verified_result") check(o.result && o.action);
  else check(!o.result);
  if (o.kind === "proposal" || o.kind === "ground") check(o.action);
  else check(!o.grounding && !o.targets?.length);
  if (o.kind === "ground") check(o.grounding);
  if (o.kind === "claim") check(o.belief && o.body);
  else check(!o.belief);
  if (o.kind === "curated") check(o.curated);
  else check(!o.curated);
  if (o.kind === "challenge") check(o.body?.trim() && o.links.some((l) => l.relation === "contradicts"));
  if (o.kind !== "gap") check(!o.end);
  if ((reports as readonly string[]).includes(o.kind)) {
    check(!o.position && !o.nativeKey && !o.base64 && o.fidelity === undefined);
    if (o.kind === "report") check(o.body);
  }
  const edges = o.links.map((l) => {
    const target = v.resolve(l.ref);
    if (l.range) check(target.length !== null && l.range[0] <= l.range[1] && l.range[1] <= target.length);
    if (["contradicts", "supersedes"].includes(l.relation)) {
      check(["ground", "challenge", "claim"].includes(o.kind));
      check(target.scope === v.mask(scope(c)) && target.task === (c.user.task ?? null), "UNAVAILABLE");
      if (o.kind === "challenge" || o.kind === "claim") check(target.kind === "claim");
      if (l.relation === "supersedes")
        check(
          target.actor === (v.audience === "project" ? v.mask(c.user.actor) : c.user.actor),
          "UNAVAILABLE",
        );
    }
    return { target: target.eid, relation: l.relation };
  });
  return edges;
}

function protect(v: Vault, event: Event, data: Record<string, unknown>, links: Link[]) {
  const veto = (eid: string, reason: string) =>
    v.run(
      "INSERT INTO v.veto VALUES(?,?) ON CONFLICT(eid) DO UPDATE SET reason=excluded.reason",
      eid,
      reason,
    );
  for (const l of links) {
    if (l.relation === "supersedes") veto(l.target, "superseded");
    if (l.relation === "contradicts") veto(l.target, "questioned");
  }
  if (event.kind !== "claim" && event.kind !== "measurement") return;
  const own = fact.strip().parse(data.belief ?? data.measurement);
  const other = event.kind === "claim" ? "measurement" : "claim";
  for (const e of v.all<Event>("SELECT * FROM v.events WHERE scope=? AND kind=?", event.scope, other)) {
    const record = JSON.parse(e.payload);
    const candidate = record.belief ?? record.measurement;
    if (
      own.subject === candidate.subject &&
      own.predicate === candidate.predicate &&
      (own.value !== candidate.value || own.unit !== candidate.unit)
    )
      veto(event.kind === "claim" ? event.eid : e.eid, "questioned");
  }
}

function delivery(c: Context, v: Vault, e: Event) {
  const copy = c.one<{ shared: string }>(
    "SELECT shared FROM copies WHERE vault=? AND eid=?",
    v.mark.vault,
    e.eid,
  );
  const project = copy && c.user.roles.includes("team") && c.enabled("team") ? new Vault(c, "project") : null;
  return {
    ref: v.ref(e.eid),
    session: e.sid,
    action: e.action,
    fidelity: e.fidelity,
    kind: e.kind,
    ...(project && copy && project.one("SELECT 1 FROM v.events WHERE eid=?", copy.shared)
      ? { published: project.ref(project.event(copy.shared).eid) }
      : {}),
    grounding: e.kind === "proposal" ? (JSON.parse(e.payload).grounding?.status ?? "unreported") : undefined,
  };
}

function quota(v: Vault, length: number) {
  const usage = v.one<{ used: number }>("SELECT COALESCE(SUM(length),0) AS used FROM v.events")!.used;
  return usage + length <= v.c.policy.quotaBytes;
}

export function releaseCopy(c: Context, from: Vault, e: Event) {
  c.feature("share");
  const tv = new Vault(c, "project", true);
  const old = c.one<{ shared: string }>(
    "SELECT shared FROM copies WHERE vault=? AND eid=?",
    from.mark.vault,
    e.eid,
  );
  if (old) return tv.event(old.shared);
  const links = from.links(e.eid).map((l) => {
    const a = c.need<{ shared: string }>(
      "SELECT shared FROM copies WHERE vault=? AND eid=?",
      from.mark.vault,
      l.target,
    );
    return { relation: l.relation, target: tv.event(a.shared).eid };
  });
  const bytes = e.digest ? from.bytes(e) : null;
  const data = JSON.parse(e.payload);
  // Reidentify all source coordinates. Only common evidence goes into the
  // project index. There is no private address or sequence in a shared row.
  const rekey = (value: string | null) => (value ? tv.mask(value) : null);
  const copy = {
    ...e,
    actor: tv.mask(e.actor),
    sid: tv.mask(e.sid),
    scope: tv.mask(data.scope),
    source: tv.mask(e.source),
    action: rekey(e.action),
    turn: rekey(e.turn),
    step: rekey(e.step),
    call: rekey(e.call),
  };
  if (data.origin) data.origin = tv.mask(data.origin);
  copy.payload = canonical(data);
  const enough = quota(tv, bytes?.length ?? 0);
  if (!enough) {
    copy.fidelity = "quota";
    data.media = "metadata";
    copy.payload = canonical(data);
  }
  const shared = tv.insert(copy, enough ? bytes : null, links, enough && data.media === "text");
  protect(tv, shared, data, links);
  c.run("INSERT INTO copies VALUES (?,?,?)", from.mark.vault, e.eid, shared.eid);
  return shared;
}

// A trusted adapter that can reimport an upstream source binds an immutable
// source epoch independently of local session aliases. Anonymous observations
// only deduplicate retries on the same stream.
function sourceIdentity(v: Vault, stream: string, native: string) {
  const u = v.c.user;
  return v.mask(
    u.sourceEpoch ? [u.actor, u.device, u.host, u.producer, u.sourceEpoch, native] : [stream, native],
  );
}
export function suppress(c: Context, native: string) {
  c.require("withdraw");
  const v = new Vault(c, "private", true);
  const key = sourceIdentity(v, c.user.stream, id.parse(native));
  const event = v.one<Event>("SELECT * FROM v.events WHERE source=?", key);
  if (event) withdraw(c, v.ref(event.eid));
  c.run("INSERT INTO suppression VALUES(?,?) ON CONFLICT DO NOTHING", v.mark.vault, key);
  return { suppressed: true };
}

export function capture(c: Context, input: Capture, key: string, lane: "private" | "project" = "private") {
  c.feature("capture");
  const o = envelope.parse(input);
  id.parse(key);
  const u = c.user;
  assertProducer(c, o.kind);
  const project = lane === "project";
  if (project) {
    c.require("team");
    c.feature("share");
    c.feature("team");
    check(
      ["report", "challenge", "claim"].includes(o.kind) && u.shareKinds.includes(o.kind),
      "UNAUTHENTICATED",
    );
  }
  const v = new Vault(c, lane, true);
  const links = validate(c, v, o);
  const { bytes, media } = classify(c, o);
  if (["claim", "challenge", "report"].includes(o.kind)) check(bytes, "UNSUPPORTED");
  const { body: unusedBody, base64: unusedBase64, links: unusedLinks, ...fields } = o;
  approved(canonical(fields));
  const stream = project ? v.mask(u.stream) : u.stream;
  const nonce = v.mask([stream, key]);
  const sourceKey = sourceIdentity(v, stream, o.nativeKey ?? key);
  const fingerprint = v.mask([o, u.producer, scope(c), u.epoch]);
  const existing = v.all<Receipt>(
    "SELECT * FROM v.intake WHERE source=? OR (stream=? AND (nonce=? OR pos=?))",
    sourceKey,
    stream,
    nonce,
    o.position ?? -1,
  );
  if (existing.length) {
    const old = existing[0];
    check(old.eid && old.fingerprint, "FENCED");
    check(existing.length === 1 && old.source === sourceKey && old.fingerprint === fingerprint, "KEY_REUSED");
    return delivery(c, v, v.event(old.eid));
  }
  const lease = v.one<{ next: number; sealed: number }>("SELECT * FROM v.streams WHERE stream=?", stream);
  check(!lease?.sealed, "FENCED");
  const next = lease?.next ?? 1;
  const pos = o.position ?? next;
  const end = o.end ?? pos;
  check(pos === next && end >= pos && end - pos <= 10000 && end < Number.MAX_SAFE_INTEGER, "RESYNC");
  const now = c.clock();
  const coord = (s?: string) => (s ? v.mask([u.session, s]) : null);
  const action = coord(o.action);
  let mapping = resolveMapping(c, o.targets ?? []);
  if (action) {
    const previous = v.one<Event>("SELECT * FROM v.events WHERE action=? AND kind='proposal'", action);
    if (o.kind === "proposal") check(!previous, "KEY_REUSED");
    if (previous && o.kind !== "proposal") links.push({ relation: "responds_to", target: previous.eid });
    if (o.kind === "ground") {
      check(previous && previous.actor === u.actor && previous.sid === u.session, "UNAVAILABLE");
      mapping = JSON.parse(previous.payload).mapping;
      const old =
        v.one<Event>(
          "SELECT * FROM v.events WHERE action=? AND kind='ground' ORDER BY seq DESC LIMIT 1",
          action,
        ) ?? (JSON.parse(previous.payload).grounding ? previous : undefined);
      const replacements = links.filter((l) => l.relation === "supersedes");
      if (old) check(replacements.length === 1 && replacements[0].target === old.eid, "FENCED");
      else check(!replacements.length);
    }
  }
  const data = {
    host: u.host,
    child: !!u.child,
    producer: u.producer,
    version: 1,
    media,
    scope: scope(c),
    mapping: o.kind === "proposal" || o.kind === "ground" ? mapping : undefined,
    grounding: o.grounding ? declare(o.grounding, mapping) : undefined,
    result: o.result,
    tool: o.tool,
    measurement: o.measurement,
    origin: o.measurement ? u.origin : undefined,
    belief: o.belief,
    curated: o.curated,
    ranges: o.links.map((l) => l.range ?? null),
  };
  const enough = quota(v, bytes?.length ?? 0);
  if (!enough) data.media = "metadata";
  const role = (reports as readonly string[]).includes(o.kind)
    ? "agent"
    : (executor as readonly string[]).includes(o.kind)
      ? "executor"
      : o.kind === "journal"
        ? "hub"
        : "host";
  const d: Draft = {
    actor: project ? v.mask(u.actor) : u.actor,
    sid: project ? v.mask(u.session) : u.session,
    kind: o.kind,
    role,
    fidelity: enough ? (bytes ? (o.fidelity ?? "exact") : "metadata") : "quota",
    turn: coord(o.turn),
    step: coord(o.step),
    action,
    call: coord(o.call),
    epoch: u.epoch,
    task: u.task ?? null,
    run: u.run ?? null,
    scope: v.mask(data.scope),
    at: now,
    expires: now + Math.min(o.validMs ?? c.policy.retentionMs, c.policy.retentionMs),
    payload: canonical(data),
    source: sourceKey,
  };
  const e = v.insert(d, enough ? bytes : null, links, enough && media === "text");
  protect(v, e, data, links);
  v.run("INSERT INTO v.intake VALUES(?,?,?,?,?,?,?)", sourceKey, stream, pos, end, nonce, fingerprint, e.eid);
  v.run(
    "INSERT INTO v.streams VALUES(?,?,?) ON CONFLICT(stream) DO UPDATE SET next=excluded.next,sealed=excluded.sealed",
    stream,
    end + 1,
    Number(o.kind === "close"),
  );
  if (!project && c.enabled("share") && u.shareKinds.includes(o.kind)) {
    // A private premise cannot escape through a partial public edge.
    const complete = links.every((l) =>
      c.one("SELECT 1 FROM copies WHERE vault=? AND eid=?", v.mark.vault, l.target),
    );
    if (complete) releaseCopy(c, v, e);
  }
  return delivery(c, v, e);
}

export function publish(c: Context, ref: string) {
  c.require("publish");
  const v = new Vault(c, "private");
  const e = v.resolve(ref);
  const shared = releaseCopy(c, v, e);
  return { ref: new Vault(c, "project").ref(shared.eid) };
}

export function withdraw(c: Context, ref: string, audience: "private" | "project" = "private") {
  c.require("withdraw");
  if (audience === "project") {
    c.require("team");
    const shared = new Vault(c, "project");
    const row = shared.resolve(ref);
    check(row.actor === shared.mask(c.user.actor), "UNAVAILABLE");
    shared.purge([row.eid]);
    return { withdrawn: true };
  }
  const v = new Vault(c, "private");
  const e = v.resolve(ref);
  const ids = v.purge([e.eid]);
  const copies = ids.flatMap((key) =>
    c
      .all<{ shared: string }>("SELECT shared FROM copies WHERE vault=? AND eid=?", v.mark.vault, key)
      .map((x) => x.shared),
  );
  if (copies.length) new Vault(c, "project").purge(copies);
  return { withdrawn: true };
}
