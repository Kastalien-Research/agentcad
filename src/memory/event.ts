import { createRequire } from "node:module";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { check, hash, id, integer, keyed, moduleName, resource, text, type Session } from "./core.js";

const require = createRequire(import.meta.url);
export const ref = z.string().max(512).regex(/^ucmem:\/\/[\da-f-]+\/[\da-f-]+\/[\da-f-]+\/[\da-f-]+\/e\/[\da-f-]+\/r1$/);
export const citation = z.object({ ref, range: z.tuple([integer, integer]).optional() }).strict();
export const source = z.object({
  resource, revision: id.optional(), locator: text.optional(), property: text,
  target: resource.optional(), followedSuggestion: z.boolean().default(false),
}).strict();
export const grounding = z.discriminatedUnion("status", [
  z.object({ status: z.literal("cited"), sources: z.array(source).min(1).max(32) }).strict(),
  z.object({ status: z.literal("none") }).strict(),
  z.object({ status: z.literal("unknown") }).strict(),
]);
export const tuple = z.object({ subject: id, predicate: id, value: text, units: id.optional() }).strict();
export const measurement = tuple.extend({ origin: id, procedure: id, independentFamily: id }).strict();
export const claim = tuple.extend({
  falsifier: text, terms: z.array(id).max(3), evidence: z.array(citation).max(32),
  conjecture: z.boolean().optional(), supersedes: ref.optional(),
}).strict().refine(c => c.conjecture || c.evidence.length > 0);
export const edge = z.object({ relation: z.enum(["based_on", "responses", "contradicts", "corrects",
  "supersedes", "derived_from", "challenges", "annotates", "observed_from"]), target: ref }).strict();
export const kinds = ["open", "resume", "close", "stop", "reset", "compact", "input", "response",
  "proposal", "denied", "dispatch", "error", "timeout", "result", "return", "file", "test_result",
  "measurement", "gap", "hub", "cancellation"] as const;
export const capture = z.object({
  native: id, position: integer.min(1).optional(), kind: z.enum(kinds), turn: id.optional(),
  step: id.optional(), action: id.optional(), call: id.optional(), parentCall: id.optional(), observed: integer.optional(),
  text: z.string().optional(), binary: z.string().optional(), fidelity: z.enum(["exact", "excerpt", "redacted"]).optional(),
  targets: z.array(resource).max(32).optional(), grounding: grounding.optional(),
  result: z.enum(["success", "failure", "unknown", "denied"]).optional(),
  measurement: measurement.optional(), through: integer.optional(), private: z.boolean().default(false),
  edges: z.array(edge).max(32).default([]), source: resource.optional(),
}).strict();
export type Capture = z.infer<typeof capture>;
export type Source = z.infer<typeof source>;
export type Edge = z.infer<typeof edge>;
export type Clause = z.infer<typeof tuple>;
export type Claim = z.infer<typeof claim>;
export interface Mapping { target: string; modules: string[]; revision: string }
export interface Fields {
  turn?: string; step?: string; action?: string; call?: string; parentCall?: string; observed?: number;
  result?: string; mappings?: Mapping[]; grounding?: z.infer<typeof grounding>; source?: string;
  measurement?: z.infer<typeof measurement>; claim?: Claim;
  supersedes?: string; review?: string; curated?: { module: string; source: Source; revision: string };
  gap?: number; reason?: string; scope?: string; run?: string; task?: string; epoch?: string;
  host?: string; child?: boolean; toolVersion?: string; validator?: string;
}
export interface Admitted {
  kind: string; fields: Fields; bytes?: Buffer; edges: Edge[];
  fidelity: "metadata" | "exact" | "excerpt" | "redacted";
  provenance: "agent" | "observer" | "executor" | "journal" | "maintainer";
  binary?: boolean;
}

export function scope(s: Session) {
  const b = s.binding;
  return { task: b.task, run: b.run, epoch: b.epoch, host: b.host, child: Boolean(b.child),
    toolVersion: b.toolVersion, validator: b.validator,
    scope: keyed(s.project.key, [b.task, b.run, b.snapshot, b.environment, b.toolVersion, b.validator]) };
}

// Only explicit, approved, plain representations may be archived. This veto
// catches common mistakes. It cannot authorize arbitrary unreviewed free text.
export function safeText(value: string) {
  // Reject non-printable control characters except tab and line endings.
  // oxlint-disable-next-line no-control-regex
  check(Buffer.from(value).toString("utf8") === value && !/(?:[\u0000-\u0008\u000B\u000C\u000E-\u001F]|[?&]\w+=|(?:\/\/[^\s/@]{1,1024}@)|(?:\b(?:authorization|password|passwd|token|apikey|api[_-]key|bearer|secret|cookie|credential|private[_ -]key|decision-wiki|tool_response|reasoning_content)\b)|(?:sk-|ghp_)[\w-]{10,}|(?:^|\s)\/(?:Users|home|private|etc)\/|\\u[0-9a-f]{4}|%[0-9a-f]{2}|data:[^,]{0,256};base64)/iu.test(value), "WITHHELD");
}

function resolveTargets(s: Session, targets: string[]): Mapping[] {
  if (targets.length === 0) return [];
  const config = ".claude/decision-wiki.json";
  const project = s.location;
  const root = existsSync(join(project.worktree, config)) ? project.worktree : project.root;
  const path = join(root, config);
  if (!existsSync(path)) return targets.map(target => ({ target, modules: [], revision: "unmapped" }));
  check(lstatSync(path).isFile());
  const { open } = require("../../plugins/unicomplex-impact/dist/wiki-engine.cjs");
  const wiki = open(project, root);
  const revision = keyed(s.project.key, [s.binding.treeRef, s.binding.snapshot, root, hash(readFileSync(path))]);
  return targets.map(target => ({ target, revision, modules: wiki.mapping(target).modules }));
}

export function admit(s: Session, proposal: Capture): Admitted {
  const b = s.binding;
  const input = proposal;
  const kind = input.kind;
  check(b.classes.includes(kind), "UNSUPPORTED");
  check(!input.grounding || kind === "proposal");
  check(kind !== "proposal" || input.action);
  check(!input.targets || kind === "proposal");
  check(!input.result || ["result", "test_result", "denied", "error"].includes(kind));
  check(kind !== "denied" || !input.result || input.result === "denied");
  check(kind !== "error" || !input.result || input.result === "failure");
  check(input.result !== "denied" || kind === "denied");
  check(!input.parentCall || (input.call && input.parentCall !== input.call));
  check(kind === "measurement" ? b.host === "executor" && input.measurement : !input.measurement);
  check(kind !== "hub" || b.host === "hub");
  check(input.through === undefined || (kind === "gap" && input.position && input.through >= input.position &&
    input.through - input.position < 10000));
  const fields: Fields = { ...scope(s), turn: input.turn, step: input.step, action: input.action,
    call: input.call, parentCall: input.parentCall, observed: input.observed,
    result: kind === "denied" ? "denied" : input.result, source: input.source,
    gap: kind === "gap" ? (input.through ?? input.position ?? 1) - (input.position ?? 1) + 1 : undefined };
  if (kind === "proposal") {
    fields.mappings = resolveTargets(s, input.targets ?? []);
    fields.grounding = input.grounding;
    checkGrounding(fields, input.grounding);
  }
  const event: Admitted = { kind, fields, edges: input.edges, fidelity: "metadata",
    provenance: b.host === "executor" ? "executor" : (kind === "hub" ? "journal" : "observer") };
  if (input.measurement) {
    check(b.permissions.includes("body"), "UNSUPPORTED");
    fields.measurement = input.measurement;
    check(!input.text && !input.binary);
    event.bytes = Buffer.from(JSON.stringify(tuple.parse({
      subject: input.measurement.subject, predicate: input.measurement.predicate,
      value: input.measurement.value, units: input.measurement.units,
    })));
  } else if (b.permissions.includes("body")) {
    check(input.text === undefined || input.binary === undefined);
    if (input.text !== undefined) {
      safeText(input.text);
      check(!/^\s*[[{]/.test(input.text) && !/^[a-z0-9+/]{40,}={0,2}$/i.test(input.text), "WITHHELD");
      event.bytes = Buffer.from(input.text);
    } else if (input.binary !== undefined) {
      check(b.host === "executor" && b.permissions.includes("binary"), "UNSUPPORTED");
      event.binary = true;
      event.bytes = Buffer.from(input.binary, "base64");
      check(input.binary === event.bytes.toString("base64"));
    }
  }
  if (event.bytes) {
    check(event.bytes.length <= 8 * 1024 * 1024, "LIMIT");
    event.fidelity = input.fidelity ?? "exact";
  }
  return event;
}

export function checkGrounding(fields: Fields, g: Fields["grounding"]) {
  if (g?.status === "cited") {
    for (const a of g.sources) check(!a.target || fields.mappings?.some(t => t.target === a.target));
  }
}

export const reports = {
  report: z.object({ statement: text, claim: claim.optional(), citations: z.array(citation).max(32).default([]) }).strict(),
  ground: z.object({ proposal: ref, grounding, supersedes: ref.optional() }).strict(),
  challenge: z.object({ claim: ref, reason: text, citations: z.array(citation).max(32).default([]) }).strict(),
  associate: z.object({ module: moduleName, revision: id, source, supersedes: ref.optional() }).strict(),
};
