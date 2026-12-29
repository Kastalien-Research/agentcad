import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import express from "express";
import { expect, it } from "vitest";
import { z } from "zod/v4";
import { InMemoryStorage } from "../../persistence/index.js";
import { createMcpServer } from "../../server-factory.js";
import { createModernMcp } from "../modern-mcp.js";

const extension = "io.modelcontextprotocol/skills";
const uri = "skill://impact-handoff/SKILL.md";
const missing = "skill://unknown/SKILL.md";
const text = readFileSync(new URL("../../../skills/impact-handoff/SKILL.md", import.meta.url), "utf8");
const entry = {
  uri,
  frontmatter: {
    name: "impact-handoff",
    description: text.match(/^description: (.+)$/m)?.[1],
  },
  resources: [{
    uri,
    digest: "sha256:" + createHash("sha256").update(text).digest("hex"),
    size: Buffer.byteLength(text),
  }],
};
const contents = [{ uri, mimeType: "text/markdown", text }];
const complete = { resultType: "complete", ttlMs: 0, cacheScope: "public" };

it("serves the packaged skill and its digest to adapters over session MCP", async () => {
  const server = await createMcpServer({ storage: new InMemoryStorage() });
  const client = new Client({ name: "skill-adapter", version: "1" }, {
    capabilities: { extensions: { [extension]: {} } },
  });
  const [caller, hub] = InMemoryTransport.createLinkedPair();
  const request = (method: string, params = {}) => client.request({ method, params }, z.looseObject({}));
  try {
    await server.connect(hub);
    await client.connect(caller);
    expect(client.getServerCapabilities()).toMatchObject({ resources: {}, extensions: { [extension]: {} } });
    expect(await request("skills/list")).toMatchObject({ ...complete, skills: [entry] });
    expect(await request("skills/get", { uri })).toMatchObject({ ...complete, skill: entry });
    expect((await client.readResource({ uri })).contents).toEqual(contents);
    await expect(request("skills/get", { uri: missing })).rejects.toMatchObject({ code: -32602 });
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});

it("serves the same skill alongside impact events on stateless MCP", async () => {
  const modern = createModernMcp(() => { throw new Error("Skill reads must not open Hub storage"); });
  const app = express();
  app.use(express.json());
  app.all("/mcp/modern", modern.handle);
  const http = app.listen(0, "127.0.0.1");
  await once(http, "listening");
  const { port } = http.address() as AddressInfo;
  const version = "2026-07-28";
  async function rpc(method: string, params: { uri?: string } = {}) {
    const response = await fetch(`http://127.0.0.1:${port}/mcp/modern`, {
      method: "POST",
      headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream",
        "mcp-method": method, "mcp-protocol-version": version,
        ...(method === "resources/read" ? { "mcp-name": uri } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: {
        "io.modelcontextprotocol/protocolVersion": version,
        "io.modelcontextprotocol/clientInfo": { name: "skill-test", version: "1" },
        "io.modelcontextprotocol/clientCapabilities": { extensions: { [extension]: {} } },
      } } }),
    });
    return response.json();
  }
  try {
    const { result } = await rpc("server/discover");
    expect(result.capabilities).toMatchObject({
      resources: {}, extensions: { [extension]: {}, "io.modelcontextprotocol/events": {} },
    });
    const { tools } = (await rpc("tools/list")).result;
    expect(tools.map((tool: { name: string }) => tool.name).sort()).toEqual(["thoughtbox_execute", "thoughtbox_search"]);
    const descriptors = (await rpc("events/list")).result.events;
    expect(descriptors.map((event: { name: string }) => event.name)).toEqual(["impact_detected", "handoff_ready"]);
    expect(Object.keys(descriptors[0].payloadSchema.properties)).toEqual(["impactId"]);
    expect(Object.keys(descriptors[1].payloadSchema.properties)).toEqual(["impactId", "messageId"]);
    expect((await rpc("skills/list")).result).toMatchObject({ ...complete, skills: [entry] });
    expect((await rpc("skills/get", { uri })).result).toMatchObject({ ...complete, skill: entry });
    expect((await rpc("resources/read", { uri })).result.contents).toEqual(contents);
    expect((await rpc("skills/get", { uri: missing })).error).toMatchObject({ code: -32602 });
  } finally {
    http.close();
    await modern.close();
  }
});
