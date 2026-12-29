import { setTimeout as delay } from "node:timers/promises";

const version = "2026-07-28";
const extension = "io.modelcontextprotocol/events";

const impactEvent = "impact_detected";

// Modern requests carry their own client identity and protocol negotiation.
export function connectHub(url, token = process.env.UNICOMPLEX_HUB_TOKEN) {
  if (token && !/^http:\/\/127\.0\.0\.1:\d+\/mcp\/modern$/.test(url)) {
    throw new Error("Host credentials require a local Unicomplex endpoint.");
  }
  let nextId = 1;
  async function rpc(method, params = {}) {
    const id = nextId++;
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: {
        ...(token ? { authorization: "Bearer " + token } : {}),
        "content-type": "application/json", accept: "application/json, text/event-stream",
        "mcp-protocol-version": version, "mcp-method": method,
        ...(params.name ? { "mcp-name": params.name } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: {
        "io.modelcontextprotocol/protocolVersion": version,
        "io.modelcontextprotocol/clientInfo": { name: "unicomplex-impact", version: "0.4.1" },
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

  async function initialImpactCursor(scope) {
    const first = await rpc("events/poll", { name: impactEvent, arguments: scope, cursor: null });
    if (!first.cursor || first.truncated || first.hasMore || first.events?.length !== 0) {
      throw new Error("Invalid initial impact cursor.");
    }
    return first.cursor;
  }

  async function* impactPages(scope, cursor) {
    for (;;) {
      let page;
      try {
        page = await rpc("events/poll", { name: impactEvent, arguments: scope, cursor, maxEvents: 1 });
      } catch (error) {
        if (!error.retryable && error.name !== "TimeoutError" && !(error instanceof TypeError && error.cause)) throw error;
        await delay(2000);
        continue;
      }

      if (!Array.isArray(page.events) || !page.cursor || page.truncated || (page.events.length && page.cursor === cursor)) {
        throw new Error("Invalid impact event page. The saved cursor was retained.");
      }
      if (page.cursor !== cursor) {
        const impactIds = page.events.map(occurrence => {
          const id = occurrence.data?.impactId;
          if (occurrence.name !== impactEvent || !occurrence.eventId || typeof id !== "string" || !id.trim()) {
            throw new Error("Invalid impact occurrence.");
          }
          return id;
        });
        yield { previousCursor: cursor, cursor: page.cursor, impactIds };
        cursor = page.cursor;
      }
      if (!page.hasMore) await delay(Math.min(30_000, Math.max(250, page.nextPollMs || 1000)));
    }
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

  return { hub, rpc, initialImpactCursor, impactPages };
}
