import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const moduleName = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const decisionId = z.string().regex(/^D-\d{4}$/);
const read = { readOnlyHint: true, openWorldHint: false };
const edit = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

export async function serve(openWiki) {
  const server = new McpServer({ name: "unicomplex-wiki", version: "0.4.0" });
  function tool(name, description, schema, annotations, run) {
    server.registerTool(name, { description, inputSchema: z.object(schema).strict(), annotations }, input => {
      // Reopen on each call to see other agents' changes. Only the client
      // working directory can select a project.
      const wiki = openWiki();
      if (!wiki) throw new Error("This project has no active Unicomplex decision wiki.");
      const value = run(wiki, input);
      return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
    });
  }
  if (!openWiki()) {
    server.server.registerCapabilities({ tools: {} });
    server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
  } else {
    tool("list_modules", "List this project's decision modules, code globs and Unicomplex contract references.",
      {}, read, wiki => ({ modules: wiki.list() }));
    tool("read_module", "Read a module's current decisions, rationales, reversal conditions and introduction.",
      { module: moduleName }, read, (wiki, input) => wiki.read(input.module));
    tool("read_decision", "Read a complete decision by ID, including evidence, alternatives and supersession history.",
      { id: decisionId }, read, (wiki, input) => wiki.decision(input.id));
    tool("record_decision", "Append an authorized decision to the project wiki. Use supersedes for a replacement. Return its ID and contract references for recordWorkChange.", {
      modules: z.array(z.union([moduleName, z.literal("*")])).min(1).describe("Use * alone for a global decision."),
      statement: z.string().min(1),
      rationale: z.string().min(1),
      reversal: z.string().describe("Conditions for reversing the decision. Use an empty string if none were established."),
      alternatives: z.string().optional(),
      evidence: z.string().optional(),
      supersedes: decisionId.optional(),
      provisional: z.boolean().optional(),
    }, edit, (wiki, input) => wiki.record(input));
    tool("update_preamble", "Replace only the curated introduction on a module page. Supply the revision returned by read_module.", {
      module: moduleName,
      revision: z.string(),
      preamble: z.string(),
    }, { ...edit, destructiveHint: true }, (wiki, input) => wiki.curate(input));
  }
  await server.connect(new StdioServerTransport());
}
