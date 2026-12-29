import { createHash } from "node:crypto";
import { ProtocolError } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import type { BackendRegistry } from "../celld/backend-registry.js";
import type { CellTransport } from "../celld/client.js";

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
const eventName = "impact_detected";
const handoffName = "handoff_ready";
const unreadable = (message: string) => new ProtocolError(-32603, message, { retryable: true });
const idSchema = { type: "string", minLength: 1 };
export const impactDescriptor = {
  name: eventName,
  description: "Fetch this impact using listImpacts with the indicated impactId. Set targetAgentId to the subscribed agent. Inspect its changeId. In a separate thoughtbox_execute call, return readWorkspaceEvents with that exact changeId and verify the author and change.",
  delivery: ["poll"],
  inputSchema: {
    type: "object", properties: { workspaceId: idSchema, agentId: idSchema },
    required: ["workspaceId", "agentId"], additionalProperties: false,
  },
  payloadSchema: {
    type: "object", properties: { impactId: idSchema },
    required: ["impactId"], additionalProperties: false,
  },
};

export const handoffDescriptor = {
  ...impactDescriptor,
  name: handoffName,
  description: "Subscribe to this feed instead of impact_detected to receive both impacts and addressed follow-ups in order. Use listImpacts with impactId to identify the parties and affected task. For a messageId, read that message in the affected channel. Only identifiers travel in a notice.",
  payloadSchema: {
    type: "object", properties: { impactId: idSchema, messageId: idSchema },
    required: ["impactId"], additionalProperties: false,
  },
};

const selector = z.string().min(1).refine(value => value.trim() !== "" && value !== "*");
export const pollSchema = z.object({
  name: z.string(),
  arguments: z.object({ workspaceId: selector, agentId: selector }).strict(),
  cursor: z.string().min(1).nullable().optional(),
  maxEvents: z.number().int().positive().optional(),
  maxAgeMs: z.number().int().nonnegative().optional(),
});

export interface EventBackend {
  registry: BackendRegistry;
  transport: CellTransport;
}

const notificationPage = z.object({
  workspaceId: selector, agentId: selector, head: z.number().int().nonnegative(),
  rows: z.array(z.object({
    sequence: z.number().int().positive(), eventId: z.string().min(1),
    timestamp: z.string().refine(value => Number.isFinite(Date.parse(value))),
    type: z.enum(["impact_detected", "message_posted"]),
    target: selector, impactId: z.string().min(1), messageId: z.string().min(1).nullable(),
  })),
});

export async function pollImpacts(backend: EventBackend | undefined, params: z.infer<typeof pollSchema>) {
  const includeMessages = params.name === handoffName;
  if (params.name !== eventName && !includeMessages) throw new ProtocolError(-32023, "Unknown event", { kind: "event" });
  const { workspaceId, agentId } = params.arguments;
  if (!backend || (await backend.registry.get(workspaceId))?.status !== "active") {
    throw new ProtocolError(-32023, "No active celld workspace");
  }

  // Existing cursors remain valid. Positions are journal sequences, never
  // offsets within an agent's filtered set of notifications.
  const scope = createHash("sha256").update(JSON.stringify([params.name, workspaceId, agentId])).digest("base64url");
  const cursorAt = (sequence: number) => `v1.${scope}.${sequence}`;
  const after = params.cursor == null ? null : Number(params.cursor.split(".").at(-1));
  if (after !== null && (!Number.isSafeInteger(after) || after < 0 || cursorAt(after) !== params.cursor)) {
    throw new ProtocolError(-32602, "Invalid cursor for the selected event scope");
  }
  const limit = Math.min(128, params.maxEvents ?? 100);
  const reply = await backend.transport.query(workspaceId, "poll_notifications", agentId, { after, limit, includeMessages });
  if (reply.outcome !== "accepted") {
    if (reply.rejection?.code === "NOT_WORKSPACE_MEMBER") throw new ProtocolError(-32024, "Forbidden");
    if (reply.rejection?.code === "VALIDATION_FAILED" && reply.rejection.message === "Invalid notification window") {
      throw new ProtocolError(-32602, "Invalid cursor for the selected event scope");
    }
    throw unreadable("Cell membership or journal coverage could not be verified");
  }
  const parsed = notificationPage.safeParse(reply.result);
  if (!parsed.success) throw unreadable("Invalid notification page");
  const { head, rows } = parsed.data;
  if (parsed.data.workspaceId !== workspaceId || parsed.data.agentId !== agentId ||
      (after === null ? rows.length !== 0 : after > head) || rows.length > limit + 1) {
    throw unreadable("Unexpected notification scope or position");
  }
  let position = after ?? head;
  for (const row of rows) {
    if (row.sequence <= position || row.sequence > head || row.target !== agentId ||
        (row.type === "message_posted" ? !includeMessages || !row.messageId : row.messageId !== null) ||
        row.eventId !== workspaceId + ":" + row.sequence) throw unreadable("Unexpected journal row");
    position = row.sequence;
  }
  const floor = params.maxAgeMs === undefined ? undefined : Date.now() - params.maxAgeMs;
  const batch = rows.slice(0, limit);
  const truncated = floor !== undefined && batch.some(row => Date.parse(row.timestamp) < floor);
  // One matching row of lookahead lets us skip unrelated rows, while keeping
  // the watermark strictly before the next occurrence still owed.
  const lookahead = truncated ? undefined : rows[limit];
  return {
    events: truncated ? [] : batch.map(({ eventId, timestamp, impactId, messageId }) =>
      ({ eventId, name: params.name, timestamp, data: messageId ? { impactId, messageId } : { impactId } })),
    cursor: cursorAt(lookahead ? lookahead.sequence - 1 : head),
    truncated, hasMore: !!lookahead, nextPollMs: 1000,
  };
}
