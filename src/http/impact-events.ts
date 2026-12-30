import { createHash } from "node:crypto";
import { ProtocolError } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import type { BackendRegistry } from "../celld/backend-registry.js";
import type { CellTransport } from "../celld/client.js";
import type { HubEventV1 } from "../celld/contracts.js";

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
const eventName = "impact_detected";
const unreadable = (message: string) => new ProtocolError(-32603, message, { retryable: true });
const idSchema = { type: "string", minLength: 1 };
export const impactDescriptor = {
  name: eventName,
  description: "Fetch the indicated impact using listImpacts with targetAgentId set to the subscribed agent. Return the full impact list to the model. After inspecting its changeId, make a separate thoughtbox_execute call to readWorkspaceEvents and return the journal page containing that committed change.",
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

function occurrence(row: HubEventV1, agentId: string) {
  // A blocking recipient may end its turn after responding. Wake only
  // that recipient when the sender releases the hold. Preserve the existing
  // ID-only transport and the same durable journal position.
  if (row.type === "impact_acknowledged" && row.data.clearedBy && row.data.targetAgentId === agentId) {
    const impactId = row.data.impactId;
    if (typeof impactId !== "string" || !impactId) throw unreadable("Invalid cleared impact");
    return { eventId: row.eventId, name: eventName, timestamp: row.occurredAt, data: { impactId } };
  }
  if (row.type !== eventName) return;
  const impact = row.data.impact;
  if (!impact || typeof impact !== "object" || Array.isArray(impact)
      || typeof impact.targetAgentId !== "string" || typeof impact.impactId !== "string" || !impact.impactId) {
    throw unreadable("Invalid committed impact");
  }
  if (impact.targetAgentId === agentId) {
    return { eventId: row.eventId, name: eventName, timestamp: row.occurredAt, data: { impactId: impact.impactId } };
  }
}

export async function pollImpacts(backend: EventBackend | undefined, params: z.infer<typeof pollSchema>) {
  if (params.name !== eventName) throw new ProtocolError(-32023, "Unknown event", { kind: "event" });
  const { workspaceId, agentId } = params.arguments;
  if (!backend || (await backend.registry.get(workspaceId))?.status !== "active") {
    throw new ProtocolError(-32023, "No active celld workspace");
  }
  const { transport } = backend;
  const member = await transport.query(workspaceId, "workspace_status", agentId, {});
  if (member.outcome !== "accepted") {
    if (member.rejection?.code === "NOT_WORKSPACE_MEMBER") throw new ProtocolError(-32024, "Forbidden");
    throw unreadable("Cell membership could not be verified");
  }
  const snapshot = await transport.snapshot(workspaceId);
  const head = snapshot.maxSequence;
  if (snapshot.workspaceId !== workspaceId || !Number.isSafeInteger(head) || head < 0) {
    throw unreadable("Invalid cell journal head");
  }

  // The binding survives restarts. The sequence is the last safe journal position,
  // including irrelevant rows, never an offset into a filtered list of impacts.
  const scope = createHash("sha256").update(JSON.stringify([eventName, workspaceId, agentId])).digest("base64url");
  const cursorAt = (sequence: number) => `v1.${scope}.${sequence}`;
  const events: Array<NonNullable<ReturnType<typeof occurrence>>> = [];
  const page = (sequence: number, hasMore: boolean, truncated = false) =>
    ({ events, cursor: cursorAt(sequence), truncated, hasMore, nextPollMs: 1000 });
  if (params.cursor == null) return page(head, false);
  let position = Number(params.cursor.split(".").at(-1));
  if (!Number.isSafeInteger(position) || position < 0 || position > head || cursorAt(position) !== params.cursor) {
    throw new ProtocolError(-32602, "Invalid cursor for the selected event scope");
  }

  const limit = params.maxEvents ?? 100;
  const floor = params.maxAgeMs === undefined ? undefined : Date.now() - params.maxAgeMs;
  while (position < head) {
    const rows = (await transport.events(workspaceId, position, Math.min(head - position, 256))).events;
    if (!rows.length) throw unreadable("Committed journal could not be read");
    for (const row of rows) {
      if (row.workspaceId !== workspaceId || row.sequence !== position + 1 || row.sequence > head) {
        throw unreadable("Unexpected cell journal position");
      }
      const item = occurrence(row, agentId);
      if (item) {
        if (floor !== undefined && Date.parse(item.timestamp) < floor) {
          events.length = 0;
          return page(head, false, true);
        }
        if (events.length >= limit) return page(position, true);
        events.push(item);
      }
      position = row.sequence;
    }
  }
  return page(position, false);
}
