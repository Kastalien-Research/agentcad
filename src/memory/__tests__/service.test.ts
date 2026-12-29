import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createCodeModeRuntime } from "../../server-factory.js";
import { fixture } from "./fixture.js";
import { memoryPort } from "../port.js";
import { uuid } from "../base.js";

it("publishes and delivers both request directions through separate host processes without history", () => {
  const result = JSON.parse(execFileSync(process.execPath, ["scripts/memory-conversation.mjs"], { encoding: "utf8" }));
  expect(result).toMatchObject({
    dependency: "possible",
    channel: "prob:invoice",
    requests: 2,
    receivedByBoth: true,
    agreed: null,
    history: "disabled",
  });
}, 20000);

it("adds only authorized calls to Code Mode, keeps variables per runtime and guards mutations", async () => {
  const { a, api, token, d } = fixture();
  a.provision();
  const reporter = token("r", "reporter");
  const memory = memoryPort(api, reporter, "project");
  const runtime = await createCodeModeRuntime({ memory });
  const other = await createCodeModeRuntime({});
  expect(other.searchCatalog.operations.memory).toBeUndefined();
  expect(runtime.searchCatalog.operations.memory.search.sdkMethod).toBe("tb.memory.search");
  expect(runtime.searchCatalog.operations.memory.capture).toBeUndefined();
  const code = async (tool: typeof runtime.executeTool, source: string) =>
    JSON.parse(
      (
        await tool.handle({
          code: "async () => {" + source + "}",
        })
      ).content[0].text,
    );
  expect((await code(other.executeTool, "return typeof tb.memory")).result).toBe("undefined");
  const saved = await code(
    runtime.executeTool,
    `
    const p=await tb.memory.report({requestId:"r1",statement:"Invoice in cents"});
    await tb.vars.set("proof",p.items[0].ref);
    return p.items[0].ref;
  `,
  );
  expect(saved.result).toMatch(/^ucmem:/);
  const read = await code(
    runtime.executeTool,
    'return tb.memory.read({ref:await tb.vars.get("proof"),encoding:"text"})',
  );
  expect(read.result.items[0].bytes).toBe("Invoice in cents");
  const later = await createCodeModeRuntime({ memory });
  expect((await code(later.executeTool, "return tb.vars.list()")).result.count).toBe(0);
  expect((await code(later.executeTool, 'return tb.memory.search({terms:["Invoice"]})')).result.items[0].ref).toBe(
    saved.result,
  );
  const twice = await code(
    runtime.executeTool,
    `
    await tb.memory.report({requestId:"r2",statement:"One"});
    return tb.memory.report({requestId:"r3",statement:"Two"});
  `,
  );
  expect(twice.error).toMatch(/one memory mutation/);
  expect(
    (
      await code(
        runtime.executeTool,
        `
    await tb.memory.report({requestId:"r2",statement:"One"});
    return tb.hub.listProblems({workspaceId:"none"});
  `,
      )
    ).error,
  ).toMatch(/Separate memory/);
  d.revoke(reporter);
  expect((await code(runtime.executeTool, "return tb.memory.sessions()")).error).toBe("UNAUTHENTICATED");
});
it("connects a fresh stdio MCP client, reads a dynamic resource and retires a live grant", async () => {
  const { a, d, token, bind, issue, temp, worktree, p } = fixture();
  // Mark this synthetic directory with the fixture's exact ID without joining any Hub.
  execFileSync(
    process.execPath,
    [
      "-e",
      `const f=require("node:fs");f.mkdirSync(".claude/state",{recursive:true});f.writeFileSync(".claude/state/unicomplex-id",process.argv[1])`,
      p.id,
    ],
    { cwd: worktree },
  );
  const env = { ...getDefaultEnvironment(), NODE_NO_WARNINGS: "1", UNICOMPLEX_STATE_DIR: p.state };
  execFileSync(process.execPath, [resolve("plugins/unicomplex-impact/project.mjs"), "enable", worktree], { env });
  a.provision();
  a.append(token("x", "host"), "project", [{ kind: "returned", text: "found invoice", nonce: uuid() }]);
  const granted = issue(bind("recipient", { destination: "model" }), "reader", ["project", "model", "state"]);
  const profile = join(temp, "reader.json");
  writeFileSync(profile, JSON.stringify({ home: d.home, token: granted, view: "project" }), { mode: 0o600 });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve("scripts/memory-sidecar.mjs"), "mcp", profile],
    cwd: worktree,
    env,
  });
  const c = new Client({ name: "fixture", version: "1" });
  try {
    await c.connect(transport);
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toContain("memory_search");
    expect(names).not.toContain("memory_query");
    expect(names).not.toContain("memory_report");
    const result = await c.callTool({ name: "memory_search", arguments: { params: { terms: ["invoice"] } } });
    expect(JSON.stringify(result.content)).toContain("found invoice");
    const uri = (await c.listResources()).resources.find((r) => r.name === "working-claims")!.uri;
    expect((await c.readResource({ uri })).contents[0].uri).toBe(uri);
    d.revoke(granted);
    const denied = await c.callTool({ name: "memory_sessions", arguments: {} });
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied)).not.toContain("found invoice");
  } finally {
    await c.close();
  }
}, 15000);
