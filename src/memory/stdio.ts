import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createMcpServer } from "../server-factory.js";
import { bindClient } from "./client.js";
import { transact, uid } from "./authority.js";
import { capabilities } from "./service.js";
import { channel } from "./channel.js";
import { registry } from "./registry.js";

/** One trusted launcher and one principal per process. The HTTP server is
 * never granted access from a global environment variable. */
export async function serve(file: string, mode: "mcp" | "code-mode") {
  const adapter = bindClient(file);
  if (mode === "code-mode") {
    const runtime = await createMcpServer({ memory: adapter, config: { disableThoughtLogging: true } });
    await runtime.connect(new StdioServerTransport());
    return;
  }
  const server = new McpServer({ name: "unicomplex-memory", version: "1.0.0" });
  const caps = transact(file, undefined, capabilities);
  const register = (
    name: string,
    description: string,
    write: boolean,
    call: (args: Record<string, unknown>) => unknown,
  ) => {
    server.registerTool(
      name,
      {
        description,
        inputSchema: z
          .object({
            requestId: write ? z.string() : z.string().optional(),
            view: z.string().optional(),
            params: z.record(z.unknown()).default({}),
          })
          .strict(),
        annotations: { readOnlyHint: !write, destructiveHint: false, openWorldHint: false },
      },
      ({ requestId, view, params }) => {
        const result = call({ ...params, requestId: requestId ?? uid(), view });
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      },
    );
  };
  for (const [op, detail] of Object.entries(adapter.methods))
    register(
      "memory_" + op,
      detail.description +
        " Place operation fields in params. Pass audience in params. Pass requestId and view at top level.",
      detail.mutation,
      (p) => adapter.call(op, p),
    );
  if (caps.task && caps.operations.includes("state")) {
    for (const audience of caps.audiences)
      for (const section of ["claims", "entities", "constraints", "unresolved", "changes"]) {
        const uri = "ucmem://local/" + audience + "/task/" + caps.task + "/" + section;
        server.registerResource(audience + "_" + section, uri, { mimeType: "application/json" }, () => ({
          contents: [
            {
              uri,
              mimeType: "application/json",
              text: JSON.stringify(adapter.call("state", { audience, section })),
            },
          ],
        }));
      }
  }
  if (caps.roles.includes("coordinate")) {
    for (const op of ["post", "thread"] as const)
      register(
        "channel_" + op,
        "Use task and generation. Link a reply to its parent message. Receipt never acknowledges a Hub impact.",
        op === "post",
        ({ requestId, view, ...params }) => channel(file, op, params, String(requestId)),
      );
    for (const op of [
      "status",
      "checkReferences",
      "contact",
      "review",
      "xref",
      "compare",
      "inspect",
      "previewImpact",
    ])
      register(
        "xref_" + op,
        "Use the live project registry. Keep edition adoption and acceptance independent.",
        !["status", "compare", "inspect", "previewImpact"].includes(op),
        ({ requestId, view, ...params }) => registry(file, op, params, String(requestId)),
      );
  }
  await server.connect(new StdioServerTransport());
}
