import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { z } from "zod";
import { type Context, canonical, check, count, key, kinds, sha, tag } from "./trust.js";

export const ref = z
  .string()
  .regex(/^ucmem:\/\/[a-z0-9-]+\/[a-z0-9-]+\/[a-z0-9-]+\/[a-z0-9-]+\/e\/[a-z0-9-]+\/r1$/);
export const path = z
  .string()
  .max(320)
  .regex(/^(?!.*(?:^|\/)\.\.?(?:\/|$))[\w-][a-zA-Z0-9._/-]*$/);
const label = z.string().min(1).max(256);
export const pointer = z
  .object({
    resource: path,
    revision: key.optional(),
    property: label,
    locator: label.optional(),
    target: path.optional(),
  })
  .strict();
export const grounding = z.discriminatedUnion("status", [
  z.object({ status: z.literal("cited"), sources: pointer.array().min(1).max(32) }).strict(),
  z.object({ status: z.literal("unknown") }).strict(),
  z.object({ status: z.literal("none") }).strict(),
]);
export const fact = z.object({ subject: key, predicate: key, value: label, unit: key.optional() }).strict();
export const citation = z.object({ ref, range: z.tuple([count, count]).optional() }).strict();
export const assertion = fact.extend({
  falsifier: label,
  terms: z.array(key).max(3),
  validForSeconds: count.positive().max(86400),
  evidence: citation.array().max(16),
  supersedes: ref.optional(),
});
const payload = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("text"),
      value: z.string(),
      fidelity: z.enum(["exact", "redacted", "truncated"]).default("exact"),
    })
    .strict(),
  z.object({ type: z.literal("binary"), base64: z.string() }).strict(),
  z
    .object({
      type: z.literal("structured"),
      value: z
        .object({
          result: z.enum(["passed", "failed", "unknown"]),
          description: label,
          exitCode: count.optional(),
        })
        .strict(),
    })
    .strict(),
]);
export const capture = z
  .object({
    native: key,
    position: count.positive().optional(),
    kind: kinds,
    observedAt: count.optional(),
    turn: key.optional(),
    step: key.optional(),
    call: key.optional(),
    action: key.optional(),
    parentCall: key.optional(),
    body: payload.optional(),
    targets: path.array().max(64).optional(),
    grounding: grounding.optional(),
    reading: pointer.optional(),
    measure: fact.extend({ origin: key, procedure: key }).optional(),
    links: z
      .array(
        z.object({ relation: z.enum(["responds_to", "observed_from", "derived_from", "based_on"]), ref }).strict()
      )
      .max(32)
      .optional(),
    gapSize: count.min(1).max(10000).optional(),
  })
  .strict();
export type EventInput = z.infer<typeof capture> & {
  claim?: z.infer<typeof assertion>;
  objection?: { claim: string; reason: string };
  replaces?: string;
  association?: { module: string; pointer: z.infer<typeof pointer> };
};
export type Mapping = { revision: string; matches: { target: string; modules: string[] }[] };
export type Fields = Omit<EventInput, "native" | "position" | "body" | "gapSize"> & {
  mapping?: Mapping;
  root?: string;
  evidenceExpires?: number;
};
export type Meta = {
  ref: string;
  sid: string;
  kind: string;
  actor: string;
  host: string;
  ordinal: number;
  at: number;
  turn: string | null;
  step: string | null;
  call: string | null;
  action: string | null;
  fidelity: string;
  role: string;
  scope: string;
  task: string | null;
  run: string | null;
  fields: string;
  size: number | null;
  digest: string | null;
  expires: number;
  rowid: number;
  epoch: number;
  media: z.infer<typeof payload>["type"] | null;
};
export type Fact = z.infer<typeof fact>;
export const scope = (ctx: Context) => {
  const g = ctx.grant;
  return tag(ctx.secret, "scope:1", ctx.project, g.task, g.tree, g.run, g.environment, g.tools);
};
export const identity = (ctx: Context) => {
  const g = ctx.grant;
  return [g.actor, g.host, g.session, g.child, g.sourceEpoch];
};
export const nativeOrigin = (ctx: Context, native: string) => tag(ctx.secret, "source:1", ...identity(ctx), native);

// This is an additional refusal filter, never a substitute for pre-approval of the complete source class.
export function safe(text: string) {
  const sensitive =
    /(?:secret|password|authorization|bearer\s|cookie|private[-_ ]?key|token=|api[-_ ]?key|:\/\/[^\s:]+[@?]|%[0-9a-f]{2}|\/Users\/|\/home\/|\.claude|decision-wiki)/i;
  check(!sensitive.test(text), "WITHHELD");
  // Scan once per maximal run. A greedy suffix test starting at every byte of
  // a large run incurs quadratic work even when there is no padding character.
  for (const match of text.matchAll(/[a-zA-Z0-9+/_-]+/g)) {
    const run = match[0];
    if (run.length < 8) continue;
    if (run.length >= 64 && text[(match.index ?? 0) + run.length] === "=") check(false, "WITHHELD");
    check(!sensitive.test(Buffer.from(run, "base64").toString("latin1")), "WITHHELD");
  }
  check(!/[\uD800-\uDFFF]/u.test(text));
}
export function prepare(ctx: Context, input: EventInput) {
  const { body, native, gapSize, position, ...fields } = input;
  const { policy, grant } = ctx;
  check(policy.features.includes("capture") && policy.admit.includes(input.kind), "UNSUPPORTED");
  check((input.kind === "gap") === Boolean(gapSize));
  check(!input.measure || input.kind === "measurement");
  check(!input.reading || input.kind === "read");
  if (input.kind === "measurement") check(input.measure);
  if (input.kind === "proposal" || input.grounding) check(input.action);
  if (input.grounding?.status === "cited" && input.targets) {
    for (const source of input.grounding.sources) check(!source.target || input.targets.includes(source.target));
  }
  if (input.kind === "gap") check(!body && !input.measure);
  if (
    fields.measure ||
    fields.grounding ||
    fields.association ||
    fields.claim ||
    fields.objection ||
    fields.reading ||
    fields.targets?.length
  ) {
    check(
      policy.features.includes("bodies") &&
        grant.classes.includes("structured") &&
        policy.classes.includes("structured"),
      "WITHHELD"
    );
  }
  check(Buffer.byteLength(canonical(fields)) <= 32768, "LIMIT");
  safe(canonical(fields));
  let bytes: Buffer | null = null;
  let fidelity = "metadata";
  if (body) {
    check(
      policy.features.includes("bodies") && grant.classes.includes(body.type) && policy.classes.includes(body.type),
      "WITHHELD"
    );
    fidelity = body.type === "text" ? body.fidelity : "exact";
    if (body.type === "binary") {
      bytes = Buffer.from(body.base64, "base64");
      check(bytes.toString("base64") === body.base64);
      safe(bytes.toString("latin1"));
    } else {
      const text = body.type === "text" ? body.value : canonical(body.value);
      safe(text);
      bytes = Buffer.from(text);
    }
    check(bytes.length <= 8 * 1024 * 1024, "LIMIT");
  }
  return { bytes, media: body?.type ?? null, fidelity, fields: fields as Fields };
}

// Resolve against precisely the bundled Decision Wiki implementation, never a project module.
export function mapTargets(ctx: Context, targets: string[]): Mapping {
  const { worktree } = ctx.grant;
  const root = JSON.parse(String(ctx.db.one("SELECT root FROM settings")?.root)).tree;
  const config = ".claude/decision-wiki.json";
  const source = existsSync(join(worktree, config)) ? worktree : root;
  if (!existsSync(join(source, config)))
    return { revision: "unmapped", matches: targets.map((target) => ({ target, modules: [] })) };
  const { open } = createRequire(import.meta.url)("../../plugins/unicomplex-impact/dist/wiki-engine.cjs");
  const mapping: Mapping = open({ worktree }, source).mapping(targets);
  mapping.revision = tag(ctx.secret, "map", mapping.revision, ctx.grant.tree).slice(0, 16);
  return mapping;
}

export function remap(input: Fields, lookup: (reference: string) => string) {
  const fields = structuredClone(input);
  for (const link of fields.links ?? []) link.ref = lookup(link.ref);
  for (const cite of fields.claim?.evidence ?? []) cite.ref = lookup(cite.ref);
  if (fields.claim?.supersedes) fields.claim.supersedes = lookup(fields.claim.supersedes);
  if (fields.objection) fields.objection.claim = lookup(fields.objection.claim);
  if (fields.replaces) fields.replaces = lookup(fields.replaces);
  return fields;
}
export function linksFor(fields: Fields) {
  const links: { ref: string; relation: string }[] = [...(fields.links ?? [])];
  for (const c of fields.claim?.evidence ?? []) links.push({ ref: c.ref, relation: "based_on" });
  const supersedes = fields.replaces ?? fields.claim?.supersedes;
  if (supersedes) links.push({ ref: supersedes, relation: "supersedes" });
  if (fields.objection) links.push({ ref: fields.objection.claim, relation: "challenges" });
  return links;
}
export function factId(f: Fact) {
  return canonical([f.subject, f.predicate, f.unit]);
}
