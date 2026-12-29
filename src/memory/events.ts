import { z } from "zod";
import { count, fingerprint, id, requireThat, word } from "./authority.js";

export const reference = z
  .string()
  .regex(/^ucmem:\/\/[a-f0-9-]+\/[A-Za-z0-9.:-]+\/[a-f0-9-]+\/e\/[a-f0-9-]+\/r1$/);
export const pointer = z.object({ ref: reference, range: z.tuple([count, count]).optional() }).strict();
export const path = z
  .string()
  .min(1)
  .max(400)
  .refine(
    (v) =>
      !v.startsWith("/") &&
      !v.includes("\\") &&
      !v
        .split("/")
        .some(
          (p) =>
            !p ||
            p === "." ||
            p === ".." ||
            p.startsWith(".") ||
            /^(secrets?|credentials?|id_rsa|node_modules|decisions)$/i.test(p),
        ),
  );
const resource = z
  .string()
  .regex(/^[a-zA-Z0-9_-][a-zA-Z0-9._:/-]{0,180}$/)
  .refine((s) => !s.includes("..") && !s.includes("://"));
export const source = z
  .object({
    resource,
    revision: id.optional(),
    locator: word.optional(),
    property: word,
    target: path.optional(),
  })
  .strict();
export const grounding = z.discriminatedUnion("status", [
  z.object({ status: z.literal("cited"), sources: z.array(source).min(1).max(32) }).strict(),
  z.object({ status: z.literal("none") }).strict(),
  z.object({ status: z.literal("unknown") }).strict(),
]);
export const fact = z.object({ subject: id, predicate: id, value: word, unit: id.optional() }).strict();
export const belief = fact.extend({
  evidence: z.array(pointer).max(24),
  falsifier: word,
  terms: z.array(id).max(3),
  supersedes: reference.optional(),
  validForSeconds: count.positive().max(86400),
});
export const observed = z
  .object({
    kind: z.enum([
      "start",
      "resume",
      "close",
      "stop",
      "reset",
      "prompt",
      "assistant",
      "proposal",
      "permission",
      "dispatch",
      "timeout",
      "denied",
      "error",
      "returned",
      "result",
      "test_result",
      "measurement",
      "observation",
      "gap",
      "message_posted",
      "hub_event",
      "exposure",
    ]),
    native: id,
    turn: id.optional(),
    step: id.optional(),
    call: id.optional(),
    action: id.optional(),
    tool: id.optional(),
    text: z.string().optional(),
    base64: z.string().optional(),
    fidelity: z.enum(["exact", "redacted", "truncated"]).optional(),
    outcome: z.enum(["failed", "passed", "cancelled"]).optional(),
    targets: z.array(path).max(64).optional(),
    grounding: grounding.optional(),
    origin: id.optional(),
    fact: fact.optional(),
    position: count.positive().optional(),
    omitted: count.positive().max(1024).optional(),
    observedAt: count.optional(),
    links: z
      .array(
        z
          .object({
            relation: z.enum([
              "responds_to",
              "observed_from",
              "based_on",
              "contradicts",
              "derived_from",
              "supersedes",
            ]),
            target: reference,
          })
          .strict(),
      )
      .max(64)
      .optional(),
  })
  .strict();
export type Observation = z.infer<typeof observed>;
export type Declaration = z.infer<typeof grounding>;
export type Belief = z.infer<typeof belief>;
export type Fact = z.infer<typeof fact>;
export type Fields = {
  call?: string;
  step?: string;
  tool?: string;
  action?: string;
  outcome?: Observation["outcome"];
  grounding?: Declaration;
  targets?: { path: string; modules: string[] }[];
  mapping?: string;
  fact?: Fact;
  claim?: Belief;
  target?: string;
  reason?: string;
  supersedes?: string;
  origin?: string;
  curated?: { module: string; mapping: string; source: z.infer<typeof source> };
  entity?: { name: string; aliases: string[]; type: string };
  omitted?: number;
  epoch?: number;
  binary?: boolean;
};
export type EventRow = {
  seq: number;
  ref: string;
  source: string;
  session: string;
  actor: string;
  host: string;
  child: string | null;
  turn: string | null;
  native_position: number;
  observed: number;
  admitted: number;
  expires: number;
  kind: string;
  provenance: string;
  fidelity: string;
  task: string | null;
  scope: string | null;
  run: string | null;
  fields: string;
  size: number | null;
  digest: string | null;
};
export type Event = Omit<EventRow, "fields"> & { data: Fields };
export type Edge = { source: string; relation: string; target: string };
export const reportSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("claim"), claim: belief }).strict(),
  z.object({ kind: z.literal("report"), text: word, evidence: z.array(pointer).max(24) }).strict(),
  z
    .object({
      kind: z.literal("entity"),
      name: word,
      aliases: z.array(word).max(12),
      type: id,
      evidence: z.array(pointer).min(1).max(24),
    })
    .strict(),
  z.object({ kind: z.literal("curated"), module: id, mapping: id, source }).strict(),
]);
export const challengeSchema = z
  .object({ target: reference, reason: word, evidence: z.array(pointer).max(24) })
  .strict();
export const groundSchema = z
  .object({ action: reference, grounding, supersedes: reference.optional() })
  .strict();
export type Mapping = { mapping: string; targets: { path: string; modules: string[] }[] };
export type Resolver = (paths: string[]) => Mapping;
export function checkGrounding(g: Declaration | undefined, paths: string[]) {
  if (g?.status === "cited")
    for (const item of g.sources) requireThat(!item.target || paths.includes(item.target));
}
export function issueKey(event: Event) {
  return fingerprint([event.session, event.data.action]);
}
export function equivalent(a: Fact, b: Fact) {
  return a.subject === b.subject && a.predicate === b.predicate;
}
export function agrees(a: Fact, b: Fact) {
  return equivalent(a, b) && a.value === b.value && a.unit === b.unit;
}
export function readable(value: string) {
  // This is an additional refusal rule for explicitly approved data. It is
  // never a classifier authorizing collection of arbitrary native output.
  return (
    Buffer.from(value).toString() === value &&
    !/(?:[?&]\w+=|:\/\/[^/ ]+@|BEGIN [A-Z ]*PRIVATE KEY|authorization\s*[:=]|bearer\s|(?:password|secret|token|api[_-]?key)\s*["']?\s*[:=]|gh[pousr]_|sk-[A-Za-z0-9]{8}|\/Users\/|\/home\/|\.claude\/|decision-wiki\.json|## Reversal conditions)/i.test(
      value,
    )
  );
}
export function body(input: Observation, approved: boolean, binary: boolean) {
  requireThat(input.text === undefined || input.base64 === undefined);
  if (!approved || (input.text === undefined && input.base64 === undefined)) return;
  if (input.text !== undefined) {
    if (!readable(input.text)) return;
    const data = Buffer.from(input.text);
    requireThat(data.length <= 8 * 1024 * 1024, "LIMIT");
    return data;
  }
  if (!binary || input.base64 === undefined) return;
  const result = Buffer.from(input.base64, "base64");
  requireThat(result.toString("base64") === input.base64);
  requireThat(result.length <= 8 * 1024 * 1024, "LIMIT");
  return readable(result.toString()) ? result : undefined;
}
