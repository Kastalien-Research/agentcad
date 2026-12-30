// Shared by the supervisor and the guest MCP adapter. The supervisor always
// parses the input again. A guest never supplies an actor, URL or command.
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const text = z.string().trim().min(1).max(4000);
const id = z.string().min(1).max(768);
export const path = z.string().min(1).max(1024).refine(value =>
  !/[\x00-\x1f\\:*?[\]]/.test(value) && value.trim() === value &&
  value.split("/").every(part => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git"),
"Use canonical repository-relative files or directories, without globs.");
const scopes = z.array(path).max(100);
export const assignment = z.object({
  client: z.enum(["claude", "codex"]),
  title: z.string().trim().min(1).max(150),
  task: z.string().trim().min(1).max(24000),
  problemId: id.optional(),
  readScopes: scopes,
  writeScopes: scopes,
  contractRefs: z.array(z.string().trim().min(1).max(256)).max(100),
}).strict();
export const inScope = (file, scopes) => scopes.some(root => file === root || file.startsWith(root + "/"));

export const workerTools = {
  read_source: ["Read a committed text file within the assigned read scopes.", { file: path }],
  inbox: ["List pending impacts and open questions for this assignment.", {}],
  read_message: ["Read a channel notification addressed to this worker.", { messageId: id }],
  reply_message: ["Reply to a message you read, in the assigned channel.", { messageId: id, content: text }],
  read_impact: ["Read an impact, its originating change, open questions and this task's channel.", { impactId: id }],
  reply: ["Discuss a change in this task's channel. If there are several open questions, supply the message ID in replyTo.",
    { impactId: id, content: text, replyTo: id.optional() }],
  acknowledge: ["Acknowledge a discussed impact.", {
    impactId: id, disposition: z.enum(["accepted", "not_applicable"]), note: text,
  }],
  report_change: ["Report relevant changes to your declared files or contracts.", {
    summary: text, severity: z.enum(["advisory", "blocking"]), scopes,
  }],
  read_response: ["Read the recipient's response and linked discussion for your own blocking report.", { impactId: id }],
  list_reports: ["List your open blocking reports and their recipients.", {}],
  read_finished: ["Page through all finished tasks matching your own change, including published work.",
    { changeId: id, offset: z.number().int().nonnegative().optional() }],
  withdraw_report: ["Retract your own unanswered blocking objection with a reason. This never approves work.", { impactId: id, note: text }],
  clear_response: ["After reading and verifying the response, release this hold with your reason.", { impactId: id, note: text }],
  read_module: ["Consult the project's Decision Wiki. This does not release held edits.", { module: id }],
};

export const hookInput = z.object({
  event: z.enum(["session-start", "pre-tool-use", "post-tool-batch", "pre-model-request", "post-compact", "stop"]),
  session_id: z.string().uuid(),
  source: z.string().max(40).optional(),
  turn_id: id.optional(), tool_use_id: id.optional(),
  historyHold: z.enum(["history", "restore"]).optional(),
  paths: z.array(path).max(2048).optional(),
  tool_calls: z.array(z.object({ tool_use_id: id, tool_response: z.string().max(60000) }).strict()).max(256).optional(),
}).strict();

export async function serve(name, tools, call, instructions) {
  const server = new McpServer({ name, version: "1.0.0" }, { instructions });
  for (const [tool, [description, inputSchema]] of Object.entries(tools)) {
    const readOnlyHint = ["inbox", "read_impact", "read_message", "read_response", "read_finished", "list_reports", "read_module", "worker_status", "worker_activity"].includes(tool);
    const annotations = readOnlyHint ? { readOnlyHint, destructiveHint: false, openWorldHint: false } : undefined;
    server.registerTool(tool, { description, inputSchema: z.object(inputSchema).strict(), annotations }, async args => {
      try {
        const result = await call(tool, args);
        return { content: [{ type: "text", text: JSON.stringify(result ?? null) }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: error.message }] };
      }
    });
  }
  await server.connect(new StdioServerTransport());
  return server;
}
