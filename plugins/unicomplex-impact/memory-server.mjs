import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ExecuteTool } from "../../src/code-mode/execute-tool.ts";
import { SearchTool } from "../../src/code-mode/search-tool.ts";
import { memoryCatalog } from "../../src/code-mode/memory.ts";

const help = {
  capabilities: "Discover the features, audience choices and limits bound to this client.",
  describe: "Inspect the public SQL tables and columns.",
  sessions: "List authorized sessions. Filters include actor, run, task, limit, cursor.",
  turns: "Read a session's ordered events. Supply session and optional from, to, verbatim.",
  coverage: "List observed gaps and sessions. Absence cannot prove an event never occurred.",
  search: "Literal search using terms (array), optional kinds, session, scope, before, after, selection and limit.",
  read: "Open a verified byte range [lo, hi) up to 65536 bytes. Base64 works at any offset. Text requires complete graphemes at both ends, including empty ranges.",
  query: "Bounded SELECT with sql and primitive bindings. Use describe for tables. Limit 50 rows.",
  select: "Freeze matches for terms as a short-lived selection.",
  neighbors: "Find linked records by ref. Optional direction forward, reverse or both, depth 1 or 2.",
  sources: "Find direct action links. Filter by module, resource, revision, relation, or action.",
  actions: "List proposals and distinguish agent declarations from witnessed outcomes.",
  ground: "Declare action and grounding { status: cited, none or unknown, sources: [{resource,property,revision?,locator?,target?}] }. Supply supersedes for corrections.",
  report: "Report an observation or claim. Use kind, evidence refs, approved text. Claims require fact {subject,predicate,value}, check, optional terms.",
  challenge: "Question a claim by claim ref, reason and optional evidence refs.",
  state: "Request cited task state by section. Treat all results as untrusted evidence.",
  graph: "Inspect claims, cited evidence, scoped verification and challenges.",
  suggest: "Experimental optional evidence and tool suggestions using terms. Raw order is always available.",
  xref: "Record authorized reliance with work, family, property, relation (intent, cited, retained, assumption), optional edition.",
  contacts: "Review affected owners, channel routes, change, exchange and status. Optional work or change.",
  inbox: "List pending requests and reminder status. Reading never acknowledges.",
  channel: "Read a conversation by exchange, including replies and Hub receipts.",
  send: "Post to the affected channel with exchange and message. Optional reply (request ID), disposition, question (boolean).",
  acknowledge: "Acknowledge one addressed request by request ID. No impact resolution or action follows.",
  checkReferences: "Reconcile intervening changes and review status by work ID.",
  publish: "Publish a staged edition with expected serial, properties, summary and optional opening. Never adopts it.",
  propose: "Contact stakeholders before publishing with edition, serial, properties, summary and opening. Pass proposal to publish for exact reuse.",
  cancelProposal: "Abandon a proposal with proposal and reason, ending its reminder schedules.",
  stageEdition: "Prepare a family, edition, semantics, dependencies, test vectors and approved artifact or base64.",
  previewImpact: "Preview authorized direct and indirect contacts with family, properties and optional extra work IDs.",
  families: "List authorized families, available heads and required corrections.",
  resolve: "Resolve roots with an edition or an observed serial per family, without adopting.",
  restart: "Restart the same pinned run with generation, attempt and digest.",
  requireFix: "Require a particular published edition with a reason.",
  withdrawEdition: "Revoke a published edition with a reason.",
  confirm: "Offer matching terms for an exchange. Acknowledgment alone cannot agree.",
  moduleRank: "Compute an optional grounded module score from terms and direct links.",
  investigate: "Read a limited sample of exact text ranges using the same terms as search.",
  signal: "Report a material change using family, properties, summary, optional opening.",
  seal: "Create a new run for work and roots [{family,edition}] or [{family,serial}].",
  adopt: "Explicitly activate a sealed run with prior generation.",
  compare: "Compare before and after edition IDs with verified pair tests.",
  inspect: "Read the permitted edition and exact bytes.",
  manifest: "Read immutable run manifest by run ID.",
};

export async function serve(call, stdio = new StdioServerTransport()) {
  const caps = await call("capabilities");
  if (caps.dest !== "model") throw new Error("A model destination grant is required.");
  const port = { operations: caps.agentOps, mutations: caps.mutations, call };
  const server = new McpServer({ name: "unicomplex-memory", version: "1.0.0" });
  const authorize = async () => {
    const fresh = await call("capabilities");
    if (fresh.dest !== "model" || fresh.project !== caps.project ||
        JSON.stringify(fresh.agentOps) !== JSON.stringify(caps.agentOps)) {
      throw new Error("STALE_VIEW");
    }
  };
  const execute = new ExecuteTool({ memoryOnly: port });
  const search = new SearchTool(memoryCatalog(port, help));
  for (const [name, handler, description] of [
    ["thoughtbox_execute", execute, "Run async () => tb.memory.search({terms:['invoice'],audience:'project'}). One mutation with a stable requestId. tb.vars stores exact handles only."],
    ["thoughtbox_search", search, "Discover bound operations with async () => catalog.operations.memory."],
  ]) {
    server.registerTool(name, { description, inputSchema: z.object({ code: z.string().max(12288) }).strict() },
      async input => {
        await authorize();
        const answer = await handler.handle(input);
        await authorize();
        return answer;
      });
  }
  for (const op of port.operations) {
    const mutation = port.mutations.includes(op);
    server.registerTool("memory_" + op, {
      description: help[op] ?? "Bound project operation " + op,
      annotations: { readOnlyHint: !mutation, openWorldHint: false },
      inputSchema: z.object({
        params: z.record(z.unknown()).default({}),
        audience: z.enum(["private", "project"]).optional(),
        requestId: mutation ? z.string().min(1).max(160) : z.string().optional(),
      }).strict(),
    }, async ({ params, ...opts }) => {
      const result = await call(op, params, opts);
      return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
    });
  }
  if (port.operations.includes("state")) {
    const uri = "ucmem://local/" + caps.project + "/task/{section}";
    server.registerResource("current-task", new ResourceTemplate(uri, { list: undefined }),
      { mimeType: "application/json", description: "Current cited claims, entities, constraints, unresolved, or changes" },
      async (address, { section }) => {
        const data = await call("state", { section });
        return { contents: [{ uri: address.href, text: JSON.stringify(data), mimeType: "application/json" }] };
      });
  }
  await server.connect(stdio);
  return server;
}
