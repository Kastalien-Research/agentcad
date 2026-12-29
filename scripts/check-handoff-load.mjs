// Compare a stock and candidate Hub with the same black-box workload. Only run
// on a disposable stack. Each trial writes one workspace, including its history.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { connectHub } from "../plugins/unicomplex-impact/hub.mjs";

const [port, length = "256"] = process.argv.slice(2);
assert.ok(/^\d+$/.test(port) && +port > 1024 && +port < 65536 && +port !== 1731,
  "Pass the port of a disposable loopback Hub, never the standing project port.");
const history = Number(length);
assert.ok(Number.isSafeInteger(history) && history >= 0 && history <= 1024);
const origin = "http://127.0.0.1:" + port;
const client = () => connectHub(origin + "/mcp/modern");
const teamRunId = "load-" + randomUUID().slice(0, 12);
const cmd = label => ({ id: teamRunId + "-" + label, teamRunId });
const counts = { teamRunId, listeners: 24, matched: 20, history, bytesPerMessage: 2048, messagesWritten: 0 };
const results = {};
const failures = [];
const start = performance.now();

async function check(name, run) {
  try {
    const value = await run();
    results[name] = value ?? true;
  } catch (error) {
    results[name] = false;
    failures.push({ name, reason: error.message.slice(0, 300) });
  }
}

async function exercise() {
  const producer = client();
  const { agentId } = await producer.hub("register", { name: "pricing-" + teamRunId });
  const { workspaceId, mainSessionId, coordination } = await producer.hub("createWorkspace", {
    agentId, name: teamRunId, description: "Handoff exercise", backend: "celld", command: cmd("init"),
  });
  assert.equal(coordination.backend, "celld");
  assert.equal(mainSessionId, "celld:" + workspaceId);
  counts.workspaceId = workspaceId;
  const actor = { workspaceId, agentId };
  const writer = (method, args = {}) => producer.hub(method, { ...actor, ...args });
  async function collect(method, options, key) {
    const rows = [];
    let next;
    const seen = new Set();
    do {
      const page = await writer(method, { ...options, ...next });
      assert.ok(Array.isArray(page[key]));
      assert.equal(page.count, page[key].length);
      rows.push(...page[key]);
      next = page.next;
      if (next) {
        assert.ok(!seen.has(next.after), "repeated cursor");
        seen.add(next.after);
      }
    } while (next);
    return rows;
  }
  const watchers = [];
  const leaseUntil = new Date(Date.now() + 3600_000).toISOString();
  for (let i = 0; i < counts.listeners; i++) {
    const peer = client();
    const { agentId: reader } = await peer.hub("register", { name: "listener-" + i + "-" + teamRunId });
    const scope = { workspaceId, agentId: reader };
    const call = (op, args) => peer.hub(op, { ...scope, ...args });
    await call("joinWorkspace", { command: cmd("join-" + i) });
    const { problem } = await call("createProblem", {
      title: "Invoice " + i, description: "Read the price", command: cmd("task-" + i),
    });
    const problemId = problem.id;
    const claim = await call("claimProblem", { problemId, command: cmd("claim-" + i) });
    assert.equal(claim.problem.assignedTo, reader);
    await call("declareWorkIntent", { problemId, leaseUntil, readScopes: ["invoice/" + i],
      contractRefs: [i < counts.matched ? "currency" : "unrelated"], command: cmd("intent-" + i) });
    watchers.push({ peer, scope, call, problemId });
  }

  const first = watchers[0];
  const problemId = first.problemId;
  await check("assignment", async () => {
    const tasks = await writer("listProblems", { assignedTo: first.scope.agentId });
    assert.deepEqual(tasks.problems.map(p => p.id), [problemId]);
  });
  const ref = { sessionId: "trial", thoughtNumber: 1 };
  const firstPost = await writer("postMessage", { problemId, content: "Initial", ref, command: cmd("msg") });
  await check("ref", async () => {
    const page = await first.call("readChannel", { problemId });
    assert.deepEqual(page.messages[0].ref, ref);
  });
  await check("since", async () => {
    const page = await first.call("readChannel", { problemId, since: firstPost.message.timestamp });
    assert.equal(page.messages.length, 0);
  });
  const baseline = await Promise.all(watchers.map(w => w.peer.initialImpactCursor(w.scope)));
  const channel = watchers.at(-1).problemId;
  for (let i = 0; i < history; i++) {
    const content = String(i).padEnd(counts.bytesPerMessage, ".");
    await writer("postMessage", { problemId: channel, command: cmd("history-" + i), content });
    counts.messagesWritten = i + 1;
  }
  const cold = await Promise.allSettled(watchers.map(w => w.peer.initialImpactCursor(w.scope)));
  counts.cold = cold.filter(r => r.status === "fulfilled").length;
  await check("cold", () => assert.equal(counts.cold, watchers.length,
    cold.find(r => r.status === "rejected")?.reason?.message));
  await check("journal", async () => {
    const journal = await writer("readWorkspaceEvents");
    assert.ok(journal.events?.length);
    assert.equal(journal.events[0].sequence, 1);
    return journal.events.length;
  });
  await check("channel", async () => {
    const messages = await collect("readChannel", { problemId: channel }, "messages");
    assert.equal(messages.length, history);
    for (const [i, m] of messages.entries()) assert.equal(m.content, String(i).padEnd(counts.bytesPerMessage, "."));
    return messages.length;
  });
  const deltas = [0, 1].map(i => ({ kind: "terms", severity: "blocking", contractRefs: ["currency"],
    scopes: ["prices"], summary: "New pricing edition " + i, command: cmd("delta-" + i) }));
  const publications = [];
  for (const delta of deltas) {
    const result = await writer("recordWorkChange", delta);
    assert.equal(result.impactCount, counts.matched);
    publications.push(result);
  }
  const replay = await writer("recordWorkChange", deltas[0]);
  assert.equal(replay.coordination.replayed, true);
  assert.deepEqual(replay.impactIds, publications[0].impactIds);
  const owed = publications.flatMap(p => p.impactIds).sort();
  await check("changeLookup", async () => {
    for (const { change } of publications) {
      const journal = await writer("readWorkspaceEvents", { changeId: change.changeId });
      assert.equal(journal.events.length, 1);
      assert.deepEqual(journal.events[0].data.change, change);
    }
  });
  const deliveries = await Promise.allSettled(watchers.map(async (w, index) => {
    const rpc = (cursor) => w.peer.rpc("events/poll", {
      name: "impact_detected", arguments: w.scope, cursor, maxEvents: 1,
    });
    let cursor = index % 2 || cold[index].status === "rejected" ? baseline[index] : cold[index].value;
    const original = cursor;
    const ids = [];
    let firstPage;
    for (let i = 0; i < 64; i++) {
      const page = await rpc(cursor);
      firstPage ??= page;
      assert.equal(page.truncated, false);
      assert.ok(page.events.length <= 1);
      for (const e of page.events) {
        assert.deepEqual(Object.keys(e.data), ["impactId"]);
        ids.push(e.data.impactId);
      }
      if (!page.hasMore) break;
      assert.notEqual(page.cursor, cursor);
      cursor = page.cursor;
    }
    const retry = await rpc(original);
    assert.deepEqual(retry.events, firstPage.events);
    assert.equal(retry.cursor, firstPage.cursor);
    const mine = await w.call("listImpacts", { targetAgentId: w.scope.agentId });
    assert.equal(mine.count, index < counts.matched ? 2 : 0);
    assert.ok(mine.impacts.every(p => p.targetAgentId === w.scope.agentId && p.targetProblemId === w.problemId));
    const expected = publications.flatMap(p => mine.impacts.filter(m => m.changeId === p.change.changeId).map(m => m.impactId));
    assert.deepEqual(ids, expected);
    return ids;
  }));
  const arrived = deliveries.flatMap(r => r.status === "fulfilled" ? r.value : []);
  counts.deliveries = arrived.length;
  counts.completeListeners = deliveries.filter(r => r.status === "fulfilled").length;
  await check("exactDelivery", () => {
    assert.equal(counts.completeListeners, watchers.length,
      deliveries.find(r => r.status === "rejected")?.reason?.message);
    assert.deepEqual(arrived.sort(), owed);
  });
  await check("completionGate", async () => {
    const attempt = await writer("updateProblem", { problemId, status: "resolved",
      command: cmd("other-completion") }).then(() => "accepted", e => e.message);
    const own = await first.call("listProblems", { assignedTo: first.scope.agentId });
    counts.afterThirdPartyAttempt = own.problems.find(p => p.id === problemId).status;
    assert.equal(counts.afterThirdPartyAttempt, "in-progress");
    assert.match(attempt, /BLOCKING_IMPACT_UNACKNOWLEDGED|WORK_INTENT_GENERATION_STALE|NOT_ASSIGNEE/);
  });
  for (const [i, w] of watchers.entries()) {
    if (i >= counts.matched) break;
    const list = await w.call("listImpacts", { targetAgentId: w.scope.agentId, status: "pending" });
    for (const [j, impact] of list.impacts.entries()) {
      await w.call("acknowledgeImpact", { impactId: impact.impactId, disposition: "accepted",
        command: cmd("ack-" + i + "-" + j) });
    }
  }
  const pending = await writer("listImpacts", { status: "pending" });
  assert.equal(pending.count, 0);
  const acknowledged = await collect("listImpacts", { status: "acknowledged" }, "impacts");
  assert.deepEqual(acknowledged.map(p => p.impactId).sort(), owed);
  counts.acknowledged = owed.length;
  const last = await writer("postMessage", { problemId, command: cmd("sentinel"), content: "End" });
  const observed = await first.call("readChannel", { problemId, limit: 1 });
  assert.equal(observed.messages.at(-1)?.id, last.message.id);
  const closed = await first.call("updateProblem", {
    problemId, status: "resolved", intentGeneration: 1, command: cmd("complete"),
  });
  assert.equal(closed.problem.status, "resolved");
  await check("terminalQuiet", async () => {
    const follow = await writer("recordWorkChange", { kind: "probe", severity: "advisory",
      summary: "After completion", scopes: ["invoice/0"], command: cmd("late") });
    assert.equal(follow.impactCount, 0);
  });
  await check("durableEvidence", async () => {
    const journal = await collect("readWorkspaceEvents", {}, "events");
    assert.ok(journal.length > history);
    assert.ok(journal.every((e, i) => e.sequence === i + 1));
    assert.deepEqual(journal.filter(e => e.type === "impact_detected").map(e => e.data.impact.impactId).sort(), owed);
    assert.deepEqual(journal.filter(e => e.type === "impact_acknowledged").map(e => e.data.impactId).sort(), owed);
    return journal.length;
  });
}

await check("complete", exercise);
await check("healthy", async () => assert.equal((await fetch(origin + "/health")).ok, true));
const elapsedMs = Math.round(performance.now() - start);
console.log(JSON.stringify({ counts, results, failures, elapsedMs }, null, 2));
if (failures.length) process.exitCode = 1;
