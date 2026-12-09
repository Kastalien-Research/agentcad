// Component-level diagnostic against the unmodified event routes in Inspector v3.28.0.
// The test host supplies the disposable connection that a signed-in project would own.
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { MCPClientManager } from "@mcpjam/sdk";
import { createLocalEventsRouter } from "./source/mcpjam-inspector/server/routes/mcp/events.ts";

const manager = new MCPClientManager();
await manager.connectToServer("agentcad", {
  url: "http://127.0.0.1:1731/mcp/modern", mcpProtocolVersion: "2026-07-28",
});
const app = new Hono();
app.use("*", async (context, next) => {
  context.mcpClientManager = manager;
  await next();
});
app.get("/", c => c.html("<html><body>Local Inspector event-router fixture</body></html>"));
app.route("/api/mcp/events", createLocalEventsRouter());
serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 16274 });
