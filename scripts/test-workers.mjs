import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import express from "express";
import { requireHostToken } from "../src/http/host-access.ts";
import { connectHub } from "../plugins/unicomplex-impact/hub.mjs";
import { enableProject, projectLocation, supervisorActivity } from "../plugins/unicomplex-impact/project.mjs";
import { openWiki } from "../plugins/unicomplex-impact/wiki.mjs";
import { findHostCodex } from "./host-codex.mjs";
import { activity, hostCommand, launchHost } from "./supervisor.mjs";
import { bind, createBridge, notices, pending } from "./workers/bridge.mjs";
import { observeClaude } from "./workers/clients.mjs";
import { checkHooks, codexArgs, codexSession } from "./workers/codex.mjs";
import { snapshot } from "./workers/guest.mjs";
import { installWorkerHistory, protectWorkerHistory } from "./workers/history.mjs";
import { hostKey, protectedHub } from "./workers/host.mjs";
import { manager, savedWorkers } from "./workers/manager.mjs";
import { assignment, path } from "./workers/protocol.mjs";
import { inspectBundle } from "./workers/review.mjs";
import { verifyIdentity } from "./workers/sandvault.mjs";

function temp(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "uc-test-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const spec = { client: "codex", title: "Review", task: "Check the service", readScopes: ["src"], writeScopes: ["src/api"], contractRefs: ["service"] };
function environment(t, key, value) {
  const previous = process.env[key];
  process.env[key] = value;
  t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
}
const create = () => ({ ...spec, workspaceId: randomUUID(), teamRunId: randomUUID(), id: randomUUID(),
  agentId: randomUUID(), problemId: randomUUID(), leaseUntil: new Date(Date.now() + 60000).toISOString() });
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.email=test@example.invalid", "-c", "user.name=Test",
  "-c", "commit.gpgSign=false", ...args], { cwd, encoding: "utf8" }).trim();
function checkout(cwd) {
  git(cwd, "init", "-q", "-b", "fixture");
  mkdirSync(join(cwd, "src/api"), { recursive: true });
  writeFileSync(join(cwd, "src/api/value"), "first\n");
  git(cwd, "add", "src");
  git(cwd, "commit", "-qm", "Fixture");
  return git(cwd, "rev-parse", "HEAD");
}

test("the host key stays private and outside the project", t => {
  const cwd = temp(t);
  environment(t, "UNICOMPLEX_STATE_DIR", temp(t));
  const unsafe = join(cwd, "key");
  environment(t, "UNICOMPLEX_HUB_TOKEN_FILE", unsafe);
  assert.throws(() => hostKey(cwd, true), /outside/);
  assert.equal(existsSync(unsafe), false);
  process.env.UNICOMPLEX_HUB_TOKEN_FILE = join(process.env.UNICOMPLEX_STATE_DIR, "key");
  const key = hostKey(cwd, true);
  assert.deepEqual(hostKey(cwd, true), key);
  chmodSync(key.file, 0o644);
  assert.throws(() => hostKey(cwd), /private/);
});

test("activity distinguishes unobserved host activity, guest runs and interrupted work", t => {
  const cwd = temp(t);
  environment(t, "UNICOMPLEX_STATE_DIR", temp(t));
  enableProject(cwd);
  const project = { cwd };
  const workers = [{ guest: { user: "guest" }, activity: { completedRuns: 2, modelTurns: 7, tools: 5, incompleteRuns: 1 } }];
  assert.equal(activity(project, workers).host, null);
  environment(t, "UNICOMPLEX_SUPERVISOR", projectLocation(cwd).id);
  environment(t, "UNICOMPLEX_SUPERVISOR_CLIENT", "codex");
  supervisorActivity(cwd, "pre-model-request", {});
  supervisorActivity(cwd, "pre-tool-use", { tool_input: { command: "never store this" } });
  supervisorActivity(cwd, "pre-tool-use", { agent_id: "another" });
  const report = activity(project, workers);
  assert.deepEqual(report.sandvault, { workers: 1, completedRuns: 2, modelTurns: 7, tools: 5 });
  assert.deepEqual({ ...report.host[0] }, { client: "codex", requests: 1, tools: 1, stops: 0 });
  assert.equal(report.incompleteRuns, 1);
  assert.ok(!JSON.stringify(report).includes("never store this"));
});

test("the protected Hub rejects unsigned requests on every transport and limits dashboard access to reads", async t => {
  const key = join(temp(t), "key");
  writeFileSync(key, "invalid");
  assert.throws(() => requireHostToken(key), /Invalid/);
  const token = randomBytes(32).toString("hex");
  writeFileSync(key, token);
  const app = express();
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const url = origin + "/mcp/modern";
  await assert.rejects(protectedHub(url, token), /Unprotected/);
  app.use(requireHostToken(key));
  let available = true;
  app.get("/health/coordination", (_req, res) => res.sendStatus(available ? 200 : 503));
  app.use((_req, res) => res.json({ server: { name: "unicomplex" }, endpoints: ["/health/coordination"] }));
  await protectedHub(url, token);
  available = false;
  await assert.rejects(protectedHub(url, token), /coordination backend/);
  available = true;
  await assert.rejects(protectedHub(url, "a".repeat(64)), /authentication/);
  assert.equal((await fetch(origin + "/health")).status, 200);
  assert.throws(() => connectHub("http://example.com/mcp/modern", token), /local/);
  const credential = await (await fetch(origin + "/dashboard/access", { method: "POST", headers: { authorization: "Bearer " + token } })).json();
  const headers = { authorization: "Basic " + Buffer.from("viewer:" + credential.password).toString("base64") };
  for (const route of ["/dashboard", "/events", "/hub/workspaces", "/hub/workspaces/w/snapshot"]) {
    assert.equal((await fetch(origin + route, { headers })).status, 200);
    assert.equal((await fetch(origin + route, { method: "POST", headers })).status, 401);
  }
  for (const route of ["/dashboard/access", "/info", "/hub/api", "/mcp", "/mcp/modern"]) {
    assert.equal((await fetch(origin + route, { headers })).status, 401);
    assert.equal((await fetch(origin + route, { method: "POST", headers })).status, 401);
  }
});

test("only the supervisor chooses runtime, identity and endpoint", () => {
  for (const p of ["../escape", "./src", "/tmp/src", "src/**", "src//a", "src/.git/config", "src\n*** Delete File: x", "C:\\dir"]) {
    assert.equal(path.safeParse(p).success, false, p);
  }
  for (const client of ["host", "claude; echo", ""]) assert.throws(() => assignment.parse({ ...spec, client }));
  for (const field of ["command", "env", "sv", "cwd", "agentId", "workspaceId", "url", "session", "profile"]) {
    assert.throws(() => assignment.parse({ ...spec, [field]: "invalid" }));
  }
  const host = userInfo().username;
  const guest = { user: "sandvault-" + host, root: "/Users/Shared/sv-" + host, profile: "default", sandboxed: true };
  assert.equal(verifyIdentity(guest), guest);
  for (const changed of [{ user: host }, { root: "/" }, { profile: "other" }, { sandboxed: false }, { sandboxed: undefined }]) {
    assert.throws(() => verifyIdentity({ ...guest, ...changed }), /Unverified/);
  }
  const project = { cwd: "/path with spaces", url: "http://127.0.0.1:1731/mcp/modern" };
  const codex = hostCommand("codex", project);
  assert.ok(codex.includes("agents.enabled=false") && codex.includes("features.multi_agent_v2=false"));
  assert.ok(codex.includes('mcp_servers.unicomplex_supervisor.required=true'));
  const claude = hostCommand("claude", project);
  assert.equal(claude[claude.indexOf("--disallowedTools") + 1], "Agent");
  assert.ok(claude.at(-1).includes("UNICOMPLEX_HUB_TOKEN"));
});

test("invalid explicit host path stops setup and launch before spawning", t => {
  const cwd = temp(t);
  environment(t, "CODEX_BIN", join(cwd, "missing"));
  assert.equal(findHostCodex(), undefined);
  assert.throws(() => execFileSync(process.execPath, [join(import.meta.dirname, "host-codex.mjs")],
    { encoding: "utf8", stdio: "pipe" }), /CODEX_BIN/);
  assert.throws(() => launchHost("codex", { cwd, managed: true }), /CODEX_BIN/);
});

test("Codex accepts only the exact verified hooks and launches a stdio server with no saved trust", () => {
  const config = {
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "verified", timeout: 30, additionalContextLimit: 0 }] }] },
    mcp: { command: "node", args: ["guest", "mcp"] },
  };
  const h = { key: "session.key", currentHash: "verified-hash", source: "sessionFlags", enabled: true, async: false,
    matcher: "Bash", eventName: "preToolUse", handlerType: "command", command: "verified", timeoutSec: 30,
    additionalContextLimit: 0, trustStatus: "untrusted" };
  const result = hooks => ({ hooks, errors: [], warnings: [] });
  const inspected = checkHooks(config, result([h]), false);
  const trusted = { ...h, trustStatus: "trusted" };
  assert.deepEqual(checkHooks(config, result([trusted]), true), [trusted]);
  assert.throws(() => checkHooks(config, result([h]), true), /untrusted/);
  for (const changed of [{ command: "other" }, { source: "project" }, { matcher: "other" },
    { timeoutSec: 2 }, { additionalContextLimit: 5 }, { async: true }, { enabled: false }]) {
    assert.throws(() => checkHooks(config, result([{ ...h, ...changed }]), false), /Unexpected/);
  }
  assert.throws(() => checkHooks(config, result([h, h]), false));
  const initial = codexArgs(config);
  const cmd = codexArgs(config, inspected);
  assert.ok(!initial.some(s => s.includes("trusted_hash")));
  assert.ok(cmd.includes('hooks.state={"session.key"={trusted_hash="verified-hash"}}'));
  assert.deepEqual(cmd.slice(0, 2), ["app-server", "--stdio"]);
  assert.ok(cmd.includes("agents.enabled=false") && cmd.includes("memories.use_memories=false"));
  assert.ok(!cmd.some(arg => arg.includes("danger") || arg.includes("bypass")));
});

test("Claude reports model and full input usage without fabricating missing counters", () => {
  const result = {};
  observeClaude({ type: "system", subtype: "init", model: "example", session_id: "id" }, result);
  assert.equal(result.model, "example");
  observeClaude({ type: "result", is_error: false, result: "ok" }, result);
  assert.equal(result.complete, true);
  assert.equal(result.usage, undefined);
  observeClaude({ type: "result", is_error: false, result: "ok", usage: {
    input_tokens: 10, output_tokens: 4, cache_read_input_tokens: "20",
  } }, result);
  assert.equal(result.usage, undefined);
  observeClaude({ type: "result", is_error: false, result: "ok", usage: {
    input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 20, output_tokens: 7,
  } }, result);
  assert.deepEqual(result.usage, { input: 35, cached: 20, output: 7 });
});

test("Codex verifies bindings on fresh turns and resumes, keeps the external sandbox and rejects extra requests", async () => {
  const session = randomUUID();
  const cwd = "/fixture";
  const config = { hooks: {}, mcp: { command: "node", args: ["adapter"] } };
  const job = { session, prompt: "report" };
  const inputs = [];
  const application = (binding = session, extra = []) => {
    const result = (id, result) => ({ id, result });
    const messages = [result(1, {}), result(2, { config: { agents: { enabled: false },
      mcp_servers: { unicomplex_worker: { enabled: true, ...config.mcp } } } }),
      result(3, { data: [{ hooks: [], errors: [], warnings: [] }] }),
      result(5, { cwd, model: "example", thread: { id: binding } }), result(6, { turn: { id: "turn" } }), ...extra,
      { method: "item/completed", params: { threadId: session, turnId: "turn", item: { type: "commandExecution" } } },
      { method: "item/completed", params: { threadId: session, turnId: "turn", item: { type: "agentMessage", text: "done" } } },
      { method: "turn/completed", params: { threadId: session, turn: { id: "turn", status: "completed" } } }];
    return { stdin: { write: line => inputs.push(JSON.parse(line)) }, stdout: Readable.from(messages.map(m => JSON.stringify(m) + "\n")) };
  };
  for (const resume of [false, true]) {
    const result = await codexSession(application(), cwd, config, { ...job, resume });
    assert.equal(result.complete, true);
    assert.equal(result.answer, "done");
    assert.equal(result.model, "example");
    assert.equal(result.usage, undefined);
    assert.equal(result.tools, 1);
    assert.equal(inputs.at(-2).method, resume ? "thread/resume" : "thread/start");
    assert.equal(inputs.at(-2).params.threadId, resume ? session : undefined);
    assert.equal(inputs.at(-1).params.threadId, session);
    assert.equal(inputs.at(-1).params.sandboxPolicy.type, "externalSandbox");
  }
  const usage = (threadId, turnId, inputTokens) => ({ method: "thread/tokenUsage/updated", params: {
    threadId, turnId, tokenUsage: { total: { inputTokens, cachedInputTokens: 15, outputTokens: 3 } },
  } });
  const observed = await codexSession(application(session, [
    usage(session, "turn", 20), usage(session, "turn", 25), usage(session, "previous", 50),
    usage("different", "turn", 55), usage(session, "turn", -1),
  ]), cwd, config, job);
  assert.deepEqual(observed.usage, { input: 25, cached: 15, output: 3 });
  await assert.rejects(codexSession(application("another"), cwd, config, { ...job, resume: true }), /binding/);
  await assert.rejects(codexSession(application(session, [{ id: 15, method: "item/commandExecution/requestApproval" }]),
    cwd, config, job), /Unexpected/);
});

test("join the existing workspace once and retry a lost intent response with its original command", async () => {
  const w = { ...create(), agentId: undefined, problemId: undefined };
  const calls = [];
  const hub = async (method, args) => {
    calls.push({ method, args });
    if (method === "register") return { agentId: "guest" };
    assert.equal(args.agentId, "guest");
    assert.equal(args.workspaceId, w.workspaceId);
    if (method === "createProblem") return { problem: { id: "problem" } };
    if (method === "declareWorkIntent") {
      if (calls.length === 5) throw new Error("Connection lost");
      return { intent: { ...args, generation: 1 } };
    }
    return {};
  };
  const snapshots = [];
  const store = () => snapshots.push(structuredClone(w));
  await assert.rejects(bind(hub, w, store), /Connection lost/);
  await bind(hub, w, store);
  assert.equal(calls.filter(c => c.method === "register").length, 1);
  assert.equal(calls.filter(c => c.method === "createProblem").length, 1);
  assert.deepEqual(calls.filter(c => c.method === "joinWorkspace").map(c => c.args.command.id),
    [calls[1].args.command.id, calls[1].args.command.id]);
  assert.deepEqual(calls.at(-1), calls[4]);
  assert.equal(snapshots.at(-1).generation, 1);
});

test("a guest cannot impersonate another worker, publish, acknowledge without discussion or escape its channel", async () => {
  const w = create();
  const messages = [];
  const impact = { impactId: "ours", targetAgentId: w.agentId, targetProblemId: w.problemId, changeId: "change", status: "pending" };
  const hub = async (method, args) => {
    assert.equal(args.workspaceId, w.workspaceId);
    assert.equal(args.agentId, w.agentId);
    if (args.problemId) assert.equal(args.problemId, w.problemId);
    switch (method) {
      case "listImpacts": return { impacts: [impact, { ...impact, targetAgentId: "stranger" }, { ...impact, targetProblemId: "other" }] };
      case "readWorkspaceEvents": return { events: args.after ?
        [{ sequence: 2, type: "work_change_recorded", data: { change: { changeId: "change" } } }] :
        [{ sequence: 1, type: "unrelated" }] };
      case "readChannel": return { messages };
      case "postMessage": {
        const message = { id: "m", content: args.content, agentId: w.agentId };
        messages.push(message);
        return { message };
      }
      case "acknowledgeImpact": impact.status = "acknowledged"; return { impact };
      default: throw new Error("Unexpected method " + method);
    }
  };
  const call = createBridge(hub, w, () => {});
  for (const tool of ["register", "launch_worker", "thoughtbox_execute", "git", "constructor", "record_decision"]) {
    await assert.rejects(call(tool, {}), /Unknown/);
  }
  await assert.rejects(call("inbox", { agentId: "other" }));
  await assert.rejects(call("read_impact", { impactId: "other" }), /pending/);
  await assert.rejects(call("report_change", { summary: "x", severity: "blocking", scopes: ["src/api-other"] }), /assigned/);
  assert.deepEqual(await pending(hub, w), [impact]);
  const ack = { impactId: "ours", disposition: "accepted", note: "Confirmed" };
  await assert.rejects(call("acknowledge", ack), /Read/);
  const read = await call("read_impact", { impactId: "ours" });
  assert.equal(read.change.changeId, "change");
  await assert.rejects(call("acknowledge", ack), /Discuss/);
  await call("reply", { impactId: "ours", content: "Verified the change." });
  await call("acknowledge", ack);
  assert.deepEqual(await call("inbox", {}), []);
});

test("answer only questions read for this impact and wake again for follow-ups after acknowledgment", async () => {
  const w = create();
  const impactId = "ours";
  const question = messageId => ({ messageId, recipientAgentId: w.agentId });
  const impact = { impactId, targetAgentId: w.agentId, targetProblemId: w.problemId, changeId: "change",
    sourceAgentId: "source", status: "pending", openQuestions: [question("first"), question("second")] };
  const messages = [{ id: "first", impactId }, { id: "second", impactId }];
  const hub = async (method, args) => {
    switch (method) {
      case "listImpacts":
        assert.equal(args.needsAttention, true);
        return { impacts: [impact] };
      case "readWorkspaceEvents":
        return { events: [{ type: "work_change_recorded", data: { change: { changeId: "change" } } }] };
      case "readChannel":
        return { messages: args.messageId ? messages.filter(m => m.id === args.messageId) : messages.slice(-1) };
      case "postMessage": {
        assert.equal(args.impactId, impactId);
        const message = { id: randomUUID(), impactId, agentId: w.agentId, content: args.content, replyTo: args.replyTo };
        messages.push(message);
        impact.openQuestions = impact.openQuestions.filter(q => q.messageId !== message.replyTo);
        return { message };
      }
      case "acknowledgeImpact": impact.status = "acknowledged"; return { impact };
      default: throw new Error("Unexpected method " + method);
    }
  };
  const call = createBridge(hub, w, () => {});
  const reply = { impactId, content: "Checked." };
  const ack = { impactId, disposition: "accepted", note: "Reviewed." };
  await assert.rejects(call("reply", reply), /Read/);
  const view = await call("read_impact", { impactId });
  assert.deepEqual(view.messages.map(m => m.id).sort(), ["first", "second"]);
  await assert.rejects(call("reply", reply), /replyTo/);
  await assert.rejects(call("reply", { ...reply, replyTo: "unrelated" }), /replyTo/);
  assert.equal((await call("reply", { ...reply, replyTo: "first" })).replyTo, "first");
  await assert.rejects(call("acknowledge", ack), /Answer/);
  assert.equal((await call("reply", reply)).replyTo, "second");
  await call("acknowledge", ack);
  assert.deepEqual(await pending(hub, w), []);
  impact.openQuestions.push(question("follow-up"));
  messages.push({ id: "follow-up", impactId });
  assert.deepEqual(notices(w, await pending(hub, w)), [impactId, "follow-up"]);
  await assert.rejects(call("reply", reply), /Read/);
  await call("read_impact", { impactId });
  assert.equal((await call("reply", reply)).replyTo, "follow-up");
  assert.deepEqual(await pending(hub, w), []);
});

test("both clients hold every parallel first write and require their own model boundary, including after compaction", async t => {
  const cwd = temp(t);
  environment(t, "UNICOMPLEX_STATE_DIR", join(cwd, "state"));
  mkdirSync(join(cwd, ".claude"));
  const config = join(cwd, ".claude/decision-wiki.json");
  writeFileSync(config, JSON.stringify({ version: 1, modules: {
    service: { globs: ["src/**"] }, api: { globs: ["src/api/**"], gate: true },
  } }));
  enableProject(cwd);
  const wiki = openWiki(cwd);
  for (const module of ["*", "service", "api"]) wiki.record({ modules: [module], statement: "rule " + module,
    rationale: "why " + module, reversal: "unless " + module });
  for (const client of ["codex", "claude"]) {
    const w = { ...create(), cwd, client, wiki: true };
    const call = createBridge(async method => { assert.equal(method, "listImpacts"); return { impacts: [] }; }, w, () => {});
    const session_id = randomUUID();
    const invoke = (event, rest) => call("hook", { session_id, event, ...rest });
    const turn = client === "codex" ? { turn_id: "turn" } : {};
    const edit = (tool_use_id, paths = ["src/api/value"]) => invoke("pre-tool-use", { tool_use_id, paths, ...turn });
    await assert.rejects(edit("early"), /startup/);
    await invoke("session-start");
    await assert.rejects(invoke("session-start", { session_id: randomUUID() }), /session/);
    await assert.rejects(edit("scope", ["src/other"]), /outside/);
    await assert.rejects(edit("escape", ["../src/api/value"]));
    const attempts = await Promise.all([edit("first"), edit("second"), edit("third")]);
    assert.ok(attempts.every(a => a.hookSpecificOutput.permissionDecision === "deny"));
    const first = attempts[0].hookSpecificOutput;
    const payload = first.additionalContext ?? first.permissionDecisionReason;
    for (const module of ["*", "service", "api"]) {
      assert.ok(payload.includes("why " + module) && payload.includes("unless " + module));
    }
    if (client === "codex") {
      await invoke("pre-model-request", { turn_id: "other" });
      assert.equal((await edit("fourth")).hookSpecificOutput.permissionDecision, "deny");
      await invoke("pre-model-request", turn);
    } else {
      await invoke("post-tool-batch", { tool_calls: [{ tool_use_id: "first", tool_response: payload.slice(0, -1) }] });
      const retry = await edit("retry");
      assert.equal(retry.hookSpecificOutput.permissionDecision, "deny");
      await invoke("post-tool-batch", { tool_calls: [{ tool_use_id: "retry", tool_response: retry.hookSpecificOutput.permissionDecisionReason }] });
    }
    assert.equal(await edit("allowed"), null);
    const key = "sv-" + w.id + "-" + session_id;
    assert.deepEqual(wiki.review(key, ["src/api/value"]), ["api"]);
    assert.throws(() => wiki.review(key, ["src/api/other"]), /receipt/);
    const record = wiki.record({ modules: ["api"], statement: "Approved " + client + " test", rationale: "Verify coverage." });
    assert.equal(wiki.decision(record.id).sections.Rationale, "Verify coverage.");
    assert.deepEqual(wiki.review(key, ["src/api/value"]), []);
    await invoke("post-compact");
    assert.equal((await edit("again")).hookSpecificOutput.permissionDecision, "deny");
    renameSync(config, config + ".away");
    await assert.rejects(edit("offline"), /missing/);
    renameSync(config + ".away", config);
  }
});

test("only an in-scope, held and released Git diff returns to a private review repository", t => {
  const cwd = temp(t);
  const base = checkout(cwd);
  const w = { cwd, base, writeScopes: ["src/api"], edits: ["src/api/value"] };
  writeFileSync(join(cwd, "src/api/value"), "second\n");
  git(cwd, "commit", "-qam", "Update");
  const head = git(cwd, "rev-parse", "HEAD");
  const bundle = () => {
    const dir = temp(t);
    git(cwd, "bundle", "create", join(dir, "worker.bundle"), base + "..HEAD");
    return dir;
  };
  const result = inspectBundle(w, bundle(), head);
  assert.deepEqual(result.files, ["src/api/value"]);
  assert.ok(readFileSync(result.patch, "utf8").includes("+second"));
  assert.throws(() => inspectBundle({ ...w, edits: [] }, bundle(), head), /authorized/);
  assert.throws(() => inspectBundle(w, bundle(), base), /guest HEAD/);
  assert.throws(() => inspectBundle({ ...w, writeScopes: ["src/other"] }, bundle(), head), /authorized/);
});

test("corrected private worker snapshots retain every version and the original base", t => {
  environment(t, "GIT_CONFIG_NOSYSTEM", "1");
  environment(t, "GIT_CONFIG_GLOBAL", "/dev/null");
  const cwd = temp(t);
  const base = checkout(cwd), id = randomUUID(), file = "src/api/value";
  const w = { cwd, base, id, edits: [file], writeScopes: ["src/api"] };
  const collect = () => snapshot(cwd, id, base, w);
  const update = value => writeFileSync(join(cwd, file), value + "\n");
  const head = () => git(cwd, "rev-parse", "HEAD");
  const ref = commit => "refs/unicomplex/attempts/" + id + "/" + commit;
  assert.throws(collect, /assigned private/);
  git(cwd, "switch", "-qc", "unicomplex/" + id);
  update("legacy");
  git(cwd, "commit", "-qam", "Previous checkpoint");
  w.lastSnapshot = head();
  const revisions = new Map([[w.lastSnapshot, "legacy"]]);
  for (const value of ["one", "two", "three"]) {
    update(value);
    collect();
    const revision = head(), dir = temp(t);
    git(cwd, "bundle", "create", join(dir, "worker.bundle"), base + "..HEAD");
    assert.deepEqual(inspectBundle(w, dir, revision).files, [file]);
    revisions.set(revision, value);
    collect();
    assert.equal(head(), revision);
  }
  assert.equal(revisions.size, 4);
  for (const [commit, value] of revisions) {
    assert.equal(git(cwd, "rev-parse", commit + "^"), base);
    assert.equal(git(cwd, "show", ref(commit) + ":" + file), value);
  }
  writeFileSync(join(cwd, "outside.txt"), "unrelated");
  git(cwd, "add", "outside.txt");
  git(cwd, "commit", "-qm", "Separate change");
  const manual = head();
  assert.throws(collect, /Unreviewed file.*outside.txt/);
  assert.equal(head(), manual);
  assert.equal(git(cwd, "rev-parse", "fixture"), base);
});

test("private worker Git hooks stop script commits and collect older work without losing staged content", t => {
  environment(t, "GIT_CONFIG_NOSYSTEM", "1");
  environment(t, "GIT_CONFIG_GLOBAL", "/dev/null");
  const repo = temp(t), base = checkout(repo), id = randomUUID();
  const store = temp(t), cwd = join(store, "tree"), bare = join(store, "repo.git");
  git(repo, "clone", "-q", "--no-local", "--bare", repo, bare);
  git(bare, "worktree", "add", "-q", "-b", "unicomplex/" + id, cwd, base);
  const file = "src/api/value", w = { edits: [file], writeScopes: ["src/api"] };
  const collect = () => snapshot(cwd, id, base, w);
  const head = () => git(cwd, "rev-parse", "HEAD");
  const update = value => writeFileSync(join(cwd, file), value + "\n");
  update("previous");
  git(cwd, "commit", "-qam", "Original worker commit");
  const original = head();
  installWorkerHistory(cwd, bare);
  installWorkerHistory(cwd, bare);
  assert.throws(() => snapshot(cwd, id, base, { ...w, edits: [] }), /Unreviewed file/);
  assert.equal(head(), original);
  collect();
  assert.equal(git(cwd, "show", "refs/unicomplex/recovered/" + id + "/" + original + ":" + file), "previous");
  const returned = head();
  update("staged");
  git(cwd, "add", file);
  const index = git(cwd, "write-tree");
  update("final");
  const script = join(store, "attempt.sh");
  writeFileSync(script, "git -c user.name=Test -c user.email=test@example.invalid commit --no-verify -m try\n");
  const refused = fn => {
    assert.throws(fn, error => /supervisor collects/.test(String(error.stderr)));
    assert.equal(head(), returned);
    assert.equal(git(cwd, "write-tree"), index);
    assert.equal(readFileSync(join(cwd, file), "utf8"), "final\n");
  };
  refused(() => execFileSync("/bin/sh", [script], { cwd, stdio: "pipe" }));
  refused(() => git(cwd, "commit", "-qm", "Habit"));
  refused(() => git(cwd, "update-ref", "HEAD", base));
  collect();
  assert.equal(git(cwd, "show", "refs/unicomplex/index/" + id + "/" + index + ":" + file), "staged");
  assert.equal(git(cwd, "show", "HEAD:" + file), "final");
  assert.equal(git(cwd, "rev-parse", "HEAD^"), base);
  assert.equal(git(cwd, "status", "--porcelain"), "");
  assert.equal(git(repo, "rev-parse", "HEAD"), base);
  assert.equal(git(repo, "status", "--porcelain"), "");
});

test("worker PreToolUse distinguishes Git history changes from reads, tests, and text", () => {
  const check = command => protectWorkerHistory({ tool_name: "Bash", tool_input: { command } });
  for (const command of ["git restore src/value", "git -C . checkout -- src/value"]) {
    assert.throws(() => check(command), /Undo your own changes with Edit or apply_patch/);
  }
  for (const command of ["git commit -am work", "git -C . commit --no-verify", "git rebase main", "git merge main",
    "env FOO=1 /usr/bin/git reset --hard", "git status && git checkout example", "git branch -f foo HEAD",
    "bash -lc 'git switch -c topic'", "git push", "git update-ref HEAD main", "git cherry-pick x", "git stash",
    "gh pr create", "if git commit -m test; then echo done; fi"]) assert.throws(() => check(command), /supervisor collects/);
  for (const command of ["git status", "git diff --cached", "git log -1", "git branch --show-current", "git ls-files",
    "git worktree list", "printf 'git commit'", "git -C . show HEAD", "git -c color.ui=never status", "npm test",
    "node scripts/test-workers.mjs"]) check(command);
});

test("a failed guest check cannot create an actor or fall back to a host client", async t => {
  const cwd = temp(t);
  checkout(cwd);
  const project = { cwd, state: join(cwd, "state"), teamRunId: randomUUID(), workspaceId: randomUUID(),
    verify() {}, hub: () => assert.fail("Hub mutation") };
  const sv = { probe() { throw new Error("Guest not signed in"); }, run() { assert.fail("Host fallback"); } };
  const first = manager(project, sv);
  assert.throws(() => manager(project, sv), /Another supervisor/);
  const w = await first.wait(first.launch(spec).id);
  assert.equal(w.status, "failed");
  assert.match(w.error, /not signed in/);
  assert.equal(w.agentId, undefined);
  await first.close();
  const second = manager(project, sv);
  assert.equal(second.list(w.id).activity.incompleteRuns, 1);
  await second.close();
});

test("a concurrent status read stays passive, a cancelled worker resumes and an unsigned simulation cannot close work", async t => {
  const cwd = temp(t);
  const base = checkout(cwd);
  let registrations = 0;
  const started = Promise.withResolvers();
  let writes = 0;
  const project = { cwd, state: temp(t), teamRunId: randomUUID(), workspaceId: randomUUID(),
    verify() {}, async hub(method, args) {
      if (method === "register") { registrations++; return { agentId: "worker" }; }
      if (method === "createProblem") return { problem: { id: "task" } };
      if (method === "declareWorkIntent") return { intent: { ...args, generation: 1 } };
      if (method === "listImpacts") return { impacts: [] };
      if (method === "updateProblem") writes++;
      return {};
    } };
  const session = randomUUID();
  const sv = {
    probe: () => ({ user: "guest" }), prepare: () => ({ cwd: "guest", head: base, dirty: false }),
    snapshot: () => ({ head: base, dirty: false }),
    async run(w, prompt, call, signal) {
      const first = !w.session;
      await call("hook", { event: "session-start", session_id: session });
      if (first) {
        started.resolve();
        await once(signal, "abort");
        signal.throwIfAborted();
      }
      await call("hook", { event: "pre-model-request", session_id: session, turn_id: "turn" });
      return { session, answer: "done", tools: 1 };
    },
  };
  const workers = manager(project, sv, { watch: false });
  t.after(() => workers.close());
  const { id } = workers.launch({ ...spec, writeScopes: [] });
  await started.promise;
  assert.equal(savedWorkers(project)[0].status, "running");
  assert.equal((await workers.check(id, 0)).status, "running");
  assert.equal((await workers.check(id, 0.01)).status, "running");
  let returned = false;
  const checking = workers.check(id).then(w => { returned = true; return w.status; });
  const any = workers.check();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(returned, false);
  assert.equal((await workers.stop(id)).status, "stopped");
  assert.equal(await checking, "stopped");
  assert.equal((await any)[0].status, "stopped");
  workers.resume(id, "finish the inspection");
  const resumed = await workers.check(id);
  assert.equal(resumed.status, "idle");
  assert.equal(resumed.session, session);
  assert.equal(registrations, 1);
  await assert.rejects(workers.finish(id, base, "done"), /Review/);
  await workers.inspect(id);
  await assert.rejects(workers.finish(id, base, "done"), /UNVERIFIED/);
  assert.equal(writes, 0);
  assert.equal((await workers.check(id)).status, "idle");
});
