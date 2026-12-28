import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fixture } from "./memory-fixture.mjs";
import { issue, revoke } from "../memory/authority.mjs";
import { listen } from "../memory/broker.mjs";
import { memory } from "../memory/service.mjs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { call } from "../plugins/unicomplex-impact/memory-client.mjs";

async function setup(t, entry, options = {}, permissions = ["read"]) {
  const f = fixture(t, options);
  const actor = f.client({ task: "project" });
  const reader = join(f.home, "reader");
  const grant = issue(f.home, { ...actor.grant, permissions }, reader);
  const stop = await listen(f.home, { archive: memory(), clock: f.clock });
  const client = new Client({ name: "fresh-reader", version: "1" });
  const env = { ...getDefaultEnvironment(), HOME: f.path, UNICOMPLEX_STATE_DIR: join(f.path, "state") };
  const transport = new StdioClientTransport({
    command: process.execPath,
    cwd: f.tree,
    args: [join(import.meta.dirname, "../memory", entry), reader],
    env,
    stderr: "ignore",
  });
  // Stop the socket and child before the fixture directory is released.
  try {
    await client.connect(transport);
  } catch (e) {
    await stop();
    throw e;
  }
  return {
    ...f,
    actor,
    client,
    grant,
    close: async () => {
      await client.close();
      await stop();
    },
  };
}

test("the built Code Mode launcher reauthorizes a citation selected in a previous call", async (t) => {
  const f = await setup(t, "code-mode.mjs");
  try {
    const invoke = async (code) => {
      const response = await f.client.callTool({ name: "thoughtbox_execute", arguments: { code } });
      return JSON.parse(response.content[0].text);
    };
    const text = "verified observation ".repeat(2000);
    const event = f.actor.capture("capture", { text });
    const initial = await invoke(
      "async () => { const {ref} = (await tb.memory.search({terms:['observation']})).items[0]; await tb.vars.set('source',{ref}); return {ref}; }",
    );
    assert.equal(initial.result?.ref, event.ref, JSON.stringify(initial));
    const open = "async () => tb.memory.read(await tb.vars.get('source'))";
    const response = await invoke(open);
    assert.ok(!response.truncated);
    const page = response.result.items[0];
    assert.equal(Buffer.from(page.data, "base64").toString(), text.slice(0, 8192));
    assert.equal(page.next, 8192);
    revoke(f.home, f.grant.lease);
    assert.match((await invoke(open)).error, /UNAUTHENTICATED/);
  } finally {
    await f.close();
  }
});

test("dynamic MCP resources reflect a challenge and stop at revocation", async (t) => {
  const f = await setup(t, "mcp.mjs");
  try {
    const { resources } = await f.client.listResources();
    const { uri } = resources.find((r) => r.name === "memory_claims");
    assert.equal(resources.length, 5);
    const state = async () => JSON.parse((await f.client.readResource({ uri })).contents[0].text);
    const claim = { subject: "invoice", predicate: "units", value: "cents" };
    const lead = f.actor("report", {
      claim,
      statement: "test units",
      falsifier: "measure",
      terms: ["units"],
      evidence: [],
    });
    const before = await state();
    assert.equal(before.items[0].status, "working");
    assert.equal(before.resource.claims[0].ref, lead.ref);
    assert.ok(Buffer.byteLength(JSON.stringify(before.resource)) <= 512);
    f.actor("challenge", { prior: lead.ref, reason: "test failed", evidence: [] });
    const after = await state();
    assert.equal(after.items[0].status, "questioned");
    assert.deepEqual(after.resource.claims, []);
    revoke(f.home, f.grant.lease);
    await assert.rejects(state);
  } finally {
    await f.close();
  }
});

test("two stdio clients exchange requests through the broker while history is disabled", async (t) => {
  const f = await setup(t, "mcp.mjs", { policy: { features: ["coordination"] } }, ["coordinate"]);
  const producer = join(f.home, "producer");
  issue(
    f.home,
    {
      ...f.actor.grant,
      actor: "publisher",
      session: "other",
      task: undefined,
      permissions: ["coordinate", "publish", "assign"],
      families: ["units"],
    },
    producer,
  );
  const client = new Client({ name: "producer", version: "1" });
  try {
    await call(producer, "assign", {
      work: "project",
      problem: "billing",
      owner: f.actor.grant.actor,
      expected: 0,
      modules: ["api"],
    });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        cwd: f.tree,
        args: [join(import.meta.dirname, "../memory/code-mode.mjs"), producer],
        env: { ...getDefaultEnvironment(), HOME: f.path, UNICOMPLEX_STATE_DIR: join(f.path, "state") },
        stderr: "ignore",
      }),
    );
    const invoke = async (code) => {
      const result = await client.callTool({ name: "thoughtbox_execute", arguments: { code } });
      const response = JSON.parse(result.content[0].text);
      assert.ok(!response.error, response.error);
      return response.result;
    };
    const tools = (await f.client.listTools()).tools.map((t) => t.name);
    assert.ok(
      tools.includes("memory_inbox") && !tools.includes("memory_search") && !tools.includes("memory_reportChange"),
    );
    const use = async (name, params, requestId) => {
      const result = await f.client.callTool({ name: "memory_" + name, arguments: { params, requestId } });
      assert.ok(!result.isError, JSON.stringify(result));
      return result.structuredContent;
    };
    await use(
      "depend",
      { work: "project", family: "units", basis: "opened", property: "currency", reason: "Viewed specification." },
      "opened",
    );
    const change = await invoke(
      "async()=>tb.memory.reportChange({requestId:'update',family:'units',expected:0,delta:'currency changed',opening:'Verify unit?'})",
    );
    const request = (await use("inbox", {})).requests[0];
    assert.equal(request.message, change.targets[0].request);
    await use(
      "send",
      { exchange: request.exchange, text: "Which revision?", replyTo: request.message, request: true },
      "reply",
    );
    const pending = await invoke("async()=>tb.memory.inbox()");
    assert.equal(pending.requests[0].text, "Which revision?");
    await invoke(
      "async()=>tb.memory.acknowledge({requestId:'ack',request:'" + pending.requests[0].message + "'})",
    );
    const saved = await use("channel", { exchange: request.exchange });
    assert.equal(saved.messages.length, 3);
    assert.equal(saved.disposition, null);
  } finally {
    await client.close();
    await f.close();
  }
});

test("a running watcher confirms transport, repeats an unacknowledged request and stops after Seen", async (t) => {
  const f = fixture(t, { policy: { features: ["coordination"], intervalMs: 100, windowMs: 500 } });
  const a = f.client({ actor: "writer", permissions: ["coordinate", "publish", "assign"], families: ["units"] });
  const b = f.client({ actor: "reviewer", permissions: ["coordinate"] });
  a("assign", { work: "billing", problem: "invoice", owner: "reviewer", expected: 0, modules: ["billing"] });
  b("depend", { work: "billing", family: "units", property: "amount", basis: "opened", reason: "Saw change." });
  const file = join(f.home, "inbox");
  issue(f.home, b.grant, file);
  const stop = await listen(f.home, { archive: memory(), clock: f.clock });
  const watcher = spawn(process.execPath, [join(import.meta.dirname, "../memory/main.mjs"), "watch", file]);
  const done = once(watcher, "exit");
  const messages = [];
  const lines = createInterface({ input: watcher.stdout });
  lines.on("line", (line) => messages.push(...JSON.parse(line).items));
  try {
    await once(lines, "line", { signal: AbortSignal.timeout(5000) });
    const sent = await call({ ...a, socket: join(f.home, "broker.sock") }, "reportChange", {
      family: "units",
      expected: 0,
      delta: "new units",
    });
    const { exchange, request } = sent.targets[0];
    for (const step of [0, 1]) {
      for (let attempt = 0; attempt < 100; attempt++) {
        const delivered = b("channel", { exchange }).pings.some((row) => row.step === step && row.delivered);
        if (delivered) break;
        await delay(20);
      }
      assert.equal(messages[step]?.step, step);
      assert.equal(messages[step]?.message, request);
      assert.ok(b("channel", { exchange }).pings.find((row) => row.step === step).delivered);
      assert.equal(b("inbox").requests.length, 1);
      if (!step) f.advance(100);
    }
    await call(file, "acknowledge", { request });
    f.advance(100);
    await delay(220);
    assert.equal(messages.length, 2);
    assert.equal(b("inbox").requests.length, 0);
  } finally {
    lines.close();
    watcher.kill();
    await done;
    await stop();
  }
});
