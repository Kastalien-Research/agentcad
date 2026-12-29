import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, it, expect } from "vitest";
import { createCodeModeRuntime, createMcpServer } from "../../server-factory.js";
import { bindMemory } from "../port.js";
import { revoke } from "../control.js";
import { scenario } from "./fixture.js";

describe("optional project service", () => {
  it("exposes neither archive methods nor state resources on a default server", async () => {
    const server = await createMcpServer({});
    const client = new Client({ name: "ordinary", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(b);
      await client.connect(a);
      expect((await client.listTools()).tools.some((t) => t.name.startsWith("memory_"))).toBe(false);
      expect((await client.listResources()).resources.some((r) => r.uri.startsWith("ucmem:"))).toBe(false);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
  it("uses the same grants and immutable addresses through native tools, dynamic resources, Code Mode and stateless calls", async (t) => {
    const s = scenario({ features: ["capture", "text", "state"] });
    t.onTestFinished(s.dispose);
    const host = s.issue("worker", ["observer"], { bodyKinds: ["output"] });
    expect(() => bindMemory(host)).toThrow("UNAUTHENTICATED");
    const raw = s.act(host, "capture", { kind: "output", body: "invoice 12.50" }, "native");
    expect(s.act(host, "checkReceipt", { key: "native" })).toMatchObject({ ref: raw.ref });
    const reader = s.issue("worker", ["read", "report"], {
      task: "trial",
      destination: "model",
      bodyKinds: ["report"],
    });
    const memory = bindMemory(reader);
    const server = await createMcpServer({ memory });
    const client = new Client({ name: "memory-adapter", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const invoke = (name: string, data: object) => client.callTool({ name, arguments: data });
    const execute = async (code: string) =>
      JSON.parse(((await invoke("thoughtbox_execute", { code })).content as { text: string }[])[0].text);
    try {
      await server.connect(b);
      await client.connect(a);
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).toContain("memory_search");
      expect(names).not.toContain("memory_capture");
      expect(names).not.toContain("memory_publishEvidence");
      const resource = (await client.listResources()).resources.find((r) =>
        r.uri.endsWith("task/trial/claims"),
      )!;
      expect(
        JSON.parse((await client.readResource({ uri: resource.uri })).contents[0].text as string).items,
      ).toEqual([]);
      const hit = (await invoke("memory_search", { params: { terms: ["invoice"] } })).structuredContent;
      expect(hit).toMatchObject({ items: [{ ref: raw.ref, snippet: "invoice 12.50" }] });
      const bad = await invoke("memory_report", { params: { body: "unkeyed" } });
      expect(bad.isError).toBe(true);
      const saved = await execute(
        'async()=>{const {ref,range}=(await tb.memory.search({terms:["invoice"]})).items[0];await tb.vars.set("result",{ref,range});return ref}',
      );
      expect(saved.result).toBe(raw.ref);
      const exact = await execute(
        'async()=>tb.memory.read({...(await tb.vars.get("result")),encoding:"text"})',
      );
      expect(exact.result.items[0].data).toBe("invoice 12.50");
      const denied = await execute('async()=>tb.vars.set("body","raw bytes")');
      expect(denied.error).toContain("evidence handle");
      const pair = await execute(
        'async()=>{await tb.memory.report({body:"single",requestId:"single"});return tb.memory.report({body:"second",requestId:"second"})}',
      );
      expect(pair.error).toContain("separate invocation");
      const newer = await createCodeModeRuntime({ memory });
      expect(newer.searchCatalog.operations.memory.search.sdkMethod).toBe("tb.memory.search");
      const run = (code: string) =>
        newer.executeTool.handle({ code }).then((out) => JSON.parse(out.content[0].text));
      expect((await run('async()=>tb.vars.get("result")')).result).toBeNull();
      expect((await run('async()=>tb.memory.search({terms:["single"]})')).result.items).toHaveLength(1);
      expect((await run('async()=>tb.memory.search({terms:["second"]})')).result.items).toHaveLength(0);
      revoke(s.owner, reader.grant);
      expect((await invoke("memory_read", { params: { ref: raw.ref } })).structuredContent).toMatchObject({
        error: "UNAUTHENTICATED",
      });
      expect((await execute('async()=>tb.memory.search({terms:["invoice"]})')).result.error).toBe(
        "UNAUTHENTICATED",
      );
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});
