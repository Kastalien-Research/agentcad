import { McpServer, ProtocolError, createMcpHandler, type ServerContext } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import type { Request, Response } from "express";
import { z } from "zod/v4";
import { EXECUTE_TOOL, SEARCH_TOOL } from "../code-mode/index.js";
import { createCodeModeRuntime, SERVER_VERSION, UNICOMPLEX_INSTRUCTIONS, type CreateMcpServerArgs } from "../server-factory.js";
import { EVENTS_EXTENSION, handoffDescriptor, impactDescriptor, pollImpacts, pollSchema, type EventBackend } from "./impact-events.js";
import { impactHandoff, impactResource, SKILLS_EXTENSION, skillList, skillResult } from "../resources/impact-handoff.js";

// The existing tools use Zod 3. Supply its validator and the same JSON Schema
// the legacy SDK publishes to the modern SDK's Standard Schema interface.
const tools = ([["searchTool", SEARCH_TOOL], ["executeTool", EXECUTE_TOOL]] as const).map(([key, definition]) => {
  const json = toJsonSchemaCompat(definition.inputSchema);
  const inputSchema = { "~standard": {
    ...definition.inputSchema["~standard"],
    jsonSchema: { input: () => json, output: () => json },
  } };
  return { key, definition, inputSchema };
});

export function createModernMcp(createArgs: () => CreateMcpServerArgs, backend?: EventBackend) {
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "unicomplex", version: SERVER_VERSION }, {
      instructions: UNICOMPLEX_INSTRUCTIONS,
      capabilities: { extensions: { [EVENTS_EXTENSION]: {}, [SKILLS_EXTENSION]: {} } },
    });
    server.registerResource(impactHandoff.frontmatter.name, impactHandoff.uri, {
      description: impactHandoff.frontmatter.description,
      mimeType: impactResource.mimeType,
    }, async () => ({ contents: [impactResource] }));
    server.server.setRequestHandler("skills/list", { params: z.object({}) }, async () => skillList);
    server.server.setRequestHandler("skills/get", {
      params: z.object({ uri: z.literal(impactHandoff.uri) }),
    }, async () => skillResult);

    // The SDK constructs a server per modern request. Only tools/call needs
    // storage. Mutable Code Mode variables are never shared between clients.
    async function call(tool: "searchTool" | "executeTool", code: string, ctx: ServerContext) {
      const record = process.env.HUB_TRACE_DISPATCH === "1"
        ? (method: string, args: Record<string, unknown>, result: unknown) =>
          console.error(JSON.stringify({ kind: "hub-dispatch", requestId: ctx.mcpReq.id, method, args, result }))
        : undefined;
      const runtime = await createCodeModeRuntime(createArgs(), record);
      await runtime.resolveProject();
      return runtime[tool].handle({ code });
    }
    for (const { key, definition, inputSchema } of tools) {
      server.registerTool(definition.name, {
        description: definition.description,
        annotations: definition.annotations,
        inputSchema,
      }, (input, ctx) => call(key, input.code, ctx));
    }
    server.server.setRequestHandler("events/list", { params: z.object({}) }, async () => ({
      events: [impactDescriptor, handoffDescriptor],
    }));
    server.server.setRequestHandler("events/poll", { params: pollSchema }, async params => {
      try {
        return await pollImpacts(backend, params);
      } catch (error) {
        if (error instanceof ProtocolError) throw error;
        throw new ProtocolError(-32603, "Unable to read the celld workspace journal", { retryable: true });
      }
    });
    return server;
  }, { legacy: "reject", responseMode: "json" });

  const serve = toNodeHandler(handler);
  return {
    async handle(req: Request, res: Response) {
      // MCP core validates its own mirrored headers. The Events extension
      // separately requires Mcp-Name on events/poll.
      const rpc = req.body;
      if (rpc?.method === "events/poll" && typeof rpc.params?.name === "string") {
        const name = rpc.params.name;
        const header = req.get("Mcp-Name");
        if (header !== name && header !== "=?base64?" + Buffer.from(name).toString("base64") + "?=") {
          res.status(400).json({ jsonrpc: "2.0", id: rpc.id ?? null, error: { code: -32020, message: "Mcp-Name mismatch" } });
          return;
        }
      }
      await serve(req, res, req.body);
    },
    close: () => handler.close(),
  };
}
