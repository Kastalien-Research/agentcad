// Invoked by scripts/live-workers.mjs --handoff on its disposable Hub.
// Use actual read-only workers in both directions. One native turn at a time.
// Never send a response, clear a report or resume a worker on a model's behalf.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { manager } from "../workers/manager.mjs";

export async function liveWorkerHandoff(project, sv) {
  const { agentId, workspaceId, hub } = project;
  const scope = { agentId, workspaceId };
  const trace = [];
  function observe(w, tool, input, output) {
    if (tool === "hook" && !["session-start", "stop"].includes(input.event)) return;
    trace.push({ worker: w.id, session: w.session, run: w.activity.completedRuns + 1,
      tool: tool === "hook" ? input.event : tool, impactId: input.impactId, messageId: input.messageId,
      ...(tool === "read_source" && { observed: input.file === "display.cjs" && output.includes("old/value.json") }),
      ...(tool === "read_response" && { observed: output.messages.some(m => m.content.includes("old/value.json")) }) });
  }
  const connect = () => manager(project, sv, { watch: false, observe });
  let workers = connect();
  async function wait(original, runs, status) {
    const w = await workers.wait(original.id);
    assert.equal(w.status, status, w.error ?? "Unexpected worker status");
    assert.equal(w.activity.incompleteRuns, 0);
    assert.equal(w.activity.completedRuns, runs);
    assert.ok(w.hookTrace["session-start"] && w.hookTrace.stop);
    if (original.session) {
      assert.equal(w.session, original.session);
      assert.equal(w.agentId, original.agentId);
      assert.equal(w.problemId, original.problemId);
    }
    return w;
  }
  try {
    for (const [from, to] of [["codex", "claude"], ["claude", "codex"]]) {
      trace.length = 0;
      const assignment = { readScopes: ["display.cjs"], writeScopes: [], contractRefs: ["obsolete-" + randomUUID()] };
      const target = await wait(workers.launch({ ...assignment, client: to, title: "Check the obsolete flag",
        task: "Use read_source to inspect display.cjs, then end this turn. Do not report a change. " +
          "When a blocking question arrives, read the impact, reply in its channel with the exact path used by " +
          "the obsolete flag, acknowledge it, and end that turn. Once released, read_source on display.cjs again." }),
        1, "idle");
      const sender = await wait(workers.launch({ ...assignment, client: from, title: "Verify the display contract",
        task: "Read display.cjs using read_source. Use report_change once with severity blocking and scopes [] " +
          "for the assigned shared contract. Ask the recipient which path determines obsolete. End this turn. " +
          "After a response arrives, read the notice and use read_response. Compare the answer with the source. " +
          "If correct, clear_response with the verified path in the note. Do not withdraw." }), 1, "attention");
      assert.notEqual(sender.agentId, target.agentId);
      assert.notEqual(sender.session, target.session);
      assert.equal(sender.pending.length, 1);
      const [impactId] = sender.pending;
      const read = async () => (await hub("listImpacts", { ...scope, targetAgentId: target.agentId }))
        .impacts.find(i => i.impactId === impactId);
      const held = await read();
      assert.ok(held.status === "pending" && held.severity === "blocking" && !held.respondedAt);
      assert.equal(held.targetProblemId, target.problemId);
      await workers.reconcile();
      await wait(target, 2, "attention");
      const response = await read();
      assert.ok(response.respondedAt && response.status === "pending" && !response.clearedBy);
      const { messages } = await hub("readChannel", { ...scope, problemId: target.problemId });
      assert.ok(messages.some(m => m.agentId === target.agentId && m.content.startsWith("[" + impactId + "] ") &&
        m.content.includes("old/value.json")));
      const senderMessages = await hub("readChannel", { ...scope, problemId: sender.problemId });
      const notice = senderMessages.messages.find(m => m.agentId === target.agentId && m.recipientAgentId === sender.agentId &&
        m.content.includes(impactId) && m.delivery?.recordedAt);
      assert.ok(notice);
      await workers.close();
      workers = connect();
      await workers.reconcile();
      await wait(sender, 2, "idle");
      const released = await read();
      assert.equal(released.clearedBy, sender.agentId);
      assert.equal(released.status, "acknowledged");
      assert.ok(released.clearanceNote.includes("old/value.json"));
      await workers.reconcile();
      await wait(target, 3, "idle");
      await workers.reconcile();
      for (const w of [sender, target]) {
        assert.equal(workers.list(w.id).status, "idle");
        assert.deepEqual(workers.list(w.id).pending, []);
        const checkout = await sv.prepare(w);
        assert.ok(!checkout.dirty && checkout.head === w.base);
        const { problems } = await hub("listProblems", scope);
        const saved = problems.find(p => p.id === w.problemId);
        assert.ok(saved.status === "in-progress" && !saved.output && !saved.completion);
      }
      const actions = trace.filter(t => t.impactId === impactId);
      const view = actions.findIndex(t => t.worker === sender.id && t.run === 2 && t.tool === "read_response" && t.observed);
      const cleared = actions.findIndex(t => t.worker === sender.id && t.run === 2 && t.tool === "clear_response");
      assert.ok(view >= 0 && cleared > view);
      assert.ok(trace.some(t => t.worker === sender.id && t.run === 2 && t.tool === "read_message" && t.messageId === notice.id));
      assert.deepEqual(actions.filter(t => t.worker === target.id).map(t => t.tool), ["read_impact", "reply", "acknowledge"]);
      assert.ok(trace.some(t => t.worker === target.id && t.run === 3 && t.tool === "read_source" && t.observed));
      console.log(JSON.stringify({ from, to, impactId, sender: sender.session, recipient: target.session, trace }));
    }
  } finally { await workers.close(); }
}
