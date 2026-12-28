import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createRoutedHubHandler } from "../src/celld/routed-handler.ts";
import { createBackendRegistry } from "../src/celld/backend-registry.ts";
import { WorkspaceCell } from "../src/celld/worker/workspace-cell.ts";
import { HUB_SDK_METHODS } from "../src/code-mode/hub-sdk-methods.ts";
import { drain, importJournal } from "../plugins/unicomplex-impact/memory-bridge.mjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { connect } from "../plugins/unicomplex-impact/memory-client.mjs";
import { enableProject } from "../plugins/unicomplex-impact/project.mjs";
import { openWiki } from "../plugins/unicomplex-impact/wiki.mjs";

const plugin = resolve(import.meta.dirname, "../plugins/unicomplex-impact");
const run = promisify(execFile);
const python = (args, input = {}) => execFileSync("python3", ["-m", "project_memory", ...args], {
  input: JSON.stringify(input), encoding: "utf8",
});
const trial = (...args) => execFileSync("python3", ["-m", "project_memory.wiki_trial", ...args],
  { encoding: "utf8" }).trim();

function fixture(t) {
  const temp = realpathSync(mkdtempSync("/tmp/uc-pm-"));
  const cwd = join(temp, "doc");
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  const prev = process.env.UNICOMPLEX_STATE_DIR;
  process.env.UNICOMPLEX_STATE_DIR = join(temp, "local");
  t.after(() => {
    if (prev) process.env.UNICOMPLEX_STATE_DIR = prev;
    else delete process.env.UNICOMPLEX_STATE_DIR;
    rmSync(temp, { recursive: true, force: true });
  });
  const state = join(temp, "service");
  const grant = (name, roles, options = {}) => {
    const profile = join(state, name + ".json");
    python(["grant", state, profile], { host: "fixture", session: name, worktree: cwd, principal: name,
      expires: Date.now() + 600_000, roles, ...options });
    return profile;
  };
  return { cwd, state, temp, grant };
}

async function broker(t, state) {
  const child = spawn("python3", ["-m", "project_memory", "serve", state], { stdio: ["ignore", "pipe", "inherit"] });
  await Promise.race([once(child.stdout, "data").then(([line]) => assert.equal(line.toString().trim(), "ready")),
    once(child, "exit").then(() => { throw new Error("Local broker failed to start"); })]);
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
  };
  t.after(stop);
  return stop;
}

async function client(t, cwd, profile) {
  const c = new Client({ name: "actor-integration", version: "1" });
  await c.connect(new StdioClientTransport({
    command: process.execPath, args: [join(plugin, "memory.mjs")], cwd,
    env: { ...getDefaultEnvironment(), UNICOMPLEX_MEMORY_PROFILE: profile },
  }));
  t.after(() => c.close());
  return async (name, args = {}) => {
    const answer = await c.callTool({ name, arguments: args });
    if (answer.isError) throw new Error(answer.content[0].text);
    return JSON.parse(answer.content[0].text);
  };
}

test("separate authenticated processes recover private-safe project evidence via native MCP and Code Mode", async t => {
  const { state, cwd, grant } = fixture(t);
  python(["init", state, cwd], { enabled: ["capture", "bodies", "publish", "team", "sql", "model", "derive"] });
  const source = grant("source", ["executor", "observer"], { classes: ["test_result", "message"],
    bodies: ["test_result", "message"], standing: ["test_result"] });
  const reader = grant("reader", ["reader", "agent"], { destination: "model", projectRead: true,
    classes: ["observation"], bodies: ["observation"] });
  const stop = await broker(t, state);
  const writer = connect(source, cwd);
  await writer("capture", { kind: "test_result", text: "Invoice units differ", action: "t1", result: "failure" });
  await writer("capture", { kind: "message", text: "private quartz" });
  await stop();
  await assert.rejects(writer("sessions"), /UNAVAILABLE/);
  await broker(t, state);
  const call = await client(t, cwd, reader);
  const caps = await call("memory_capabilities");
  assert.ok(caps.agentOps.includes("report"));
  assert.ok(!caps.agentOps.includes("challenge"));
  assert.ok(!caps.agentOps.includes("capture"));
  const search = await call("memory_search", { params: { terms: ["Invoice"] }, audience: "project" });
  assert.equal(search.items[0].snippet, "Invoice units differ");
  assert.equal((await call("memory_search", { params: { terms: ["quartz"] }, audience: "project" })).items.length, 0);
  const catalog = await call("thoughtbox_search", { code: "async () => Object.keys(catalog.operations.memory)" });
  assert.ok(catalog.result.includes("search") && !catalog.result.includes("capture"));
  const execute = code => call("thoughtbox_execute", { code });
  const saved = await execute("async () => { const {items} = await tb.memory.search({terms:['invoice'], audience:'project'});" +
      "const {ref,range} = items[0]; await tb.vars.set('evidence', {ref,range}); return ref }");
  assert.equal(saved.result, search.items[0].ref);
  const opened = await execute("async () => { const {ref,range:[lo,hi]} = await tb.vars.get('evidence');" +
      "return (await tb.memory.read({ref,lo,hi,encoding:'text',audience:'project'})).items[0].value }");
  assert.equal(opened.result, "Invoice units differ");
  assert.match((await execute("async () => tb.vars.set('body',{text:'sensitive'})")).error, /handles/);
  assert.match((await execute("async () => { await tb.memory.report({kind:'observation',text:'one',requestId:'1'});" +
    "return tb.memory.report({kind:'observation',text:'two',requestId:'2'}) }")).error, /One mutation/);
  const grantId = JSON.parse(readFileSync(reader, "utf8")).grant;
  python(["revoke", state], { grant: grantId });
  await assert.rejects(call("memory_sessions", { params: {} }), /UNAUTHENTICATED/);
});

test("native MCP and Code Mode enforce the same grapheme boundaries after restart", async t => {
  const { state, cwd, grant } = fixture(t);
  python(["init", state, cwd], { enabled: ["capture", "bodies", "publish", "team", "model"] });
  const writer = connect(grant("producer", ["observer"], {
    host: "claude", classes: ["message"], bodies: ["message"], standing: ["message"],
  }), cwd);
  const reader = grant("consumer", ["reader"], { host: "codex", destination: "model", projectRead: true });
  const stop = await broker(t, state);
  const prefix = "ledger " + " ".repeat(65528);
  const text = prefix + "€e\u0301👩🏽‍🔧";
  const privateCopy = await writer("capture", { kind: "message", text });
  await stop();
  await broker(t, state);
  const call = await client(t, cwd, reader);
  const audience = "project";
  const [{ ref }] = (await call("memory_search", { params: { terms: ["ledger"] }, audience })).items;
  assert.notEqual(ref, privateCopy.ref);
  const read = (lo, hi, encoding = "text") => call("memory_read", { params: { ref, lo, hi, encoding }, audience });
  const execute = (lo, hi) => call("thoughtbox_execute", {
    code: "async () => tb.memory.read(" + JSON.stringify({ ref, lo, hi, encoding: "text", audience }) + ")",
  });
  for (const [lo, hi] of [[65536, 65536], [65538, 65539], [65539, 65541], [65539, 65539], [65541, 65545]]) {
    await assert.rejects(read(lo, hi), /BYTE_BOUNDARY/);
    const answer = await execute(lo, hi);
    assert.match(answer.error, /BYTE_BOUNDARY/);
    assert.equal(answer.result, null);
  }
  assert.equal((await execute(65538, 65541)).result.items[0].value, "e\u0301");
  assert.equal((await read(65541, 65541)).items[0].value, "");
  const bytes = Buffer.from(text);
  const parts = [];
  for (const [lo, hi] of [[0, 65536], [65536, 65539], [65539, bytes.length]]) {
    const item = (await read(lo, hi, "base64")).items[0];
    assert.deepEqual(item.range, [lo, hi]);
    parts.push(Buffer.from(item.value, "base64"));
  }
  assert.deepEqual(Buffer.concat(parts), bytes);
});

for (const pair of [["standalone", "standalone"], ["bundled", "bundled"], ["standalone", "bundled"]]) {
  test(pair.join(" + ") + " writers reject competing successors and preserve independent appends", async t => {
    const { cwd } = fixture(t);
    writeFileSync(join(cwd, ".claude/decision-wiki.json"), JSON.stringify({
      version: 1, modules: { payments: { globs: ["src/**"] } },
    }));
    enableProject(cwd, "http://127.0.0.1:1");
    const wiki = openWiki(cwd);
    const entry = { modules: ["payments"], statement: "Original", rationale: "Unit precision", reversal: "Review" };
    const first = wiki.record(entry);
    const original = readFileSync(join(cwd, first.path));
    const cli = resolve(import.meta.dirname, "../packages/decision-wiki/src/cli.ts");
    const pluginPath = pathToFileURL(join(plugin, "wiki.mjs")).href;
    const write = (variant, statement, supersedes) => run(process.execPath, variant === "standalone"
      ? [cli, "-C", cwd, "decide", "--module", "payments", "--statement", statement,
        "--rationale", entry.rationale, "--reversal", entry.reversal,
        ...(supersedes ? ["--supersedes", supersedes] : [])]
      : ["--input-type=module", "--eval",
        "const { openWiki } = await import(process.argv[1]); openWiki(process.cwd()).record(JSON.parse(process.argv[2]));",
        pluginPath, JSON.stringify({ ...entry, statement, supersedes })],
    { cwd, timeout: 10000 });
    const attempts = await Promise.allSettled(pair.map((kind, i) => write(kind, "Contender " + i, first.id)));
    const failed = attempts.filter(a => a.status === "rejected");
    assert.equal(failed.length, 1);
    assert.match(failed[0].reason.stderr, /already superseded/);
    const saved = wiki.decision(first.id);
    assert.equal(saved.supersededBy, "D-0002");
    assert.equal(wiki.decision(saved.supersededBy).sections.Statement,
      "Contender " + attempts.findIndex(a => a.status === "fulfilled"));
    await Promise.all(pair.map((kind, i) => write(kind, "Independent " + i)));
    const index = JSON.parse(readFileSync(join(cwd, "decisions/.index.json"), "utf8"));
    assert.deepEqual(Object.keys(index), ["D-0001", "D-0002", "D-0003", "D-0004"]);
    assert.deepEqual(readFileSync(join(cwd, first.path)), original);
    const { context } = openWiki(cwd).read("payments");
    assert.match(context, /Independent 0/);
    assert.match(context, /Independent 1/);
  });
}

for (const host of ["claude", "codex"]) {
  test(host + " blocks parallel changes, advances covered requests only on host return, then permits without reply", async t => {
    const { state, cwd } = fixture(t);
    const config = { version: 1, modules: {
      service: { globs: ["src/**"], gate: true }, nested: { globs: ["src/api/**"] }, ui: { globs: ["ui/**"] },
    } };
    writeFileSync(join(cwd, ".claude/decision-wiki.json"), JSON.stringify(config));
    enableProject(cwd, "http://127.0.0.1:1");
    const wiki = openWiki(cwd);
    for (const module of ["service", "*", "nested", "ui"]) {
      wiki.record({ modules: [module], statement: "Rule " + module, rationale: "Because " + module,
        reversal: "Unless " + module });
    }
    const profile = trial("init", state, cwd, host, "session", "service");
    const stop = await broker(t, state);
    const path = join(cwd, "src/api/target.js");
    mkdirSync(join(cwd, "src/api"), { recursive: true });
    writeFileSync(path, "old");
    const args = { session_id: "session", cwd, ...(host === "codex" ? { turn_id: "turn" } : {}) };
    const hook = (event, input) => {
      const value = execFileSync(process.execPath, [join(plugin, "wiki.mjs"), "hook", event],
        { env: { ...process.env, UNICOMPLEX_COORDINATION: profile }, input: JSON.stringify({ ...args, ...input }),
          encoding: "utf8" });
      return value.trim() ? JSON.parse(value) : null;
    };
    const pre = (id, file = path) => {
      const out = hook("pre-tool-use", { tool_use_id: id, tool_name: "Edit", tool_input: { file_path: file } });
      if (!out) return null;
      assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
      return out.hookSpecificOutput.additionalContext ?? out.hookSpecificOutput.permissionDecisionReason;
    };
    const returned = (id, text) => host === "codex" ? hook("pre-model-request", {}) :
      hook("post-tool-batch", { tool_calls: [{ tool_use_id: id, tool_response: text }] });
    const initial = pre("one");
    assert.match(initial, /Unless nested/);
    assert.match(initial, /Unless \*/);
    returned("one", initial);
    assert.equal(pre("one-ok"), null);
    const id = trial("open", state, "first unit question");
    const question = pre("two");
    assert.match(question, /first unit question/);
    assert.match(question, /Because service/);
    assert.match(question, /Unless nested/);
    assert.match(question, /Unless \*/);
    assert.match(pre("sibling"), /still being delivered/);
    assert.equal(readFileSync(path, "utf8"), "old");
    const second = trial("open", state, "second unit question");
    returned("two", question);
    const updated = pre("three");
    assert.match(updated, /second unit question/);
    returned("three", updated);
    assert.equal(pre("three-ok"), null);
    assert.equal(JSON.parse(trial("list", state)).items.length, 2);
    writeFileSync(path, "new");
    trial("ack", state, id);
    trial("ack", state, second);
    trial("ack", state, trial("open", state, "seen before edit"));
    assert.equal(pre("ack-before"), null);
    assert.equal(readFileSync(path, "utf8"), "new");
    assert.equal(hook("stop", {}).decision, "block");
    assert.equal(hook("stop", {}), null);
    assert.equal(JSON.parse(trial("list", state)).items.length, 0);
    await stop();
    assert.match(pre("offline"), /scoped message check is unavailable/);
    assert.ok(existsSync(path));
  });
}

// Real WorkspaceCell, command validation, routing and reducer. Only the
// Durable Object storage and HTTP transport are local test adapters.
function localHub(t, temp) {
  const db = new DatabaseSync(join(temp, "cell.sqlite"));
  t.after(() => db.close());
  const cell = new WorkspaceCell({ storage: {
    transactionSync: fn => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    },
    sql: { exec(sql, ...args) {
      const rows = db.prepare(sql).all(...args);
      return { toArray: () => rows, one: () => rows[0] };
    } },
  } });
  const req = async (id, path, payload) => {
    const response = await cell.fetch(new Request("http://local/v1/workspaces/" + id + "/" + path,
      payload ? { method: "POST", body: JSON.stringify(payload) } : {}));
    const reply = await response.json();
    assert.equal(response.status, 200, JSON.stringify(reply));
    return reply;
  };
  const router = createRoutedHubHandler({
    registry: createBackendRegistry(join(temp, "registry")),
    inner: { handle() { throw new Error("unexpected fallback"); } },
    transport: {
      command: (id, payload) => req(id, "commands", payload),
      query: (id, operation, actorId, payload) => req(id, "queries", { operation, actorId, payload }),
      snapshot: id => req(id, "snapshot"),
      events: (id, after, limit) => req(id, "events?after=" + after + "&limit=" + limit),
    },
  });
  return (op, { agentId, ...args }) => router.handle(agentId, HUB_SDK_METHODS[op], args);
}

test("celld journal membership and both channels survive a lost post reply without a duplicate", async t => {
  const { state, cwd, temp, grant } = fixture(t);
  const hub = localHub(t, temp);
  const cmd = id => ({ id, teamRunId: "fixture-team" });
  const { workspaceId } = await hub("createWorkspace", { agentId: "A", backend: "celld",
    name: "lab", description: "fixture", command: cmd("workspace") });
  const a = { agentId: "A", workspaceId }, b = { agentId: "B", workspaceId };
  await hub("joinWorkspace", { ...b, command: cmd("join") });
  const { problem } = await hub("createProblem", { ...a, title: "Invoices", description: "Consumer", command: cmd("task") });
  await hub("claimProblem", { ...b, problemId: problem.id, command: cmd("claim") });
  python(["init", state, cwd], { enabled: ["coordination", "journal", "capture", "sql"],
    intervalMs: 30000, windowMs: 120000, workspace: workspaceId, bridge: "workspace", sourceEpoch: "one", startAfter: 4 });
  const A = connect(grant("A", ["coordinator", "publisher", "bridge"], { hubAgent: "A", teamRun: "fixture-team" }), cwd);
  const B = connect(grant("B", ["participant", "bridge", "reader", "importer"], {
    hubAgent: "B", teamRun: "fixture-team", classes: ["journal"] }), cwd);
  await broker(t, state);
  await A("family", { family: "units", owner: "A", suite: "round" });
  await A("assign", { work: "bill", modules: ["invoice"], generation: 0, owner: "B", channel: problem.id,
    lease: Date.now()+120000 });
  await B("xref", { work: "bill", family: "units", property: "amount", relation: "intent" });
  await B("queueIntent", { work: "bill", replace: true, readScopes: ["invoice"] });
  assert.equal((await drain(B, hub)).stored, 1);
  const change = await A("signal", { family: "units", properties: ["amount"], summary: "Changed units",
    opening: "Will invoice still work?" });
  const { exchange, request } = change.stakeholders[0];
  await assert.rejects(drain(A, async (op, args) => {
    const response = await hub(op, args);
    if (op === "postMessage") throw new Error("lost response");
    return response;
  }), /lost response/);
  assert.equal((await drain(A, hub)).stored, 2);
  assert.equal((await drain(A, hub)).stored, 0);
  const contact = (await A("contacts")).items[0];
  const impact = JSON.parse(contact.impact);
  assert.equal(impact.targetAgentId, "B");
  await B("send", { exchange, reply: request, message: "Stay pinned to old endpoint", disposition: "stay_pinned" });
  await drain(B, hub);
  const conversation = await hub("readChannel", { ...a, problemId: problem.id });
  assert.deepEqual(conversation.messages.map(m => m.agentId), ["A", "B"]);
  assert.ok(conversation.messages[1].content.includes("Stay pinned"));
  assert.equal((await hub("listImpacts", b)).impacts[0].status, "pending");
  const imported = await importJournal(B, hub);
  assert.equal(imported.after, 9); // declaration, message, change + impact, reply
  assert.equal((await importJournal(B, hub)).after, 9);
  assert.equal((await B("query", { sql: "SELECT count(*) AS n FROM events" })).items[0].n, 5);
  await assert.rejects(hub("readWorkspaceEvents", { workspaceId, agentId: "outsider" }));
});

for (const host of ["codex", "claude"]) {
  test(host + " native opt-in observer records unassigned attempts and returns without claiming execution", async t => {
    const { state, cwd, grant, temp } = fixture(t);
    python(["init", state, cwd], { enabled: ["capture", "observe", "publish", "team"] });
    const classes = ["start", "resume", "reset", "proposal", "attempt", "return", "stop", "end"];
    const profile = grant("primary", ["observer", "reader"], { host, classes, standing: classes });
    const child = grant("primary-child", ["observer"], { host, session: "primary", child: "kid",
      principal: "primary", classes });
    const successor = grant("later", ["reader"], { projectRead: true });
    await broker(t, state);
    const hooks = JSON.parse(execFileSync(process.execPath, [resolve(import.meta.dirname, "memory-hooks.mjs"), host],
      { encoding: "utf8" })).hooks;
    const observer = join(plugin, "memory-observer.mjs");
    const fire = (event, input = {}, actor = profile) => {
      assert.ok(hooks[event], "callback is installed by the opt-in example");
      const output = execFileSync(process.execPath, [observer, host], {
        env: { ...process.env, UNICOMPLEX_OBSERVER_PROFILE: actor },
        input: JSON.stringify({ cwd, hook_event_name: event, session_id: "primary",
          transcript_path: join(temp, "PrivateCanary.txt"), ...input }),
        encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
      });
      assert.equal(output, "", "observer cannot modify host decisions or add model context");
    };
    const read = connect(profile, cwd);
    fire("SessionStart", { source: "startup" }, "");
    assert.equal((await read("sessions")).items.length, 0);
    fire("SessionStart", { source: "startup" });
    const turn = host === "codex" ? { turn_id: "private-turn" } : { prompt_id: "private-prompt" };
    const tool = { ...turn, tool_use_id: "private-call",
      tool_name: host === "codex" ? "Bash" : "Write", tool_input: { content: "PrivateCanary" } };
    fire("PreToolUse", tool);
    fire("PreToolUse", tool);
    const returned = { ...tool, tool_use_id: "private-next",
      ...(host === "codex" ? { tool_name: "apply_patch", parent_tool_use_id: tool.tool_use_id } : {}) };
    fire("PreToolUse", returned);
    fire("PostToolUse", { ...returned, tool_response: { originalFile: "PrivateCanary" } });
    fire("Stop", { ...turn, last_assistant_message: "PrivateCanary" });
    fire("PreToolUse", { ...tool, tool_use_id: "kid-call", agent_id: "kid" }); // wrong permit
    fire("PreToolUse", { ...tool, tool_use_id: "kid-call", agent_id: "kid" }, child);
    fire("PreToolUse", { ...tool, tool_use_id: "other-call", session_id: "other" });
    if (host === "claude") fire("SessionEnd");
    const sessions = await read("sessions");
    assert.equal(sessions.items.length, 2);
    const session = sessions.items.find(s => !s.child);
    assert.equal(session.coverage, "partial");
    assert.equal(session.task_ref, null);
    const local = await read("turns", { session: session.session_ref, verbatim: true });
    const project = connect(successor, cwd);
    const opts = { audience: "project" };
    const team = (await project("sessions", {}, opts)).items;
    assert.equal(team.length, 1);
    const shared = await project("turns", { session: team[0].session_ref, verbatim: true }, opts);
    assert.notEqual(shared.items[1].turn_ref, local.items[1].turn_ref);
    for (const response of [shared, local]) {
      const { members, incompleteCalls, status } = response.items[1];
      assert.equal(status, "partial");
      assert.deepEqual(members.map(m => m.kind), ["proposal", "proposal", "return", "stop"]);
      assert.equal(incompleteCalls.length, 2);
      assert.equal(members[1].action, members[2].action);
      assert.equal(members[2].witness.execution, "unknown");
      assert.equal(members[1].witness.hasNativeTurn, host === "codex");
      assert.equal(members[1].witness.hasPromptId, host === "claude");
      if (host === "codex") assert.equal(members[1].witness.parentCall, members[0].call);
      assert.doesNotMatch(JSON.stringify(response), /PrivateCanary|private-(call|turn|prompt|next)/);
    }
    const actions = (await project("actions", {}, opts)).items;
    assert.deepEqual(actions.map(a => a.result), ["unknown", "unknown"]);
    assert.ok(actions.every(a => a.grounding_status === "unreported"));
  });
}
