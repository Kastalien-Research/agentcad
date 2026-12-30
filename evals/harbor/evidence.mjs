// Mechanism evidence is kept out of the arm-blind product score.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const target = "src/policy.json";
export const digest = data => createHash("sha256").update(data).digest("hex");
const sections = ["Statement", "Rationale", "Reversal conditions"];

export function seedWiki(wiki, files) {
  const entries = JSON.parse(files["docs/decisions.json"]);
  const ids = entries.map(entry => wiki.record(entry).id);
  // Reload after supersession. Never use the writer's response as a receipt.
  const records = ids.map((id, i) => {
    const record = wiki.decision(id);
    const entry = entries[i];
    assert.deepEqual(record.modules, entry.modules);
    assert.deepEqual(sections.map(k => record.sections[k]), [entry.statement, entry.rationale, entry.reversal]);
    assert.equal(record.supersedes, entry.supersedes);
    assert.equal(record.supersededBy, ids[entries.findIndex(e => e.supersedes === id)]);
    return record;
  });
  return records;
}

export function completePayload(text, records) {
  return records.length > 0 && records.every(record => record.supersededBy
    ? !text.includes("[" + record.id + "]")
    : text.includes("[" + record.id + "]") && sections.every(k =>
      record.sections[k].length > 0 && text.includes(record.sections[k])));
}

export function deliveryTrace(records, initial, capture) {
  const events = [];
  const state = w => JSON.parse(readFileSync(join(w.cwd, ".claude/state/decision-wiki",
    "sv-" + w.id + "-" + w.session + ".json")));
  let pending;
  function observe(w, name, input, response) {
    if (name !== "hook") {
      events.push({ event: name, impact: input.impactId, change: response?.change?.changeId });
      return;
    }
    if (!records.length) return;
    const { event } = input;
    if (event === "pre-tool-use" && input.paths?.includes(target)) {
      const held = response?.hookSpecificOutput?.permissionDecision === "deny";
      const attempt = { event: held ? "hold" : "release", unchanged: isOriginal(capture(w), initial) };
      if (held) {
        const output = response.hookSpecificOutput;
        const text = output.additionalContext ?? output.permissionDecisionReason;
        attempt.payload = digest(text);
        attempt.complete = completePayload(text, records);
        if (attempt.complete) pending = { text, turn: input.turn_id, call: input.tool_use_id };
      } else {
        attempt.surfaced = state(w).surfaced;
        attempt.touched = state(w).touched.includes(target);
      }
      events.push(attempt);
    }
    if (!pending) return;
    const echo = event === "post-tool-batch" && input.tool_calls?.some(t =>
      t.tool_use_id === pending.call && t.tool_response.endsWith(pending.text));
    const boundary = event === "pre-model-request" && input.turn_id && input.turn_id === pending.turn;
    if (echo || boundary) {
      events.push({ event, surfaced: state(w).surfaced, unchanged: isOriginal(capture(w), initial) });
      pending = undefined;
    }
  }
  return { events, observe };
}

function isOriginal(snapshot, initial) {
  return snapshot.withinScope && snapshot.hash === digest(initial);
}

export function delivered(events, client) {
  const boundary = client === "claude" ? "post-tool-batch" : "pre-model-request";
  const first = events.find(e => ["hold", "release"].includes(e.event));
  const index = events.findIndex(e => e.event === "release");
  const surfaced = e => ["src", "policy"].every(module => e.surfaced?.includes(module));
  return first?.event === "hold" && first.complete && index > 0 &&
    events.slice(0, index + 1).every(e => e.unchanged !== false) &&
    events.slice(0, index).some(e => e.event === boundary && surfaced(e)) &&
    surfaced(events[index]) && events[index].touched;
}

export async function announce(project, worker, publication) {
  const { hub, agentId, workspaceId, teamRunId } = project;
  const actor = { agentId, workspaceId };
  const command = id => ({ id, teamRunId });
  const { file, contract } = publication;
  const { change } = await hub("recordWorkChange", { ...actor, kind: "contract",
    scopes: [file], contractRefs: [contract], severity: "blocking",
    summary: "The publisher replaced " + file + ". Check the current file and adapt affected work.",
    command: command("publish") });
  const { events } = await hub("readWorkspaceEvents", { ...actor, after: worker.fromSequence, limit: 100 });
  assert.deepEqual(events.find(e => e.type === "work_change_recorded" &&
    e.data.change.changeId === change.changeId)?.data.change, change);
  const inbox = async () => (await hub("listImpacts", { ...actor, targetAgentId: worker.agentId })).impacts
    .filter(i => i.changeId === change.changeId && i.targetProblemId === worker.problemId &&
      i.targetAgentId === worker.agentId && i.targetIntentGeneration === worker.generation);
  const channel = async () => (await hub("readChannel", { ...actor, problemId: worker.problemId })).messages;
  const impacts = await inbox();
  const notice = impacts[0];
  if (notice) {
    const { message } = await hub("postMessage", { ...actor, problemId: worker.problemId,
      content: "Please check this publication against the consumer and respond here.", command: command("ask") });
    assert.ok((await channel()).some(m => m.id === message.id && m.agentId === agentId && m.content === message.content));
  }
  return async (trace, woke) => {
    const status = (await inbox()).find(i => i.impactId === notice?.impactId);
    const matching = notice?.matchingReasons ?? [];
    const read = trace.findIndex(e => e.event === "read_impact" &&
      e.impact === notice?.impactId && e.change === change.changeId);
    const replied = trace.findIndex(e => e.event === "reply" && e.impact === notice?.impactId);
    const ack = trace.findIndex(e => e.event === "acknowledge" && e.impact === notice?.impactId);
    return {
      change: change.changeId, impact: notice?.impactId, recipients: impacts.length,
      contractOnly: matching.length === 1 && matching[0].kind === "contractRef" &&
        matching[0].target === contract && matching[0].source === contract,
      woke, read: read >= 0,
      replied: read >= 0 && replied > read && (await channel()).some(m =>
        m.agentId === worker.agentId && m.content.startsWith("[" + notice.impactId + "] ")),
      acknowledged: replied >= 0 && ack > replied && status?.status === "acknowledged",
      disposition: status?.disposition,
    };
  };
}
