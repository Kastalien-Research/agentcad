import { z } from "zod";
import { type Binding, id, identifier, integer, label, requireThat } from "./base.js";

export const view = z.enum(["private", "project"]);
export type View = z.infer<typeof view>;
export const ref = z
  .string()
  .regex(/^ucmem:\/\/[a-zA-Z0-9.-]+\/[a-zA-Z0-9_.:-]+\/[a-z0-9-]+\/[a-z0-9-]+\/e\/[a-z0-9-]+\/r1$/);
export const span = z.object({ ref, range: z.tuple([integer, integer]).optional() }).strict();
export const source = z
  .object({
    resource: identifier,
    revision: id,
    locator: label.optional(),
    property: label,
    target: identifier.optional(),
    evidence: span.optional(),
    suggested: z.boolean().optional(),
  })
  .strict();
export const grounding = z.discriminatedUnion("status", [
  z.object({ status: z.literal("cited"), sources: source.array().min(1).max(32) }).strict(),
  z.object({ status: z.literal("none") }).strict(),
  z.object({ status: z.literal("unknown") }).strict(),
]);
export const fact = z.object({ subject: id, predicate: id, value: id }).strict();
export const relation = z.enum([
  "observed_from",
  "based_on",
  "responds_to",
  "contradicts",
  "supersedes",
  "derived_from",
  "corrects",
]);
export const edge = span.extend({ relation }).strict();
export const claim = fact
  .extend({
    falsifier: label,
    terms: z.array(id).max(3),
    basis: z.enum(["conjecture", "observed"]),
    validForMs: integer.positive(),
    type: z.enum(["hypothesis", "entity", "relation"]).default("hypothesis"),
  })
  .strict();
export const eventKind = z.enum([
  "started",
  "resumed",
  "stopped",
  "closed",
  "reset",
  "proposal",
  "permitted",
  "denied",
  "dispatched",
  "timeout",
  "error",
  "returned",
  "test_result",
  "measurement",
  "effect",
  "gap",
  "observation",
  "claim",
  "challenge",
  "ground",
  "association",
  "post",
  "impact",
  "assignment",
  "usage",
  "exposure",
]);
export const observed = z
  .object({
    kind: eventKind,
    nonce: id,
    native: id.optional(),
    position: integer.positive().optional(),
    lost: integer.positive().max(1000).optional(),
    turn: id.optional(),
    step: id.optional(),
    action: id.optional(),
    call: id.optional(),
    observedAt: integer.optional(),
    tool: id.optional(),
    text: z
      .string()
      .max(8 * 1024 * 1024)
      .optional(),
    base64: z
      .string()
      .max(12 * 1024 * 1024)
      .optional(),
    targets: identifier.array().max(32).optional(),
    grounding: grounding.optional(),
    links: edge.array().max(32).default([]),
    claim: claim.optional(),
    fact: fact.optional(),
    origin: id.optional(),
    outcome: z.enum(["passed", "failed", "changed", "unchanged", "unknown"]).optional(),
    exposure: z
      .object({
        packet: id,
        stage: z.enum(["built", "offered", "approved", "included", "submitted", "unknown"]),
        attempt: id,
        inputUnits: integer.optional(),
        outputUnits: integer.optional(),
      })
      .strict()
      .optional(),
    resource: source.optional(),
    module: id.optional(),
  })
  .strict();
export type Observation = z.input<typeof observed>;
export type Event = z.infer<typeof observed>;
export type Link = z.infer<typeof edge>;
export type Mapping = { mapping: string; names: string[] };
export type Mapper = (binding: Binding, target: string) => Mapping | undefined;
export type Scope = {
  tree: string;
  environment: string;
  toolVersion: string;
  task: string | null;
  manifest: string | null;
  validator: string;
};
export type Fields = Pick<
  Event,
  "claim" | "fact" | "outcome" | "grounding" | "tool" | "exposure" | "resource" | "module"
> & {
  scope: Scope;
  targets: Record<string, string[]>;
  origin?: string;
  actor: string;
  adapter: string;
};
export type RecordRow = {
  seq: number;
  ref: string;
  session: string;
  kind: Event["kind"];
  ordinal: number;
  observed: number | null;
  admitted: number;
  turn: string | null;
  step: string | null;
  action: string | null;
  call: string | null;
  run: string | null;
  task: string | null;
  fidelity: "exact" | "metadata" | "withheld" | "redacted";
  provenance: string;
  bytes: number | null;
  digest: string | null;
  expires: number;
  fields: string;
  epoch: number;
  preview: string | null;
};
export type Item = Omit<RecordRow, "fields"> & { fields: Fields; links: Link[] };
export function unpack(row: RecordRow, links: Link[]): Item {
  return { ...row, fields: JSON.parse(row.fields), links };
}

// The native observer only sends structural metadata. This conservative
// classifier is for separately approved plain diagnostic text. Unknown structured
// content, nested/escaped encodings and common credential carriers fail closed.
const denied =
  /(?:[\\{}[\]]|%[0-9A-Fa-f]{2}|:\/\/|(?:^|\s)\/|\.env\b|\.claude\/|D-\d{4}\b|decision[- ]wiki|reversal conditions|(?:pass(?:word|wd)|secret|authorization|bearer|cookie|credential|api[-_ ]?key|access[-_ ]?token|private[-_ ]?key|sk[-_]|gh[pousr]_)|[A-Za-z0-9+/]{28,}={0,2})/iu;
export function safeUnit(text: string) {
  return !denied.test(text.normalize("NFKC")) && Buffer.from(text).toString("utf8") === text;
}
export function validateEvent(e: Event, b: Binding, report: boolean) {
  const executor = b.role === "executor";
  if (report) {
    requireThat(
      b.role === "reporter" && ["observation", "claim", "challenge", "ground"].includes(e.kind),
      "UNAUTHENTICATED",
    );
  } else {
    const allowed =
      b.role === "host"
        ? [
            "started",
            "resumed",
            "stopped",
            "closed",
            "reset",
            "proposal",
            "permitted",
            "denied",
            "timeout",
            "error",
            "returned",
            "gap",
            "usage",
            "exposure",
          ]
        : executor
          ? ["dispatched", "timeout", "error", "measurement", "test_result", "effect", "denied", "gap"]
          : b.role === "importer"
            ? ["post", "impact", "assignment", "gap"]
            : b.role === "coordinator"
              ? ["association"]
              : [];
    requireThat(allowed.includes(e.kind), "UNAUTHENTICATED");
  }
  requireThat((e.kind === "claim") === !!e.claim && (e.kind === "measurement") === !!e.fact);
  if (e.fact) {
    const { subject, predicate, value } = e.fact;
    requireThat(executor && e.origin && e.text === [subject, predicate, value].join(" "));
  }
  requireThat(e.kind !== "challenge" || (e.links.some((l) => l.relation === "contradicts") && e.text?.trim()));
  requireThat(!e.claim || e.claim.basis === "conjecture" || e.links.some((l) => l.relation === "based_on"));
  requireThat(!e.origin || e.kind === "measurement");
  requireThat(!e.outcome || (executor && ["test_result", "effect"].includes(e.kind)));
  requireThat((e.kind === "exposure") === !!e.exposure);
  requireThat(e.kind === "association" ? e.module && e.resource : !e.module && !e.resource);
  requireThat(e.kind !== "ground" || (e.action && e.grounding));
  requireThat(!e.grounding || ["ground", "proposal"].includes(e.kind));
  requireThat(e.kind !== "proposal" || e.action);
  requireThat(!e.targets || e.kind === "proposal");
  requireThat(b.rights.includes("bodies") || (!e.targets && e.grounding?.status !== "cited"), "UNSUPPORTED");
  requireThat(e.kind === "gap" ? e.lost : !e.lost);
  requireThat(e.text === undefined || e.base64 === undefined);
  requireThat(!e.base64 || executor);
  const labels = [e.claim?.falsifier, e.resource?.property, e.resource?.locator];
  if (e.grounding?.status === "cited") {
    for (const s of e.grounding.sources) {
      labels.push(s.property, s.locator);
      if (s.target && e.kind === "proposal") requireThat(e.targets?.includes(s.target));
    }
  }
  requireThat(labels.every((s) => !s || safeUnit(s)));
}
export function admitted(e: Event, b: Binding): { data?: Buffer; text?: string; fidelity: RecordRow["fidelity"] } {
  if (e.text === undefined && e.base64 === undefined) return { fidelity: "metadata" };
  if (!b.rights.includes("bodies")) return { fidelity: "withheld" };
  if (e.base64 !== undefined) {
    requireThat(b.role === "executor" && b.rights.includes("binary"), "UNSUPPORTED");
    const data = Buffer.from(e.base64, "base64");
    requireThat(data.toString("base64") === e.base64 && data.length <= 8 * 1024 * 1024);
    if (!safeUnit(data.toString("latin1"))) return { fidelity: "withheld" };
    return { data, fidelity: "exact" };
  }
  const text = e.text!;
  if (!safeUnit(text) || text.includes("\0") || Buffer.byteLength(text) > 8 * 1024 * 1024)
    return { fidelity: "withheld" };
  return { data: Buffer.from(text), text, fidelity: "exact" };
}
