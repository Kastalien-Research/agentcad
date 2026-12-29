import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

export async function serve(port, task) {
  const server = new McpServer({ name: "unicomplex-memory", version: "1.0.0" });
  for (const [name, op] of Object.entries(port.catalog)) {
    server.registerTool("memory_" + name, {
      description: op.description,
      inputSchema: z.object({ params: z.record(z.unknown()).optional() }).strict(),
      annotations: { readOnlyHint: op.readOnly, openWorldHint: false },
    }, ({ params }) => {
      const value = port.call(name, params ?? {});
      return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
    });
  }
  if (port.catalog.state && task) {
    for (const name of ["claims", "constraints", "entities", "unresolved", "changes"]) {
      const uri = "ucmem://local/task/" + encodeURIComponent(task) + "/" + name;
      server.registerResource(name, uri, { mimeType: "application/json" }, () => ({
        contents: [{ uri, mimeType: "application/json", text: JSON.stringify(port.call("state", { name })) }],
      }));
    }
  }
  await server.connect(new StdioServerTransport());
}
