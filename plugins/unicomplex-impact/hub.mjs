import { setTimeout as delay } from "node:timers/promises";
import { channelNotices } from "./notices.mjs";

const version = "2026-07-28";
const extension = "io.modelcontextprotocol/events";

const isId = value => typeof value === "string" && value.trim().length > 0;
const pause = page => page.hasMore ? 0 : Math.min(30_000, Math.max(250, page.nextPollMs || 1000));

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
        "io.modelcontextprotocol/clientInfo": { name: "unicomplex-impact", version: "0.6.0" },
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
    if (!isId(first.cursor) || first.truncated !== false || first.hasMore !== false || first.events?.length !== 0) {
      throw new Error("Invalid initial impact cursor.");
    }
    return first.cursor;
  }

  // One queue action per cursor commit. Validate every field before returning
  // the IDs. Never forward free text, instructions or unknown payload fields.
  async function poll(scope, cursor) {
    const page = await rpc("events/poll", { name: impactEvent, arguments: scope, cursor, maxEvents: 1 });
    if (!Array.isArray(page.events) || page.events.length > 1 || !isId(page.cursor) ||
        typeof page.truncated !== "boolean" || typeof page.hasMore !== "boolean" ||
        (page.nextPollMs !== undefined && (!Number.isSafeInteger(page.nextPollMs) || page.nextPollMs < 0)) ||
        (page.events.length && page.cursor === cursor) || (page.hasMore && page.cursor === cursor)) {
      throw new Error("Invalid impact event page. The saved cursor was retained.");
    }
    const notices = page.events.map(event => {
      const { impactId } = event.data ?? {};
      if (event.name !== impactEvent || !isId(event.eventId) || !isId(impactId) || Object.keys(event.data).length !== 1) {
        throw new Error("Invalid impact occurrence.");
      }
      return { impactId };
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

  // Code Mode may clip larger lists and journal pages. Use the same
  // authenticated, data-only Hub route as the managed host.
  async function data(method, args) {
    if (!/^[a-zA-Z]+$/.test(method)) throw new Error("Invalid Hub method");
    const operation = method.replace(/[A-Z]/g, c => "_" + c.toLowerCase());
    const response = await fetch(new URL("/hub/api", url), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(7000),
      headers: { ...(token ? { authorization: "Bearer " + token } : {}), "content-type": "application/json" },
      body: JSON.stringify({ ...args, operation }),
    });
    if (!response.ok) throw new Error(method + " returned HTTP " + response.status);
    const result = await response.json();
    if (!result || result.error || result.truncated) throw new Error("Incomplete " + method + " result.");
    return result;
  }

  async function inbox(scope, channel = "hook") {
    const result = await data("listImpacts", { ...scope, targetAgentId: scope.agentId, status: "pending",
      channelNotices: channel });
    const rows = result.impacts;
    if (!Array.isArray(rows) || rows.length !== result.count || result.next ||
        rows.some(row => !isId(row.impactId) || !isId(row.changeId) || !isId(row.targetProblemId) ||
          row.targetAgentId !== scope.agentId || row.status !== "pending" || !["blocking", "advisory"].includes(row.severity))) {
      throw new Error("Invalid pending impact list.");
    }
    return { impacts: rows, messages: channelNotices(result), transport: Object.hasOwn(result, "channelNotices") };
  }

  async function attention(scope) {
    return (await inbox(scope)).impacts;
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

  return { hub, data, rpc, initialImpactCursor, impactPages, poll, attention, inbox };
}

export const retryable = error =>
  error.retryable || error.name === "TimeoutError" || (error instanceof TypeError && !!error.cause);
