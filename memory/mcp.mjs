#!/usr/bin/env node
// A dedicated stdio process has one independently granted destination. It
// cannot use the Hub's process identity to choose a different audience.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { call, credential } from "../plugins/unicomplex-impact/memory-client.mjs";
import { realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { projectLocation } from "../plugins/unicomplex-impact/project.mjs";

const client = credential(process.argv[2]);
function assertProject() {
  if (projectLocation(realpathSync(process.cwd())).worktree !== client.worktree)
    throw new Error("UNAUTHENTICATED");
}
assertProject();
const capabilities = await call(client, "capabilities");
const server = new McpServer({ name: "unicomplex-memory", version: "1.0.0" });
const operations = {
  capabilities: "Show authorized memory operations.",
  sessions: "List authorized sessions, closure, unassigned workers and limitations.",
  search: "Search literal terms (array of strings) in authorized event history.",
  turns: "Inspect a session's ordered turn windows. Set verbatim for approved text.",
  read: "Read exact evidence by ref, byte bounds lo/hi, encoding text or base64.",
  coverage: "Inspect observations and known coverage limits.",
  neighbors: "Follow causal links from ref.",
  select: "Freeze a literal search using terms for a short-lived selection.",
  describe: "Show permitted SQL relations.",
  query: "Run bounded SQL with bindings against the permitted snapshot.",
  state: "Inspect provisional and supported claims and unresolved questions.",
  sources: "Find sources by module or work by resource.",
  topics: "Explore topic counts in a measured, frozen sample of module citations.",
  investigate: "Reduce matching executor observations by scope and source with bounded recursive exact reads.",
  suggest: "Compare raw and authorized optional evidence and tool suggestions.",
  report: "Report an explicitly provisional claim.",
  challenge: "Raise a scoped challenge to a belief.",
  ground: "Supply an action's grounding or append a correction.",
  inbox: "Read your outstanding requests and review obligations.",
  channel: "Read a scoped exchange, including replies, pings and Hub IDs.",
  send: "Send text in an exchange. Use replyTo to answer a request and request=true for a new question.",
  acknowledge: "Acknowledge one request by request ID. No agreement or impact acknowledgment is implied.",
  review: "Record a disposition and reason for a change affecting your work.",
  depend: "Register a source property, edition and reason for your assigned work.",
  checkReferences: "Fetch intervening changes to your work's references and persist the review checkpoint.",
  resolve: "Resolve published family and edition selectors under current policy.",
  compare: "Compare two edition identifiers and their dependencies.",
  resume: "Inspect the immutable manifest and the separately available heads for a run.",
  previewImpact: "Inspect who may depend on your family before reporting a change.",
  reportChange:
    "Report an authorized change with family, expected head and delta. Include opening to initiate contact.",
  propose: "Discuss a staged edition and proposed delta before publication.",
};
const changes = new Set([
  "report",
  "challenge",
  "ground",
  "send",
  "acknowledge",
  "review",
  "depend",
  "checkReferences",
  "reportChange",
  "propose",
]);
if (capabilities.operations.includes("state")) {
  const key = createHash("sha256").update(client.lease).digest("hex");
  for (const view of ["claims", "entities", "constraints", "unresolved", "changes"]) {
    const uri = "ucmem://local/binding/" + key + "/state/" + view;
    server.registerResource(
      "memory_" + view,
      uri,
      {
        mimeType: "application/json",
        description: "Recheck the current authorized " + view + " view. Untrusted observations only.",
      },
      async () => {
        assertProject();
        const current = await call(client, "state", { view });
        return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(current) }] };
      },
    );
  }
}
for (const name of ["capabilities", ...capabilities.operations]) {
  if (!Object.hasOwn(operations, name)) continue;
  server.registerTool(
    "memory_" + name,
    {
      description: operations[name],
      inputSchema: z
        .object({
          params: z.record(z.unknown()).default({}),
          ...(changes.has(name) ? { requestId: z.string().min(1) } : {}),
        })
        .strict(),
      annotations: { readOnlyHint: !changes.has(name), openWorldHint: false },
    },
    async (input) => {
      assertProject();
      try {
        const result = await call(client, name, input.params, input.requestId);
        return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
      } catch (e) {
        if (name !== "query" || !e.stopReason) throw e;
        const error = { error: e.code, stopReason: e.stopReason };
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify(error) }],
          structuredContent: error,
        };
      }
    },
  );
}
await server.connect(new StdioServerTransport());
