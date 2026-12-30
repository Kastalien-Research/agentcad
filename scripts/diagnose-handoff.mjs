// Component diagnostic only. Run with node --import tsx scripts/diagnose-handoff.mjs.
// It uses the router, WorkspaceCell, worker bridge and manager in one process.
// Node SQLite supplies the cell storage interface. No deployed celld, native
// model, SandVault, macOS authentication or completion evidence is involved.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createBackendRegistry } from "../src/celld/backend-registry.ts";
import { createCelldClient } from "../src/celld/client.ts";
import { query } from "../src/celld/domain/queries.ts";
import { apply, reduce } from "../src/celld/domain/reducer.ts";
import { createRoutedHubHandler } from "../src/celld/routed-handler.ts";
import { WorkspaceCell } from "../src/celld/worker/workspace-cell.ts";
import { bind, createBridge, mutate, outstanding, wakeKeys, workerInbox } from "./workers/bridge.mjs";
import { manager } from "./workers/manager.mjs";

const dir = mkdtempSync(join(tmpdir(), "uc-handoff-"));
let db, transport, router;
function reopen() {
  db?.close();
  db = new DatabaseSync(join(dir, "cell.sqlite"));
  const cell = new WorkspaceCell({ storage: {
    sql: { exec(query, ...args) {
      const rows = db.prepare(query).all(...args);
      return { toArray: () => rows, one() { assert.equal(rows.length, 1); return rows[0]; } };
    } },
    transactionSync(fn) {
      db.exec("BEGIN IMMEDIATE");
      try { const result = fn(); db.exec("COMMIT"); return result; }
      catch (error) { db.exec("ROLLBACK"); throw error; }
    },
  } });
  transport = createCelldClient({ endpoints: ["http://cell.invalid"], timeoutMs: 3000,
    fetchImpl: (url, init) => cell.fetch(new Request(url, init)) });
  router = createRoutedHubHandler({ registry: createBackendRegistry(dir), transport });
}

const hub = (method, args) => router.handle(args.agentId, method.replace(/[A-Z]/g, c => "_" + c.toLowerCase()), args);
const bridge = w => createBridge(hub, w, () => {});
const inbox = w => workerInbox(hub, w);
const keys = async w => wakeKeys(w, await inbox(w));

try {
  reopen();
  const teamRunId = randomUUID();
  const { workspaceId } = await hub("createWorkspace", { agentId: "supervisor", command: { id: randomUUID(), teamRunId },
    backend: "celld", name: "Handoff diagnostic", description: "Temporary component diagnostic" });

  async function member(agentId, scope) {
    const w = { id: randomUUID(), agentId, workspaceId, teamRunId, cwd: dir, title: agentId, task: "Update " + scope,
      readScopes: [scope], writeScopes: [scope], contractRefs: [], branch: "test/" + agentId,
      started: true, session: randomUUID(), notified: [] };
    await bind(hub, w, () => {});
    return w;
  }

  const sender = await member("sender", "label.txt");
  const target = await member("recipient", "label.txt");
  const other = await member("other", "unrelated.txt");
  let send = bridge(sender), receive = bridge(target);
  const edit = () => receive("hook", { event: "pre-tool-use", session_id: target.session, paths: ["label.txt"] });
  const stop = () => receive("hook", { event: "stop", session_id: target.session });
  const report = async summary => {
    const result = await send("report_change", { scopes: ["label.txt"], summary, severity: "blocking" });
    assert.equal(result.impactIds.length, 1);
    return result.impactIds[0];
  };
  const finishRecipient = (status, command = "first-" + status) => mutate(hub, target, "updateProblem", {
    problemId: target.problemId, intentGeneration: target.generation, status, resolution: "Check the completion gate.",
  }, command);

  // Reload an unreviewed sender and call the real finish entry point.
  // There is no guest transport. This refusal must precede checkout access.
  async function refusesFinish(impactId, response) {
    const state = join(dir, "supervisor-state");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, sender.id + ".json"), JSON.stringify({ ...sender, status: "attention" }));
    const workers = manager({ hub, workspaceId, teamRunId, cwd: dir, state }, undefined, { watch: false });
    try {
      await assert.rejects(workers.finish(sender.id, sender.base), error => {
        const rows = JSON.parse(error.message.slice(error.message.indexOf("[")));
        return rows.some(r => r.direction === "outgoing" && r.impactId === impactId &&
          r.recipient === target.agentId && r.response === response);
      });
    } finally { await workers.close(); }
  }

  const impactId = await report("Do not publish the stale name.");
  const ack = { impactId, disposition: "accepted", note: "The old value was wrong." };
  const clear = { impactId, note: "I checked the corrected label." };
  await refusesFinish(impactId, "unanswered");
  for (const status of ["resolved", "closed"]) {
    await assert.rejects(finishRecipient(status), /BLOCKING_IMPACT_UNACKNOWLEDGED/);
  }
  assert.deepEqual(await keys(sender), []);
  assert.deepEqual(await keys(target), [impactId]);
  await assert.rejects(send("read_response", { impactId }), /No open/);
  assert.equal((await edit()).hookSpecificOutput.permissionDecision, "deny");
  await receive("read_impact", { impactId });
  await assert.rejects(receive("acknowledge", ack), /Discuss/);
  await receive("reply", { impactId, content: "I will update the name." });
  for (let k = 0; k < 36; k++) {
    await mutate(hub, other, "postMessage", { problemId: target.problemId, content: "Unrelated " + k,
      recipientAgentId: "supervisor" });
  }
  assert.equal((await receive("acknowledge", ack)).awaitingSenderClearance, true);
  assert.equal((await edit()).hookSpecificOutput.permissionDecision, "deny");
  assert.equal(await stop(), undefined);
  await refusesFinish(impactId, "answered");
  await assert.rejects(send("withdraw_report", clear), /unanswered/);
  await assert.rejects(mutate(hub, sender, "acknowledgeImpact", { ...clear, disposition: "withdrawn" }), /unanswered/);
  assert.deepEqual(await keys(target), []);
  assert.deepEqual(await keys(other), []);
  const notices = await keys(sender);
  const [notice] = (await inbox(sender)).messages;
  assert.deepEqual(notices, [notice.messageId, "response:" + impactId]);
  const saved = await send("read_message", { messageId: notice.messageId });
  assert.equal(saved.recipientAgentId, sender.agentId);
  assert.ok(saved.content.includes(impactId) && !saved.content.includes(ack.note));
  await assert.rejects(receive("clear_response", clear), /No open/);
  await assert.rejects(bridge(other)("read_response", { impactId }), /No open/);
  await assert.rejects(send("clear_response", clear), /Read/);
  const answer = await send("read_response", { impactId });
  assert.equal(answer.impact.note, ack.note);
  assert.equal(answer.messages.length, 1);
  assert.ok(answer.messages[0].content.endsWith("I will update the name."));

  reopen();
  send = bridge(sender);
  receive = bridge(target);
  assert.deepEqual(await keys(sender), notices);
  await assert.rejects(send("clear_response", clear), /Read/);
  await send("read_response", { impactId });
  await mutate(hub, target, "postMessage", { problemId: target.problemId,
    content: "[" + impactId + "] Check capitalization too." });
  await assert.rejects(send("clear_response", clear), /Read/);
  assert.equal((await send("read_response", { impactId })).messages.length, 2);
  assert.equal((await send("clear_response", clear)).impact.clearedBy, sender.agentId);
  await assert.rejects(send("clear_response", clear), /No open/);
  reopen();
  assert.deepEqual(outstanding(await inbox(sender)), []);
  assert.deepEqual(await keys(target), ["cleared:" + impactId]);
  assert.equal(await edit(), undefined);

  const second = await report("Compare spellings before publication.");
  const withdrawal = { impactId: second, note: "The spelling was already corrected." };
  assert.equal((await send("list_reports", {}))[0].impactId, second);
  await refusesFinish(second, "unanswered");
  for (const notSender of [target, other]) {
    await assert.rejects(bridge(notSender)("withdraw_report", withdrawal), /unanswered/);
    await assert.rejects(mutate(hub, notSender, "acknowledgeImpact",
      { ...withdrawal, disposition: "withdrawn" }), /originating/);
  }
  await assert.rejects(mutate(hub, sender, "acknowledgeImpact",
    { ...withdrawal, note: "  ", disposition: "withdrawn" }), /reason/);
  assert.equal((await edit()).hookSpecificOutput.permissionDecision, "deny");
  await receive("read_impact", { impactId: second });
  const gone = (await send("withdraw_report", withdrawal)).impact;
  assert.equal(gone.status, "withdrawn");
  assert.equal(gone.withdrawnBy, sender.agentId);
  for (const field of ["clearedBy", "acknowledgedAt", "respondedAt", "disposition"]) assert.equal(gone[field], undefined);
  await assert.rejects(mutate(hub, target, "acknowledgeImpact", { ...ack, impactId: second }), /withdrawn/);
  reopen();
  receive = bridge(target);
  assert.deepEqual(await bridge(sender)("list_reports", {}), []);
  assert.deepEqual(outstanding(await inbox(target)), []);
  const posted = (await inbox(target)).messages;
  assert.equal(posted.length, 1);
  const withdrawn = await receive("read_message", { messageId: posted[0].messageId });
  assert.equal(withdrawn.recipientAgentId, target.agentId);
  assert.ok(withdrawn.content.includes(second) && withdrawn.content.includes(withdrawal.note));
  assert.equal((await stop()).decision, "block");
  assert.equal(await stop(), undefined);
  assert.equal(await edit(), undefined);
  // Reusing the first command ID must replay the original refusal. A new
  // command must reach the independent review gate and still fail.
  await assert.rejects(finishRecipient("resolved"), /BLOCKING_IMPACT_UNACKNOWLEDGED/);
  await assert.rejects(finishRecipient("resolved", "after-withdrawal"), /Completion held/);

  const events = (await transport.events(workspaceId, 0, 100)).events;
  assert.deepEqual(events.reduce(apply, null), (await transport.snapshot(workspaceId)).state);
  for (const type of ["impact_responded", "impact_withdrawn"]) {
    const index = events.findIndex(e => e.type === type);
    assert.ok(index > 0);
    assert.equal(events[index + 1].type, "message_posted");
    assert.equal(events[index].commandId, events[index + 1].commandId);
  }
  console.log("Component diagnostic passed. Replayed", events.length, "events. Native clients exercised: 0.");
} finally {
  db?.close();
  rmSync(dir, { recursive: true, force: true });
}

// Optional archived journals come from earlier real runs. Never modify
// them or present a replay as a new completed task. Add the new report
// only to an in-memory copy and compare the saved results byte-for-byte.
for (const file of process.argv.slice(2)) {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  const events = raw.events ?? raw;
  const initial = events.reduce(apply, null);
  const completed = Object.values(initial.intents).find(i =>
    ["resolved", "closed"].includes(initial.problems[i.problemId]?.status) &&
    (i.readScopes.length || i.writeScopes.length));
  assert.ok(completed, "Supply a journal with a finished task and file scope.");
  const actorId = randomUUID();
  let state = initial;
  function issue(operation, payload, agent = actorId) {
    const outcome = reduce(state, { actorId: agent, operation, payload, commandId: randomUUID(),
      workspaceId: state.workspace.id, issuedAt: new Date().toISOString(),
      context: { teamRunId: completed.teamRunId } }, events.length);
    assert.ok(outcome.ok);
    state = outcome.events.reduce(apply, state);
    assert.deepEqual(state, outcome.state);
    return outcome.result;
  }
  issue("join_workspace", {});
  const scopes = [completed.writeScopes[0] ?? completed.readScopes[0]];
  const report = severity => issue("record_work_change", {
    scopes, severity, summary: "Late report for review before publication.", kind: "review",
  });
  const overlaps = result => result.finishedOverlaps.filter(item => item.problemId === completed.problemId);
  const [advisory] = overlaps(report("advisory"));
  assert.equal(advisory.messageId, undefined);
  const result = report("blocking");
  assert.match(result.notice, /No one was held for the finished tasks/);
  const rows = overlaps(result);
  assert.equal(rows.length, 1);
  const [{ supervisor, messageId, problemId, assignedTo, status }] = rows;
  assert.equal(assignedTo, initial.problems[problemId].assignedTo ?? null);
  assert.equal(status, initial.problems[problemId].status);
  assert.ok(!result.impactIds.some(id => state.impacts[id].targetProblemId === problemId));
  const saved = state.channels[problemId].find(m => m.id === messageId);
  assert.equal(saved.finishedOverlapOf, result.change.changeId);
  assert.equal(saved.recipientAgentId, supervisor);
  assert.equal(state.channels[problemId].length, initial.channels[problemId].length + 1);
  for (const channelNotices of ["hook", "queue"]) {
    let found = false;
    for (let page = 0; page < state.channels[problemId].length; page += 8) {
      const notices = query(state, "list_impacts", supervisor, { channelNotices, problemId }).result.channelNotices;
      if (notices.some(n => n.messageId === messageId)) { found = true; break; }
      assert.equal(notices.length, 8, "The supervisor notice is missing.");
      issue("record_delivery", { stage: channelNotices === "queue" ? "queuedAt" : "hookOfferedAt",
        notices: notices.map(n => ({ problemId, noticeId: n.messageId })) }, supervisor);
    }
    assert.ok(found, "The notice never reached the front of the backlog.");
  }
  assert.deepEqual(state.problems, initial.problems);
  console.log("Archived result stayed immutable. One notice recorded for the matching finished task.");
}
