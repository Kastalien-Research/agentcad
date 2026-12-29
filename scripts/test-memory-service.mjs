import assert from "node:assert/strict";
import { once } from "node:events";
import childProcess, { spawn } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { initAuthority, issue, revoke } from "../src/memory/authority.ts";
import { connectMemory, listen, recoverSocket, rpc, serve } from "../src/memory/sidecar.ts";
import { observe } from "../src/memory/observer.ts";
import { createCodeModeRuntime } from "../src/server-factory.ts";

test("service recovery refuses a live listener, retires a killed one and preserves its grants", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "m7-")),
    home = join(root, "a"),
    tree = join(root, "code");
  mkdirSync(tree);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initAuthority(home, tree, { retentionMs: 60000, quotaBytes: 1024 });
  const { token } = issue(home, {
    tree,
    actor: "a",
    host: "cooperator",
    nativeSession: "test",
    sourceEpoch: "s",
    roles: ["read"],
    audiences: ["owner"],
    destination: "client",
    snapshot: "s",
    environment: "test",
    toolVersion: "1",
    validator: "v",
    expires: Date.now() + 60000,
  });
  const child = spawn(process.execPath, ["--import", "tsx", "scripts/project-memory.mjs", "serve", home], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill());
  const [started] = await once(child.stdout, "data");
  assert.equal(JSON.parse(started).listening, true);
  await assert.rejects(recoverSocket(home), /BUSY/);
  const before = await rpc(home, token, "capabilities", {});
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
  assert.equal(await recoverSocket(home), true);
  const service = serve(home);
  t.after(() => service.close());
  await once(service.server, "listening");
  assert.deepEqual((await rpc(home, token, "capabilities", {})).items, before.items);
});

test("a model reader negotiates authorized methods in MCP and loses access on revocation", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "m7-"));
  const home = join(root, "a");
  const tree = join(root, "tree");
  mkdirSync(tree);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initAuthority(home, tree, {
    enabled: ["capture", "bodies", "sql"],
    retentionMs: 60000,
    quotaBytes: 500000,
    bodyKinds: ["result"],
  });
  const grant = {
    tree,
    actor: "a",
    host: "claude",
    nativeSession: "idle",
    sourceEpoch: "s",
    roles: ["execute"],
    audiences: ["owner"],
    destination: "operator",
    snapshot: "tree",
    environment: "test",
    toolVersion: "one",
    validator: "test",
    expires: Date.now() + 60000,
    formats: ["text"],
  };
  const writer = issue(home, grant);
  const reader = issue(home, {
    ...grant,
    roles: ["read"],
    destination: "model",
    host: "codex",
    nativeSession: "second",
  });
  const key = join(home, "key");
  writeFileSync(key, reader.token, { mode: 0o600 });
  const service = serve(home);
  t.after(() => service.close());
  await once(service.server, "listening");
  await rpc(home, writer.token, "result", {
    action: "a",
    turn: "turn",
    outcome: "failure",
    text: "invoice below threshold",
  });
  await assert.rejects(connectMemory(home, writer.token), /UNAUTHENTICATED/);
  const session = await createCodeModeRuntime({ memory: await connectMemory(home, reader.token) });
  const control = await createCodeModeRuntime({});
  assert.equal(control.searchCatalog.operations.memory, undefined);
  assert.equal(session.searchCatalog.operations.memory.read.sdkMethod, "tb.memory.read");
  assert.equal(session.searchCatalog.operations.memory.capture, undefined);
  const client = new Client({ name: "pilot-reader", version: "1.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    cwd: tree,
    args: [
      "--import",
      resolve("node_modules/tsx/dist/loader.mjs"),
      resolve("scripts/project-memory.mjs"),
      "mcp",
      home,
      key,
    ],
  });
  await client.connect(transport);
  t.after(() => client.close());
  async function call(code) {
    const r = await client.callTool({ name: "thoughtbox_execute", arguments: { code } });
    assert.equal(!!r.isError, false, r.content[0].text);
    return JSON.parse(r.content[0].text);
  }
  const search = await call('async () => tb.memory.search({terms:["invoice"]})');
  const ref = search.result.items[0].ref;
  const read = await call("async () => tb.memory.read({ref:" + JSON.stringify(ref) + ',encoding:"text"})');
  assert.equal(read.result.items[0].content, "invoice below threshold");
  const query = 'async () => tb.memory.query({sql:"SELECT text FROM events LIMIT 1"})';
  const before = await call(query);
  assert.deepEqual(before.result.items[0].rows, [["invoice below threshold"]]);
  const launch = childProcess.spawnSync;
  const probe = t.mock.method(childProcess, "spawnSync", (command, args, options) => {
    assert.equal(command, "python3");
    const slow =
      'process.stdin.resume();console.log("{}");console.error("worker details");setTimeout(()=>{},3000)';
    return launch(process.execPath, ["-e", slow], options);
  });
  syncBuiltinESMExports();
  try {
    const stopped = await call(query);
    assert.equal(probe.mock.callCount(), 1);
    assert.equal(stopped.result, null);
    assert.equal(stopped.error, "BUSY");
    assert.equal(stopped.code, "BUSY");
    assert.equal(stopped.reason, "QUERY_TIMEOUT");
    assert.doesNotMatch(JSON.stringify(stopped), /worker details|ETIMEDOUT|SIGKILL/);
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
  const denied = await call('async () => tb.memory.query({sql:"PRAGMA database_list"})');
  assert.equal(denied.error, "QUERY_REJECTED");
  assert.equal(denied.reason, undefined);
  assert.deepEqual((await call(query)).result.items, before.result.items);
  assert.equal((await call("async () => tb.memory.sessions({})")).result.items.length, 1);
  revoke(home, reader.key);
  const last = await call("async () => tb.memory.sessions({})");
  assert.match(last.error, /UNAUTHENTICATED/);
});

test(
  "an approved open triggers two live interruptions then Seen stops the timer with capture disabled",
  { timeout: 10000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "m7-"));
    const home = join(root, "a");
    const tree = join(root, "tree");
    mkdirSync(tree);
    t.after(() => rmSync(root, { recursive: true, force: true }));
    initAuthority(home, tree, {
      enabled: ["coordination"],
      intervalMs: 400,
      windowMs: 3000,
      retentionMs: 60000,
      quotaBytes: 500000,
    });
    const base = {
      tree,
      actor: "consumer",
      host: "claude",
      nativeSession: "native",
      sourceEpoch: "s",
      roles: ["observe", "coordinate"],
      audiences: ["owner"],
      destination: "client",
      snapshot: "fixture",
      environment: "test",
      validator: "v",
      toolVersion: "one",
      expires: Date.now() + 60000,
    };
    const a = issue(home, {
      ...base,
      actor: "producer",
      host: "codex",
      roles: ["manage", "publish", "coordinate"],
      publisherFamilies: ["price"],
    });
    const b = issue(home, { ...base, task: "invoice", resources: [{ path: "document", family: "price" }] });
    const service = serve(home);
    t.after(() => service.close());
    await once(service.server, "listening");
    const via = async (who, op, params) => (await rpc(home, who.token, op, params)).items[0];
    await via(a, "assign", {
      task: "invoice",
      owner: "consumer",
      expected: 0,
      modules: ["invoice"],
      lease: Date.now() + 60000,
    });
    const baseline = {
      cwd: tree,
      session_id: "native",
      hook_event_name: "PostToolUse",
      tool_name: "Read",
      tool_input: { file_path: "document" },
      tool_use_id: "call1",
    };
    observe(home, b.token, baseline);
    const pings = [];
    let wake;
    const two = new Promise((resolve) => {
      wake = resolve;
    });
    const socket = listen(home, b.token, (ping) => {
      pings.push(ping);
      if (pings.length === 2) wake();
    });
    t.after(() => socket.destroy());
    const { edition } = await via(a, "stageEdition", {
      family: "price",
      base64: "YQ==",
      dependencies: [],
      suite: "check",
      media: "text/plain",
    });
    const result = await via(a, "publish", { edition, expected: 0, reason: "changed" });
    assert.equal(result.stakeholders[0].possible, true);
    await two;
    assert.deepEqual(
      pings.map((p) => p.slot),
      [0, 1],
    );
    assert.equal(pings[0].message, pings[1].message);
    await via(b, "reply", { exchange: pings[0].exchange, reply: pings[0].message, message: "Seen" });
    await new Promise((resolve) => setTimeout(resolve, 525));
    assert.equal(pings.length, 2);
    const channel = await via(a, "channel", { exchange: pings[0].exchange });
    assert.equal(channel.messages[1].author, "consumer");
    assert.equal(channel.review, null);
  },
);
