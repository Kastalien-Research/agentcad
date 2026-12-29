import { z } from "zod";
import { access, type Context, check, key, reason, uid } from "./trust.js";
import { coordinate, operations } from "./registry.js";
import { allowed, history, permissions } from "./history.js";
import type { ExecuteToolDeps } from "../code-mode/index.js";

export const version = "uc.memory/1";
export const request = z
  .object({
    schema: z.literal(version),
    requestId: key,
    op: key,
    params: z.record(z.unknown()).default({}),
    audience: z.enum(["private", "project"]).default("private"),
  })
  .strict();

const docs: Record<string, string> = {
  capabilities: "Current grants, operation list and limits.",
  sessions: "List authorized streams including unassigned sessions by actor, task, run or interval.",
  turns:
    "Read a session's turn window. Supply session, optional first and last source ordinals, selection and verbatim.",
  search: "Literal FTS search. Supply terms as a list of words, optional session, kinds, task and run.",
  select: "Freeze a filtered event selection for a short-lived query.",
  investigate:
    "Follow up to four roots in a frozen selection to matching measurements. Supply selection, roots, subject, predicate, optional unit and depth.",
  read: "Open an exact reference. Supply ref and optional byte offsets lo and hi. Use base64 (default) for arbitrary spans or text for complete UTF-8 graphemes.",
  neighbors: "Follow an event's causal links. Supply ref and optional direction.",
  query: "Read a bounded SQL projection. Supply sql and positional bindings.",
  describe: "Inspect the available SQL tables, columns and limitations.",
  sources: "Find exact action sources in either direction. Supply module or resource, optional revision.",
  coverage: "Describe known gaps and unreported declarations.",
  report: "Report a statement, optional links or a claim with evidence, terms and a falsifier.",
  challenge: "Question a claim. Supply claim ref, reason and citations. This cannot grant authority.",
  ground: "Record an action and grounding. Supply replaces for a correction.",
  state: "Read the current claims, entities, changes, constraints or unresolved view.",
  suggest: "Experimental evidence and tool cards for terms and a catalog version. Defaults to raw order.",
  packet: "Build a bounded optional packet for a contextEpoch. No automatic delivery.",
  rankModules: "Experimental topic ranking against a frozen module size and tag census.",
  reviewPoll: "Read pending questions, producer outreach and replies. Reading does not acknowledge.",
  reviewOpen: "Ask a question in an affected channel. Use followUp for the same request.",
  reviewReply: "Reply to a specific request with message and optional new question. Receipt stops reminders.",
  reviewChannel: "Inspect an exchange and its ordered channel posts.",
  reviewDepend: "Register your task's reliance or an opened reference.",
  reviewReview: "Record a substantive review separately from message receipt.",
  reviewCheckReferences: "Check current source, loaded and available editions and outstanding changes.",
  reviewInspect: "Inspect a sealed manifest by run ID.",
  reviewCompare: "Compare exact editions using from and to.",
  reviewPreviewImpact: "Preview affected work and owners for a material delta.",
  reviewResolve: "Resolve pinned roots for a task without adopting a run.",
};
const reviewName = (name: string) => "review" + name[0].toUpperCase() + name.slice(1);
const review = new Map(Object.keys(operations).map((name) => [reviewName(name), name]));

export function catalog(ctx: Context, agent: boolean) {
  const ops: Record<string, { write: boolean; description: string }> = {
    capabilities: { write: false, description: docs.capabilities },
  };
  if (agent) check(ctx.grant.destination === "model", "UNAUTHENTICATED");
  for (const [name, role] of permissions) {
    if (!allowed(ctx, name) || (agent && !["read", "report"].includes(role))) continue;
    ops[name] = { write: role !== "read", description: docs[name] ?? name };
  }
  if (ctx.policy.features.includes("coordination"))
    for (const [name, method] of review) {
      const operation = operations[method];
      if (!ctx.grant.roles.includes(operation.role) || (agent && !Object.hasOwn(docs, name))) continue;
      ops[name] = { write: operation.write, description: docs[name] ?? name };
    }
  return ops;
}
export function call(profile: string, raw: unknown, agent = false, now: () => number = Date.now) {
  const req = request.parse(raw);
  const { op, params, requestId, audience } = req;
  return access(
    profile,
    (ctx) => {
      const visible = catalog(ctx, agent);
      check(Object.hasOwn(visible, op), "UNSUPPORTED");
      const header = { schema: version, requestId };
      if (op === "capabilities") {
        z.object({}).strict().parse(params);
        return {
          ...header,
          operations: visible,
          audiences: ctx.grant.audiences,
          approvedBodies: ctx.grant.classes.filter((c) => ctx.policy.classes.includes(c)),
          host: {
            name: ctx.grant.host,
            version: ctx.grant.version,
            coverage: "bound observations only",
            omissions: ["unobserved workers", "private reasoning", "model comprehension"],
          },
          limits: { page: 50, readBytes: 65536, sqlBytes: 4096, events: 2000, viewMs: 60000 },
          automaticInjection: false,
          providers: false,
        };
      }
      const method = review.get(op);
      const value = method
        ? coordinate(ctx, method, params, requestId)
        : history(ctx, audience, op, params, requestId);
      if (!method && permissions.get(op) === "read") return { ...header, ...(value as Record<string, unknown>) };
      return { ...header, receipt: value };
    },
    now
  );
}

export function adapter(profile: string): NonNullable<ExecuteToolDeps["memory"]> {
  return {
    operations: access(profile, (ctx) => catalog(ctx, true)),
    async call(op, args) {
      try {
        const { audience, requestId, ...params } = z
          .object({ audience: z.enum(["private", "project"]).optional(), requestId: key.optional() })
          .passthrough()
          .parse(args);
        const available = access(profile, (ctx) => catalog(ctx, true));
        check(Object.hasOwn(available, op), "UNSUPPORTED");
        if (available[op].write) check(requestId);
        return call(profile, { schema: version, op, requestId: requestId ?? uid(), audience, params }, true);
      } catch (error) {
        throw new Error(reason(error));
      }
    },
  };
}
