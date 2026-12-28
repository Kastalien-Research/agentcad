import {
  type Context,
  allow,
  bodyAllowed,
  canonical,
  fingerprint,
  has,
  id,
  one,
  requireThat,
  transact,
} from "./authority.js";
import {
  type Fields,
  type Observation,
  type Resolver,
  body,
  challengeSchema,
  checkGrounding,
  groundSchema,
  observed,
  readable,
  reference,
  reportSchema,
} from "./events.js";
import {
  type Audience,
  type Vault,
  admit,
  attach,
  event,
  events,
  exact,
  nativeSource,
  remove,
  session,
} from "./vault.js";
import { activeScope } from "./registry.js";

export function audience(ctx: Context, which: Audience, writing = false) {
  if (which === "project") {
    allow(ctx, "project");
    requireThat(ctx.policy.projectReads, "UNSUPPORTED");
    if (writing) {
      allow(ctx, "share");
      requireThat(ctx.policy.release, "UNSUPPORTED");
    }
  }
  return attach(ctx, which);
}

export function ingest(ctx: Context, input: Observation, key: string, resolve?: Resolver) {
  allow(ctx, "capture");
  requireThat(ctx.policy.capture, "UNSUPPORTED");
  const e = observed.parse(input);
  id.parse(key);
  const trusted = ["measurement", "result", "test_result", "dispatch", "permission"].includes(e.kind);
  if (trusted || e.origin || e.fact || e.outcome) allow(ctx, "executor");
  if (e.kind === "exposure") allow(ctx, "packet");
  if (["hub_event", "message_posted"].includes(e.kind)) allow(ctx, "import");
  requireThat(!e.grounding || e.kind === "proposal");
  requireThat(!e.omitted || e.kind === "gap");
  requireThat(!e.fact || e.kind === "measurement");
  requireThat(!e.outcome || ["test_result", "result"].includes(e.kind));
  checkGrounding(e.grounding, e.targets ?? []);
  const mapping = e.targets && resolve ? resolve(e.targets) : undefined;
  const data: Fields = {
    tool: e.tool,
    step: e.step,
    call: e.call,
    action: e.action ?? (e.kind === "proposal" ? e.native : undefined),
    grounding: bodyAllowed(ctx, "", "reported") ? e.grounding : undefined,
    targets: mapping?.targets ?? e.targets?.map((path) => ({ path, modules: [] })),
    mapping: mapping?.mapping,
    fact: bodyAllowed(ctx, e.kind, "executor") ? e.fact : undefined,
    outcome: e.outcome,
    omitted: e.omitted,
    origin: e.origin ? fingerprint([ctx.project.id, e.origin]) : undefined,
  };
  requireThat(readable(canonical(data)) && !canonical(data).includes("ucmem://"));
  const bytes = body(e, bodyAllowed(ctx, e.kind, "host"), ctx.policy.binary);
  if (bytes && e.base64 !== undefined) data.binary = true;
  const source = nativeSource(ctx, e.native, e.kind);
  const scope = activeScope(ctx);
  const p = attach(ctx, "personal");
  const provenance = trusted ? "executor" : e.kind === "exposure" ? "host-transport" : "host";
  const typed = {
    kind: e.kind,
    source,
    key,
    data,
    scope,
    provenance,
    bytes,
    turn: e.turn,
    fidelity: e.fidelity,
    observed: e.observedAt,
  };
  const local = admit(ctx, p, { ...typed, session: session(ctx, p), position: e.position, links: e.links });
  // Local single-authority publication needs no network outbox. Authorize
  // one independent representation and give it a new address and session.
  if (ctx.policy.release && ctx.policy.standing.includes(e.kind) && has(ctx, "share") && !e.links?.length) {
    requireThat(!bytes?.toString().includes("ucmem://"));
    const v = attach(ctx, "project");
    const project = admit(ctx, v, { ...typed, session: session(ctx, v) });
    return { local, project };
  }
  return { local };
}

export function capture(file: string, raw: Observation, key: string, resolve?: Resolver, clock = Date.now) {
  return transact(file, "capture", (ctx) => ingest(ctx, raw, key, resolve), clock);
}

/** Resolve only the launcher's own nonce after an interrupted write.
 * This is a durable receipt. It says nothing about downstream exposure. */
export function checkReceipt(file: string, key: string, which: Audience = "personal", clock = Date.now) {
  return transact(
    file,
    "capture",
    (ctx) => {
      requireThat(ctx.policy.capture, "UNSUPPORTED");
      if (which === "project") {
        allow(ctx, "share");
        requireThat(ctx.policy.release, "UNSUPPORTED");
      }
      const v = attach(ctx, which);
      const nonce = fingerprint([session(ctx, v), id.parse(key)]);
      const receipt = one<{ ref: string }>(ctx.db, `SELECT ref FROM ${v.alias}.receipt WHERE k=?`, nonce);
      requireThat(receipt, "UNAVAILABLE");
      return { ref: event(ctx, v, receipt.ref).ref, status: "admitted" };
    },
    clock,
  );
}

export function report(ctx: Context, v: Vault, op: string, params: unknown, key: string) {
  allow(ctx, "report");
  requireThat(ctx.policy.capture && bodyAllowed(ctx, op, "reported"), "UNSUPPORTED");
  const source = nativeSource(ctx, "agent." + key, "report");
  const sid = session(ctx, v);
  const scope = activeScope(ctx);
  const data: Fields = {};
  const links: { target: string; relation: string }[] = [];
  const evidence: { ref: string; range?: [number, number] }[] = [];
  let kind = op;
  let text = "";
  let until: number | undefined;
  if (op === "ground") {
    const p = groundSchema.parse(params);
    const proposal = event(ctx, v, p.action);
    requireThat(
      proposal.session === sid && proposal.kind === "proposal" && proposal.data.action,
      "UNAVAILABLE",
    );
    const previous = events(ctx, v)
      .filter((x) => x.kind === "ground" && x.session === sid && x.data.target === proposal.ref)
      .at(-1);
    const prior = previous?.ref ?? (proposal.data.grounding ? proposal.ref : undefined);
    const replay = previous?.source === source;
    requireThat(replay || p.supersedes === prior, "FENCED");
    checkGrounding(p.grounding, proposal.data.targets?.map((t) => t.path) ?? []);
    data.grounding = p.grounding;
    data.target = p.action;
    data.action = proposal.data.action;
    data.supersedes = p.supersedes;
    links.push({ target: p.action, relation: "declares" });
    text = canonical(p.grounding);
  } else if (op === "challenge") {
    const p = challengeSchema.parse(params);
    const claim = event(ctx, v, p.target);
    requireThat(
      scope && claim.scope === scope && claim.task === ctx.grant.task && claim.data.claim,
      "UNAVAILABLE",
    );
    data.target = p.target;
    data.reason = p.reason;
    links.push({ target: p.target, relation: "contradicts" });
    evidence.push(...p.evidence);
    text = p.reason;
  } else {
    requireThat(op === "report");
    const p = reportSchema.parse(params);
    kind = p.kind;
    switch (p.kind) {
      case "claim": {
        requireThat(scope && ctx.grant.task, "INCOMPLETE");
        data.claim = p.claim;
        data.supersedes = p.claim.supersedes;
        evidence.push(...p.claim.evidence);
        const prior = one<{ admitted: number }>(
          ctx.db,
          `SELECT admitted FROM ${v.alias}.event WHERE source=?`,
          source,
        );
        until = (prior?.admitted ?? ctx.now) + p.claim.validForSeconds * 1000;
        text = [p.claim.subject, p.claim.predicate, p.claim.value, p.claim.falsifier].join(" ");
        break;
      }
      case "entity":
        data.entity = { name: p.name, type: p.type, aliases: p.aliases };
        evidence.push(...p.evidence);
        text = p.name;
        break;
      case "curated":
        allow(ctx, "publisher");
        data.curated = { module: p.module, mapping: p.mapping, source: p.source };
        text = p.source.property;
        break;
      case "report":
        evidence.push(...p.evidence);
        text = p.text;
        break;
    }
  }
  if (data.supersedes) {
    const prior = event(ctx, v, data.supersedes);
    requireThat(
      prior.actor === ctx.grant.actor &&
        (op === "ground" || (prior.kind === "claim" && prior.scope === scope)),
      "UNAVAILABLE",
    );
    links.push({ target: data.supersedes, relation: "supersedes" });
  }
  for (const p of evidence) {
    const e = event(ctx, v, p.ref);
    if (p.range)
      requireThat(e.size !== null && p.range[0] <= p.range[1] && p.range[1] <= e.size, "BYTE_BOUNDARY");
    links.push({ target: p.ref, relation: "based_on" });
  }
  requireThat(readable(text) && readable(canonical(data)) && !text.includes("ucmem://"));
  return admit(ctx, v, {
    source,
    key,
    session: sid,
    data,
    provenance: "reported",
    scope,
    kind,
    until,
    links,
    bytes: Buffer.from(text),
  });
}

/** Explicit release only for self-contained approved observations. A claim or
 * event with edges needs fresh public evidence first. */
export function publish(file: string, ref: string, key: string, clock = Date.now) {
  return transact(
    file,
    "share",
    (ctx) => {
      requireThat(ctx.policy.release && ctx.policy.bodies, "UNSUPPORTED");
      const p = attach(ctx, "personal");
      const e = event(ctx, p, reference.parse(ref));
      requireThat(
        e.actor === ctx.grant.actor &&
          e.session === session(ctx, p) &&
          !["reported", "hub"].includes(e.provenance) &&
          !one(ctx.db, "SELECT 1 FROM personal.edge WHERE source=?", ref),
        "UNAVAILABLE",
      );
      const bytes = e.size === null ? undefined : exact(ctx, p, e);
      requireThat(!bytes?.toString().includes("ucmem://"));
      const v = attach(ctx, "project");
      const { epoch, ...data } = e.data;
      return admit(ctx, v, {
        source: e.source,
        key: id.parse(key),
        session: session(ctx, v),
        data,
        scope: e.scope ?? undefined,
        provenance: e.provenance,
        kind: e.kind,
        turn: e.turn ?? undefined,
        bytes,
        observed: e.observed,
        until: e.expires,
        fidelity: e.fidelity,
      });
    },
    clock,
  );
}
export function withdraw(file: string, native: string, kind: string, clock = Date.now) {
  return transact(
    file,
    "capture",
    (ctx) => {
      const source = nativeSource(ctx, id.parse(native), id.parse(kind));
      for (const which of ["personal", "project"] as const) {
        const v = attach(ctx, which);
        ctx.db
          .prepare("INSERT INTO barriers VALUES(?) ON CONFLICT DO NOTHING")
          .run(fingerprint([v.vault, source]));
        remove(ctx, v, [source]);
      }
      return { withdrawn: true };
    },
    clock,
  );
}
export function purge(file: string, which: Audience, ref: string, actor?: string) {
  return transact(file, "owner", (ctx) => {
    const v = attach(ctx, which, actor);
    const row = one<{ source: string }>(
      ctx.db,
      `SELECT source FROM ${v.alias}.event WHERE ref=?`,
      reference.parse(ref),
    );
    requireThat(row, "UNAVAILABLE");
    remove(ctx, v, [row.source]);
    return { retired: true };
  });
}
