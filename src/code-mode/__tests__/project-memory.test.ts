import { describe, expect, it } from "vitest";
import { createCodeModeRuntime } from "../../server-factory.js";
import type { MemoryBinding } from "../memory.js";

function setup() {
  const calls: string[] = [];
  const binding: MemoryBinding = {
    operations: ["read", "search", "report", "capture", "issue"],
    async call(op, params, key) {
      calls.push(op);
      return op === "search" ? { items: [{ ref: "opaque" }] } : { op, params, key };
    },
  };
  return { calls, binding };
}

async function runtime(memoryBinding?: MemoryBinding) {
  const { searchTool, executeTool } = await createCodeModeRuntime({ memoryBinding });
  return {
    async discover() {
      const response = await searchTool.handle({ code: "async () => catalog.operations.memory || null" });
      return JSON.parse(response.content[0].text).result;
    },
    async execute(code: string) {
      const response = await executeTool.handle({ code });
      return JSON.parse(response.content[0].text);
    },
  };
}

describe("project memory in authorized Code Mode runtimes", () => {
  it("keeps unbound sessions inert and trusted operations undiscoverable", async () => {
    const unbound = await runtime();
    expect(await unbound.discover()).toBeNull();
    expect((await unbound.execute("async () => typeof tb.memory")).result).toBe("undefined");
    const { binding } = setup();
    const bound = await runtime(binding);
    expect(Object.keys(await bound.discover()).sort()).toEqual(["read", "report", "search"]);
    expect((await bound.execute("async () => typeof tb.memory.capture")).result).toBe("undefined");
  });

  it("keeps references session-local, with durable re-resolution in a new request", async () => {
    const { binding } = setup();
    const a = await runtime(binding);
    const saved = await a.execute(
      "async () => { const hit = (await tb.memory.search({terms:['x']})).items[0]; await tb.vars.set('selected',hit); return hit; }",
    );
    expect(saved.result.ref).toBe("opaque");
    expect((await a.execute("async () => tb.memory.read(await tb.vars.get('selected'))")).result.params).toEqual({
      ...saved.result,
      maxBytes: 8192,
    });
    const b = await runtime(binding);
    expect((await b.execute("async () => tb.vars.get('selected')")).error).toBeDefined();
    expect((await b.execute("async () => tb.memory.read({ref:'opaque'})")).result.params).toEqual({
      ...saved.result,
      maxBytes: 8192,
    });
  });

  it("accepts only a single mutation in an invocation", async () => {
    const { binding, calls } = setup();
    const bound = await runtime(binding);
    const output = await bound.execute(
      "async () => {await tb.memory.report({requestId:'first'});return tb.memory.report({requestId:'second'})}",
    );
    expect(output.error).toMatch(/own invocation/);
    expect(calls).toEqual(["report"]);
    expect((await bound.execute("async () => tb.memory.report({})")).error).toMatch(/requestId/);
  });
});
