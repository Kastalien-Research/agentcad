import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("a fresh reader can recover a result via the launcher with no handoff", () => {
  const run = execFileSync(process.execPath, ["scripts/memory-handoff.mjs"]);
  const observed = JSON.parse(run);
  assert.equal(observed.worktrees, 2);
  assert.equal(observed.handoff, false);
  assert.equal(observed.privateHits, 0);
  assert.deepEqual(observed.observations.map(e => e.result), ["failure", "failure", "success"]);
});

test("MCP and Code Mode use the same principal and independent storage, with no write to the global catalog", async t => {
  const temp = mkdtempSync(join(tmpdir(), "uc-ports-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const config = JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "scripts/memory-trial.mjs", join(temp, "trial")]));
  for (const op of ["mcp", "code"]) {
    const client = new Client({ name: "local-integration", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath, args: [join(import.meta.dirname, "memory.mjs"), op, config.ticket],
      env: { PATH: process.env.PATH, HOME: temp, UC_MEMORY_SOURCE: "1", NODE_NO_WARNINGS: "1" }, cwd: config.cwd,
    });
    const execute = code => client.callTool({ name: "thoughtbox_execute", arguments: { code } });
    const params = { terms: ["invoice"], version: "tools-v1", arm: "full" };
    try {
      await client.connect(transport);
      const tools = (await client.listTools()).tools.map(t => t.name);
      assert.ok(!tools.includes("memory_capture") && !tools.includes("memory_loadEdition"));
      if (op === "mcp") {
        assert.ok(tools.includes("memory_suggest"));
        const result = await client.callTool({ name: "memory_suggest", arguments: { params } });
        assert.deepEqual(result.structuredContent.items[0], config.treatment);
        const claims = (await client.listResources()).resources.find(r => r.name === "claims");
        const state = await client.readResource({ uri: claims.uri });
        assert.equal(JSON.parse(state.contents[0].text).items[0].ref, config.claim);
      } else {
        assert.ok(tools.includes("thoughtbox_execute"));
        const list = await execute("async()=> (await tb.memory.suggest(" + JSON.stringify(params) + ")).items[0].tools");
        assert.match(list.content[0].text, /check_legacy/);
        const set = await execute("async()=> tb.vars.set('citation'," + JSON.stringify(config.claim) + ")");
        assert.match(set.content[0].text, /citation/);
        const get = await execute("async()=> tb.vars.get('citation')");
        assert.ok(get.content[0].text.includes(config.claim));
        const denied = await execute("async()=> tb.vars.set('record',await tb.memory.sessions({}))");
        assert.match(denied.content[0].text, /INVALID/);
        const memory = async (op, args) => {
          const response = await execute("async()=> tb.memory." + op + "(" + JSON.stringify(args) + ")");
          const wrapper = JSON.parse(response.content[0].text);
          assert.equal(wrapper.error, undefined);
          return wrapper.result;
        };
        const prefix = "x".repeat(511);
        const text = prefix + "🍋 tail";
        const { receipt } = await memory("report", { requestId: "emoji", text });
        const count = await memory("query", { sql: "SELECT count(*) AS n FROM events WHERE kind = ?", bindings: ["report"] });
        assert.deepEqual(count.items, [{ n: 1 }]);
        const excerpt = await memory("query", { sql: "SELECT text, fidelity FROM events WHERE ref = ?", bindings: [receipt.ref] });
        assert.deepEqual(excerpt.items, [{ text: prefix, fidelity: "excerpt" }]);
        assert.equal((await memory("read", { ref: receipt.ref, encoding: "text" })).items[0].data, text);
      }
    } finally { await client.close(); }
  }
});

test("Code Mode can page a live channel across a reader restart and reply on the original request", async t => {
  const temp = mkdtempSync(join(tmpdir(), "uc-channel-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: temp, UC_MEMORY_SOURCE: "1", NODE_NO_WARNINGS: "1" };
  const script = join(import.meta.dirname, "memory.mjs");
  const store = join(temp, "control");
  const owner = (command, input, ...args) => JSON.parse(execFileSync(process.execPath,
    [script, command, store, ...args], { cwd: temp, env, input: JSON.stringify(input) }));
  const expires = Date.now() + 300000;
  owner("init", { project: "fixture", features: ["contacts"] });
  owner("assign", { problem: "invoice", owner: "reader", lease: expires, modules: ["api"], prior: 0 });
  const ticket = actor => owner("issue", { role: "agent", rights: ["contacts"], actor, tree: temp, host: "code",
    native: actor + "-trial", expires, destination: "model" }, actor).ticket;
  const clients = new Set();
  async function connect(path) {
    const client = new Client({ name: "control", version: "1" });
    clients.add(client);
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [script, "code", path], cwd: temp, env }));
    return client;
  }
  async function run(client, op, params) {
    const code = "async()=> tb.memory." + op + "(" + JSON.stringify(params) + ")";
    const response = await client.callTool({ name: "thoughtbox_execute", arguments: { code } });
    const wrapper = JSON.parse(response.content[0].text);
    assert.equal(wrapper.truncated, undefined);
    return wrapper;
  }
  async function call(client, op, params) {
    const wrapper = await run(client, op, params);
    assert.equal(wrapper.error, undefined);
    assert.ok(JSON.stringify(wrapper.result).length <= 20000);
    return wrapper.result.result;
  }
  try {
    const sender = await connect(ticket("sender"));
    const recipient = ticket("reader");
    let reader = await connect(recipient);
    const bodies = Array.from({ length: 11 }, (_, i) => (i + " checklist item. ".repeat(140)).slice(0, 2000));
    const { exchange, request } = await call(sender, "ask", { problem: "invoice", modules: ["api"], generation: 1,
      body: bodies[0], requestId: "question" });
    for (let i = 1; i < bodies.length; i++) {
      await call(sender, "followUp", { exchange, body: bodies[i], requestId: "follow-" + i });
    }
    const first = await call(reader, "channel", { exchange });
    assert.ok(first.next && first.truncated);
    assert.match((await run(sender, "channel", { exchange, cursor: first.next })).error, /STALE_VIEW/);
    await reader.close();
    clients.delete(reader);
    reader = await connect(recipient);
    const pages = [first];
    while (pages.at(-1).next) {
      assert.ok(pages.length < 12);
      pages.push(await call(reader, "channel", { exchange, cursor: pages.at(-1).next }));
    }
    assert.deepEqual(pages.flatMap(p => p.posts.map(post => post.content)), bodies);
    assert.deepEqual(pages.flatMap(p => p.requests.map(item => item.id)), [request]);
    assert.deepEqual(pages.flatMap(p => p.pings.map(ping => ping.request)), [request]);
    assert.equal((await call(reader, "inbox", {}))[0].status, "pending");
    const reply = await call(reader, "reply", { exchange, request, body: "Reviewed the original request.", requestId: "reply" });
    const received = [];
    let cursor;
    do {
      const page = await call(sender, "channel", { exchange, limit: 2, cursor });
      received.push(...page.posts);
      cursor = page.next;
    } while (cursor);
    assert.equal(received.at(-1).id, reply.message);
    assert.equal(received.at(-1).request, request);
    assert.equal((await call(reader, "inbox", {}))[0].status, "acknowledged");

    // Force both the request and ping lists themselves to span several
    // pages, including rows with indistinguishable wall clock times.
    const requests = [request];
    for (let i = 0; i < 5; i++) {
      requests.push((await call(sender, "followUp", { exchange, body: "New question " + i,
        newQuestion: true, requestId: "more-" + i })).request);
    }
    const seen = [], pings = [];
    do {
      const page = await call(reader, "channel", { exchange, limit: 2, cursor });
      assert.ok(page.requests.length + page.posts.length + page.pings.length <= 2);
      seen.push(...page.requests.map(r => r.id));
      pings.push(...page.pings.map(p => p.request));
      cursor = page.next;
    } while (cursor);
    assert.deepEqual(seen, requests);
    assert.deepEqual(pings, requests);
    assert.equal((await call(reader, "inbox", {})).filter(r => r.status === "pending").length, 5);
  } finally { await Promise.all([...clients].map(c => c.close())); }
});
