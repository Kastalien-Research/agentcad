const version = "2026-07-28";
const extension = "io.modelcontextprotocol/events";

export async function readJournal(hub, scope) {
  const rows = [];
  for (;;) {
    const page = await hub("readWorkspaceEvents", { ...scope, after: rows.length, limit: 12 });
    if (!Array.isArray(page.events) || page.count !== page.events.length) throw new Error("Invalid workspace journal page");
    for (const row of page.events) {
      if (row.workspaceId !== scope.workspaceId || row.sequence !== rows.length + 1) throw new Error("Incomplete workspace journal");
      rows.push(row);
    }
    if (page.events.length < 12) return rows;
  }
}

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
        "io.modelcontextprotocol/clientInfo": { name: "agentcad-demo", version: "1" },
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

  async function list(method, key) {
    const all = [], cursors = new Set();
    let cursor;
    do {
      const result = await rpc(method, cursor ? { cursor } : {});
      if (!Array.isArray(result[key])) throw new Error(`Invalid ${method} result`);
      all.push(...result[key]);
      cursor = result.nextCursor;
      if (cursor != null && (typeof cursor !== "string" || !cursor || cursors.has(cursor))) {
        throw new Error(`Invalid ${method} cursor`);
      }
      cursors.add(cursor);
    } while (cursor);
    return all;
  }

  async function discover() {
    const info = await rpc("server/discover");
    if (!info.supportedVersions?.includes(version) || !info.capabilities?.extensions?.[extension]) {
      throw new Error("server/discover is missing the modern Events capability");
    }
    const tools = await list("tools/list", "tools");
    for (const name of ["thoughtbox_search", "thoughtbox_execute"]) {
      if (!tools.some(tool => tool.name === name)) throw new Error(`Missing Hub tool ${name}`);
    }
    const event = (await list("events/list", "events")).find(spec => spec.name === "impact_detected");
    if (event?.delivery?.length !== 1 || event.delivery[0] !== "poll" ||
        !["workspaceId", "agentId"].every(key => event.inputSchema?.required?.includes(key))) {
      throw new Error("Missing scoped impact_detected poll capability");
    }
    return version;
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

  return { discover, hub, rpc };
}
