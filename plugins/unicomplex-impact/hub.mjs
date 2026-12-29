import { setTimeout as delay } from "node:timers/promises";

const version = "2026-07-28";
const extension = "io.modelcontextprotocol/events";

export const impactEvent = "impact_detected";
export const handoffEvent = "handoff_ready";

const isId = value => typeof value === "string" && value.trim().length > 0;
const pause = page => page.hasMore ? 0 : Math.min(30_000, Math.max(250, page.nextPollMs || 1000));

// Modern requests carry their own client identity and protocol negotiation.
export function connectHub(url) {
  let nextId = 1;
  async function rpc(method, params = {}) {
    const id = nextId++;
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream",
        "mcp-protocol-version": version, "mcp-method": method,
        ...(params.name ? { "mcp-name": params.name } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: {
        "io.modelcontextprotocol/protocolVersion": version,
        "io.modelcontextprotocol/clientInfo": { name: "unicomplex-impact", version: "0.5.0" },
        "io.modelcontextprotocol/clientCapabilities": { extensions: { [extension]: {} } },
      } } }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      const error = new Error(`${method} returned HTTP ${response.status}`);
      error.retryable = response.status === 429 || response.status >= 500;
      throw error;
    }
    const message = await response.json();
    if (message.id !== id || message.jsonrpc !== "2.0") throw new Error(`Unexpected ${method} response`);
    if (message.error) {
      const error = new Error(`${method}: ${message.error.message}`);
      error.retryable = message.error.data?.retryable === true;
      throw error;
    }
    if (message.result?.resultType !== "complete") throw new Error(`Incomplete ${method} response`);
    return message.result;
  }

  async function preferredEvent() {
    const { events } = await rpc("events/list");
    if (events?.some(e => e.name === handoffEvent && e.delivery?.includes("poll"))) return handoffEvent;
    if (events?.some(e => e.name === impactEvent && e.delivery?.includes("poll"))) return impactEvent;
    throw new Error("The Hub did not advertise a supported impact feed.");
  }

  async function initialImpactCursor(scope, name = impactEvent) {
    const first = await rpc("events/poll", { name, arguments: scope, cursor: null });
    if (!isId(first.cursor) || first.truncated !== false || first.hasMore !== false || first.events?.length !== 0) {
      throw new Error("Invalid initial impact cursor.");
    }
    return first.cursor;
  }

  // One queue action per cursor commit. Validate every field before returning
  // the IDs. Never forward free text, instructions or unknown payload fields.
  async function poll(scope, cursor, name = impactEvent) {
    const page = await rpc("events/poll", { name, arguments: scope, cursor, maxEvents: 1 });
    if (!Array.isArray(page.events) || page.events.length > 1 || !isId(page.cursor) ||
        typeof page.truncated !== "boolean" || typeof page.hasMore !== "boolean" ||
        (page.nextPollMs !== undefined && (!Number.isSafeInteger(page.nextPollMs) || page.nextPollMs < 0)) ||
        (page.events.length && page.cursor === cursor) || (page.hasMore && page.cursor === cursor)) {
      throw new Error("Invalid impact event page. The saved cursor was retained.");
    }
    const notices = page.events.map(event => {
      const { impactId, messageId } = event.data ?? {};
      if (event.name !== name || !isId(event.eventId) || !isId(impactId) ||
          (messageId !== undefined && (name !== handoffEvent || !isId(messageId))) ||
          Object.keys(event.data).length !== (messageId === undefined ? 1 : 2)) {
        throw new Error("Invalid handoff occurrence.");
      }
      return messageId === undefined ? { impactId } : { impactId, messageId };
    });
    return { cursor: page.cursor, notices, truncated: page.truncated, wait: pause(page) };
  }

  async function* impactPages(scope, cursor) {
    for (;;) {
      let page;
      try {
        page = await poll(scope, cursor);
      } catch (error) {
        if (!retryable(error)) throw error;
        await delay(2000);
        continue;
      }
      if (page.truncated) throw new Error("Reconcile pending impacts before continuing after a gap.");
      if (page.cursor !== cursor) {
        yield { previousCursor: cursor, cursor: page.cursor, impactIds: page.notices.map(n => n.impactId) };
        cursor = page.cursor;
      }
      if (page.wait) await delay(page.wait);
    }
  }

  async function attention(scope, name) {
    const selection = name === handoffEvent ? { needsAttention: true, headersOnly: true }
      : { targetAgentId: scope.agentId, status: "pending" };
    const records = new Map();
    let next;
    do {
      const result = await hub("listImpacts", { ...scope, ...selection, ...next });
      if (!Array.isArray(result.impacts) || result.fragment) throw new Error("Incomplete reconciliation page.");
      for (const row of result.impacts) {
        const { impactId, targetAgentId, sourceAgentId, questionId, status } = row;
        const mine = targetAgentId === scope.agentId;
        if (!isId(impactId) || records.has(impactId) || (questionId !== undefined && !isId(questionId)) ||
            !(mine && status === "pending" || (mine || sourceAgentId === scope.agentId) && isId(questionId))) {
          throw new Error("Unexpected impact during reconciliation.");
        }
        records.set(impactId, questionId ? { impactId, messageId: questionId } : { impactId });
      }
      next = result.next;
      if (next && (!isId(next.after) || result.impacts.at(-1)?.impactId !== next.after)) {
        throw new Error("Invalid reconciliation cursor.");
      }
    } while (next);
    return [...records.values()];
  }

  async function hub(method, args) {
    if (!/^[a-zA-Z]+$/.test(method)) throw new Error("Invalid Hub method");
    const code = `async () => await tb.hub.${method}(${JSON.stringify(args)})`;
    const result = await rpc("tools/call", { name: "thoughtbox_execute", arguments: { code } });
    const text = result.content?.find(part => part.type === "text")?.text;
    if (result.isError) throw new Error(`${method}: ${text ?? "Tool call failed"}`);
    const value = result.structuredContent ?? JSON.parse(text);
    if (value.error || value.truncated || !Object.hasOwn(value, "result")) {
      throw new Error(`${method}: ${value.error ?? "Incomplete Hub result"}`);
    }
    return value.result;
  }

  return { hub, rpc, preferredEvent, initialImpactCursor, poll, attention, impactPages };
}

export const retryable = error =>
  error.retryable || error.name === "TimeoutError" || (error instanceof TypeError && !!error.cause);
