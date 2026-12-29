import { invoke, request } from "./memory.mjs";

// These and only these operations may be exposed to agents. Capability
// discovery intersects the static list with a live, destination-bound grant.
const tools = {
  capabilities: "Negotiate available agent operations, limits and adapter coverage.",
  sessions: "List admitted sessions, including unassigned workers.",
  turns: "Read one session's turn window and incomplete-call markers.",
  search: "Find literal terms in authorized project history with exact byte citations.",
  read: "Read an exact citation. Supply half-open byte offsets and text or base64 encoding.",
  query: "Run a bounded SELECT with positional parameters on the authorized window.",
  describe: "Describe logical history relations and columns.",
  sources: "Find action citations by exact resource family or versioned module reference.",
  neighbors: "Find related and adjacent events.",
  investigate: "Audit a claim's evidence recursively within an explicit byte, depth and node budget.",
  select: "Freeze a bounded selection of event references.",
  coverage: "Inspect open sessions, missing declarations and known omissions.",
  state: "Inspect a revisable, cited task view.",
  suggest: "Inspect optional evidence and tool suggestions without dispatching.",
  topics: "Compare module relevance in one frozen authorized dictionary.",
  report: "Record an attributed claim or observation.",
  challenge: "Raise a reasoned challenge to a prior claim.",
  ground: "Record a declaration for a logical action.",
  inbox: "Read unanswered directed requests and reminder IDs.",
  outstanding: "List open review exchanges.",
  channel: "Read the affected task's channel.",
  contact: "Start or follow up on a task review.",
  reply: "Reply to the addressed request. A reply stops reminders.",
  proposeTerms: "Propose exact terms for disposition in the affected channel.",
  acceptTerms: "Confirm a specific proposal. Work and verification remain separate.",
  reportResult: "Report a result for an agreed responsibility with an evidence locator.",
  xref: "Declare reliance on an independently governed input.",
  previewImpact: "Preview visible affected work before publication.",
  checkReferences: "Compare retained dependencies against the registry.",
  compare: "Compare two edition descriptors without adoption.",
  inspect: "Inspect an immutable published edition.",
  manifest: "Read sealed dependencies and the current workstream pointer.",
};
const changes = new Set(["report", "challenge", "ground", "contact", "reply", "xref", "checkReferences",
  "proposeTerms", "acceptTerms", "reportResult"]);

export function memoryClient(cwd, key) {
  const capabilities = () => {
    if (!key) return [];
    const response = invoke(cwd, key, request("capabilities", {major:1})).items[0];
    if (response.destination !== "model") return [];
    return response.operations.filter(name => Object.hasOwn(tools, name));
  };
  const operations = capabilities().map(name => ({ name, description: tools[name], mutation: changes.has(name) }));
  return {
    operations,
    call(name, input = {}) {
      if (!capabilities().includes(name)) throw Error("UNSUPPORTED");
      const { requestId, view, ...params } = input;
      if (changes.has(name) && !requestId) throw Error("INVALID");
      const result = invoke(cwd, key, { ...request(name, params, requestId), view });
      if (name === "capabilities") {
        result.items[0].operations = result.items[0].operations.filter(op => Object.hasOwn(tools, op));
      }
      return result;
    },
  };
}
