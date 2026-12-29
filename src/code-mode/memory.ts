import type { SearchCatalog } from "./search-index.js";

// Per-client port, minted outside Code Mode. The callable API cannot supply
// paths, bearer tokens, host roles, or a second principal.
export interface MemoryPort {
  operations: readonly string[];
  request(op: string, params: Record<string, unknown>, requestId?: string): Promise<unknown>;
}
const descriptions: Record<string, string> = {
  capabilities: "Limits, approved audiences and negotiated operations.",
  describe: "Logical SQL relations and column units.",
  sessions: "List admitted sessions, including unassigned workers. Optional actor, host, task or run.",
  turns: "Session and optional first and last ordinals. Verbatim includes permitted bounded excerpts.",
  search: "Literal terms[] and optional session, scope, run, kinds[] or selection.",
  read: "Exact immutable ref with optional byte lo, hi and encoding text or base64.",
  neighbors: "Inspect links from ref. Optional direction in, out or both.",
  select: "Freeze an event filter as a short-lived selection.",
  query: "One restricted sql SELECT with positional bindings[].",
  state: "Rebuilt claims, entities, constraints, changes or unresolved leads.",
  suggest: "Experimental terms[] ranking within current scope. Raw order retained.",
  coverage: "Observable intervals, missing results and missing grounding.",
  report: "Append a report or working belief with evidence[], never a verified measurement.",
  ground: "Record grounding for proposal. Supply replaces when correcting a declaration.",
  challenge: "Question a claim with a reason and evidence[].",
  sources: "Find action sources by module or resource and optional revision or relation.",
  investigate: "Bounded programmatic reduction over terms[] and cited premises.",
  channel: "Open the affected task's exchange by ID.",
  inbox: "List current assignments and unanswered exchanges.",
  reply: "Answer an exchange. Include reply with the exact request ID to acknowledge it.",
  reference: "Declare task reliance on family, edition and property.",
  checkReferences: "Reconcile this task's pinned dependencies and unresolved reviews.",
  manifest: "Inspect a sealed run and dependency closure.",
  inspect: "Inspect one immutable edition.",
  compare: "Compare from and to editions.",
};
export const writes = new Set(["report", "ground", "challenge", "reply", "reference", "checkReferences"]);
export function agentOperations(operations: readonly string[]) {
  return operations.filter((name) => Object.hasOwn(descriptions, name));
}

export function includeMemory(catalog: SearchCatalog, port: MemoryPort) {
  catalog.operations.memory = Object.fromEntries(
    agentOperations(port.operations).map((name) => [
      name,
      {
        title: "Project memory " + name,
        category: "memory",
        sdkMethod: "tb.memory." + name,
        description:
          descriptions[name] +
          " Set audience to owner or project." +
          (writes.has(name) ? " Requires a stable requestId." : ""),
        inputSchema: {
          type: "object",
          properties: { audience: { enum: ["owner", "project"] }, requestId: { type: "string" } },
        },
      },
    ]),
  );
}

export function exposeMemory(port: MemoryPort, writing: () => void) {
  return Object.freeze(
    Object.fromEntries(
      agentOperations(port.operations).map((op) => [
        op,
        async (args: Record<string, unknown> = {}) => {
          const { requestId, ...params } = args;
          if (writes.has(op)) {
            if (typeof requestId !== "string" || !requestId.length)
              throw new Error("A stable memory requestId is required.");
            writing();
          }
          return port.request(op, params, typeof requestId === "string" ? requestId : undefined);
        },
      ]),
    ),
  );
}
