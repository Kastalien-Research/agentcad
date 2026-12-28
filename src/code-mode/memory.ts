/**
 * A transport may supply an already negotiated binding. Never infer one from
 * Hub membership or arguments. A disconnected transport has no namespace.
 */
export interface MemoryBinding {
  operations: readonly string[];
  call(operation: string, params: Record<string, unknown>, requestId?: string): Promise<unknown>;
}

const operations: Record<string, string> = {
  sessions: "List visible sessions and coverage, including unassigned work.",
  search: "Search literal terms. Return citations with exact byte ranges.",
  turns: "Inspect one session and a bounded turn window.",
  read: "Read a retained ref at optional byte bounds lo and hi, in text or base64.",
  describe: "Inspect the permitted SQL schema.",
  query: "Run a bounded SELECT with positional bindings.",
  neighbors: "Follow authorized links to and from ref.",
  select: "Freeze an authorized set of citations.",
  coverage: "Inspect known gaps and observation limits.",
  sources: "Find resource links by module or module links by resource.",
  topics: "Inspect optional topic ranking in an approved frozen sample.",
  investigate: "Reduce matching executor observations by scope and source under a shared read budget.",
  state: "Inspect current claims, conflicts and required evidence.",
  suggest: "Inspect optional evidence and tool discovery results.",
  report: "Report a provisional claim with evidence and a falsifier. Supply requestId.",
  challenge: "Question a claim by prior ref. Supply requestId.",
  ground: "Append an action declaration or correction. Supply requestId.",
  inbox: "List unanswered requests and reviews.",
  channel: "Read a scoped exchange, pings and Hub IDs.",
  send: "Post text in an exchange or answer a request with replyTo.",
  acknowledge: "Acknowledge one request. Keep impact disposition separate.",
  review: "Record an assigned review disposition.",
  depend: "Register a dependency of assigned work.",
  checkReferences: "Fetch changes and advance checked positions.",
  resolve: "Resolve root family or edition selectors.",
  compare: "Compare edition descriptors and dependencies.",
  resume: "Inspect a run's immutable manifest and current published heads.",
  previewImpact: "Preview authorized dependency matches.",
  reportChange: "Report a change with an optional direct opening.",
  propose: "Discuss a staged edition before publication.",
};
const mutations = new Set([
  "ground",
  "report",
  "challenge",
  "send",
  "acknowledge",
  "review",
  "depend",
  "checkReferences",
  "reportChange",
  "propose",
]);
export function memoryCatalog(binding: MemoryBinding) {
  return Object.fromEntries(
    binding.operations
      .filter((name) => Object.hasOwn(operations, name))
      .map((name) => [
        name,
        {
          title: name,
          description: operations[name],
          sdkMethod: "tb.memory." + name,
          category: mutations.has(name) ? "report" : "read",
        },
      ]),
  );
}

export function memorySdk(binding: MemoryBinding, reserve: () => void) {
  return Object.freeze(
    Object.fromEntries(
      Object.keys(memoryCatalog(binding)).map((name) => [
        name,
        async (input: Record<string, unknown> = {}) => {
          const { requestId, ...params } = input;
          // Keep an exact page smaller than the host's result limit. Never return
          // a truncated JSON string purporting to be evidence.
          if (name === "read") params.maxBytes = Math.min(Number(params.maxBytes ?? 8192), 8192);
          if (mutations.has(name)) {
            if (typeof requestId !== "string" || !requestId.length) throw new Error("A requestId is required.");
            reserve();
          }
          const result = await binding.call(name, params, typeof requestId === "string" ? requestId : undefined);
          if (name === "read" && JSON.stringify(result).length > 23_000) {
            throw new Error("LIMIT. Request a smaller exact range.");
          }
          return result;
        },
      ]),
    ),
  );
}
