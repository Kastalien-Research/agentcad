// Run with node --import tsx scripts/check-native-handoff.mjs.
// This tests Codex's MCP transport via app-server, without starting a model
// turn or loading an account's plugins. The Compose project is disposable.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { connectHub } from "../plugins/unicomplex-impact/hub.mjs";
import globalSetup from "../src/celld/integration/global-setup.ts";
import { compose, pollUntil, httpOk } from "../src/celld/integration/stack.ts";

function appServer(cwd, origin) {
  const home = join(cwd, ".codex");
  mkdirSync(home, { mode: 0o700 });
  const child = spawn("codex", ["app-server", "-c", "mcp_servers.trial.url=" + JSON.stringify(origin + "/mcp")], {
    cwd, env: { PATH: process.env.PATH, HOME: cwd, CODEX_HOME: home, TMPDIR: tmpdir() },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const output = createInterface({ input: child.stdout });
  const send = value => child.stdin.write(JSON.stringify(value) + "\n");
  let id = 0;
  const pending = new Map();
  const fail = error => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
  };
  child.on("error", fail);
  child.stdin.on("error", fail);
  child.on("exit", () => fail(new Error("Codex exited during a request")));
  output.on("line", line => {
    const message = JSON.parse(line);
    const request = pending.get(message.id);
    if (!request) return;
    clearTimeout(request.timer);
    pending.delete(message.id);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  });
  function rpc(method, params) {
    return new Promise((resolve, reject) => {
      const tag = ++id;
      const timer = setTimeout(() => {
        pending.delete(tag);
        reject(new Error(method + " timed out"));
      }, 20_000);
      pending.set(tag, { resolve, reject, timer });
      send({ id: tag, method, params });
    });
  }
  async function close() {
    output.close();
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    const done = once(child, "exit");
    const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
    child.kill();
    try { await done; } finally { clearTimeout(timer); }
  }
  return { rpc, send, close };
}

async function exercise(client, config) {
  const { rpc, send } = client;
  const { userAgent } = await rpc("initialize", {
    clientInfo: { name: "unicomplex-probe", version: "1" }, capabilities: { experimentalApi: true },
  });
  send({ method: "initialized" });
  const { thread } = await rpc("thread/start", { cwd: config.project, ephemeral: true });
  const threadId = thread.id;
  const { data } = await rpc("mcpServerStatus/list", { threadId, serverName: "trial" });
  const tools = Object.keys(data.find(s => s.name === "trial")?.tools ?? {});
  assert(tools.includes("thoughtbox_execute"), "Codex did not discover the Hub");
  async function call(method, args) {
    const code = "async () => tb.hub." + method + "(" + JSON.stringify(args) + ")";
    const result = await rpc("mcpServer/tool/call", {
      threadId, server: "trial", tool: "thoughtbox_execute", arguments: { code },
    });
    assert(!result.isError, "Codex reported an MCP error on " + method);
    const value = result.structuredContent ?? JSON.parse(result.content[0].text);
    assert(!value.error && !value.truncated && value.result, "Incomplete response to " + method);
    return value.result;
  }

  const teamRunId = randomUUID();
  const command = id => ({ teamRunId, id: teamRunId + "-" + id });
  const { agentId } = await call("register", { name: "native-" + teamRunId });
  const { workspaceId } = await call("createWorkspace", {
    agentId, name: teamRunId, description: "Client restart", backend: "celld", command: command("create"),
  });
  const scope = { agentId, workspaceId };
  const { problem } = await call("createProblem", {
    ...scope, title: "Cart", description: "Display amounts", command: command("problem"),
  });
  const problemId = problem.id;
  const claim = { ...scope, problemId, command: command("claim") };
  await call("claimProblem", claim);
  await call("declareWorkIntent", {
    ...scope, problemId, contractRefs: ["amount"], leaseUntil: new Date(Date.now() + 240_000).toISOString(),
    command: command("intent"),
  });
  const modern = connectHub(config.origin + "/mcp/modern");
  const { agentId: writer } = await modern.hub("register", { name: "publisher-" + teamRunId });
  const publish = (method, args) => modern.hub(method, { agentId: writer, workspaceId, ...args });
  await publish("joinWorkspace", { command: command("join") });
  const result = await publish("recordWorkChange", {
    kind: "precision", contractRefs: ["amount"], severity: "advisory", summary: "Tenths are meaningful",
    openingQuestion: "What precision is displayed?", command: command("change"),
  });
  const [{ impactId, openingMessageId }] = result.contacts;
  const first = await call("listImpacts", { ...scope, needsAttention: true });
  assert.equal(first.impacts[0].impactId, impactId);
  await compose(config, process.env.CELLD_IT_IMAGE, ["restart", "team-hub"]);
  await pollUntil("coordination ready", 30_000, 500, () => httpOk(config.origin + "/health/coordination"));
  // Do not retry in the harness. Codex itself must recover on the next call.
  const replay = await call("claimProblem", claim);
  assert.equal(replay.coordination.replayed, true);
  const after = await call("readChannel", { ...scope, problemId, impactId });
  assert.equal(after.messages[0].id, openingMessageId);
  const answer = {
    ...scope, problemId, impactId, replyTo: openingMessageId, content: "Two fractional places.", command: command("reply"),
  };
  await call("postMessage", answer);
  assert((await call("postMessage", answer)).coordination.replayed);
  const { messages } = await publish("readChannel", { problemId, impactId });
  assert.deepEqual(messages.map(m => m.content), ["What precision is displayed?", "Two fractional places."]);
  const { events } = await publish("readWorkspaceEvents", { headersOnly: true });
  assert.equal(events.filter(e => e.type === "problem_claimed").length, 1);
  assert.equal(events.filter(e => e.type === "message_posted").length, 2);
  return { client: userAgent.split(" ")[0], tools, workspaceId, agentId, problemId, impactId, messages, events };
}

process.env.CELLD_IT_RUN_ID = randomUUID().slice(0, 8);
const project = mkdtempSync(join(tmpdir(), "uc-native-"));
try {
  const teardown = await globalSetup();
  try {
    const origin = process.env.CELLD_IT_HUB_URL;
    const config = {
      project, origin, projectName: process.env.CELLD_IT_PROJECT, repoRoot: process.cwd(),
      hubPort: Number(new URL(origin).port), celldAPort: Number(process.env.CELLD_IT_A_PORT),
      celldBPort: Number(process.env.CELLD_IT_B_PORT), evidenceDir: process.env.CELLD_IT_EVIDENCE_DIR,
    };
    const client = appServer(project, origin);
    try {
      const result = await exercise(client, config);
      mkdirSync(config.evidenceDir, { recursive: true });
      const report = join(config.evidenceDir, "native-handoff.json");
      writeFileSync(report, JSON.stringify(result, null, 2));
      console.log("Verified a native Codex reconnect and two-message handoff in", report);
    } finally { await client.close(); }
  } finally { await teardown(); }
} finally { rmSync(project, { recursive: true, force: true }); }
