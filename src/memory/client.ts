import { Fault, id, requireThat, transact, uid } from "./authority.js";
import { capabilities, mutations, protocol, request } from "./service.js";
import type { MemoryAdapter } from "../code-mode/sdk-types.js";

export const descriptions: Record<string, string> = {
  capabilities: "List the negotiated memory operations, limits and audience grants.",
  describe: "Describe a logical SQL relation. Pass {table}.",
  sessions:
    "List admitted sessions across agents and worktrees. Optional actor, task, run, after, before and limit.",
  turns: "Read an ordered session window. Pass {session,first?,last?,verbatim?}.",
  coverage: "Report observable coverage, absent grounding and incomplete attempts.",
  search:
    "Search permitted events with literal FTS terms. Pass {terms:string[],kinds?,session?,task?,run?,limit?}.",
  read: "Read an exact event range. Pass {ref,lo?,hi?,encoding?:text|base64}. Default base64. Use short ranges in Code Mode.",
  neighbors: "Follow causal or nearby references. Pass {ref,direction?,relation?,nearby?}.",
  select: "Freeze a short-lived filtered set of event references.",
  query: "Bounded SELECT over approved tables. Pass {sql,bindings,selection?}. Bind values with ?.",
  sources: "Follow direct source links. Pass {module} or {resource} with optional revision and relation.",
  state:
    "Read cited, revisable task state. Pass {section:claims|entities|constraints|unresolved|changes|conflicts}.",
  suggest:
    "Optional experimental cards, raw by default. Pass {terms,catalog?,tool?,ref?,strategy?,selected?}. Never authorizes execution.",
  investigate: "Partition a bounded literal search programmatically and reopen exact spans. Pass {terms}.",
  rankModules: "Experimental module scoring on an approved fixed mapping and measured line counts.",
  report: "Append an attributed claim, report, entity or curated link with a requestId. Never a measurement.",
  challenge: "Question a scoped claim. Provide requestId, target, reason and evidence.",
  ground: "Declare grounding for a proposal. Provide requestId, action, grounding and optional supersedes.",
};
export function bindClient(file: string): MemoryAdapter {
  const caps = transact(file, undefined, (ctx) => {
    requireThat(ctx.grant.destination === "model" && ctx.policy.models, "UNAUTHORIZED");
    return capabilities(ctx);
  });
  const methods = caps.operations.filter((op) => Object.hasOwn(descriptions, op));
  return {
    methods: Object.fromEntries(
      methods.map((name) => [name, { description: descriptions[name], mutation: mutations.includes(name) }]),
    ),
    call(op, input) {
      requireThat(methods.includes(op), "UNSUPPORTED");
      const { requestId, view, ...params } = input;
      if (mutations.includes(op) && !id.safeParse(requestId).success) throw new Fault("INVALID");
      return request(file, { schema: protocol, op, requestId: requestId ?? uid(), params, view });
    },
  };
}
