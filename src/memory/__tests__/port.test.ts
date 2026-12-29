import { describe, expect, it } from "vitest";
import { createCodeModeRuntime } from "../../server-factory.js";
import type { MemoryPort } from "../port.js";

describe("opt-in memory session boundary", () => {
  function fixture() {
    const writes: unknown[] = [];
    const memory: MemoryPort = {
      operations: [
        {name:"read", description:"exact", mutation:false},
        {name:"report", description:"assertion", mutation:true},
      ],
      call(name, args) {
        if (name === "report") writes.push(args);
        return args;
      },
    };
    return { memory, writes };
  }

  async function execute(memory?: MemoryPort) {
    const runtime = await createCodeModeRuntime({ memory });
    return {
      names: Object.keys(runtime.searchCatalog.operations.memory ?? {}),
      async run(code: string) {
        return JSON.parse((await runtime.executeTool.handle({ code: "async () => {" + code + "}" })).content[0].text);
      },
    };
  }

  it("has no memory discovery or callable methods without an explicit port", async () => {
    const client = await execute();
    expect(client.names).toEqual([]);
    expect((await client.run("return typeof tb.memory;")).result).toBe("undefined");
  });

  it("links calls by locator across one session and requires a fresh locator on reconnect", async () => {
    const { memory } = fixture();
    const client = await execute(memory);
    expect(client.names).toEqual(["read","report"]);
    await client.run("await tb.vars.set('hit', {ref:'address'});");
    expect((await client.run("return tb.memory.read(await tb.vars.get('hit'));")).result.ref).toBe("address");
    const another = await execute(memory);
    expect((await another.run("return tb.vars.get('hit');")).error).toBeDefined();
    expect((await another.run("return tb.memory.read({ref:'address'});")).result.ref).toBe("address");
  });

  it("reserves the invocation before any async mutation or mixed Hub call", async () => {
    const { memory, writes } = fixture();
    const client = await execute(memory);
    expect((await client.run("await Promise.all([tb.memory.report({a:1}),tb.memory.report({a:2})]);")).error)
      .toContain("one memory mutation");
    expect(writes).toEqual([{a:1}]);
    expect((await client.run("await tb.memory.report({a:3}); await tb.hub.register({name:'x'});")).error)
      .toContain("separate");
    expect((await client.run("try { await tb.hub.listWorkspaces(); } catch {} await tb.memory.report({a:4});")).error)
      .toContain("one memory mutation");
    expect(writes).toEqual([{a:1},{a:3}]);
  });
});
