import assert from 'node:assert/strict';
import { capturedJournal, cellResponse } from './cell-evidence.mjs';
import { decodeHubCall, nonempty, one, rpcResult } from './evidence.mjs';

// Grade the recipient's response to a gap. The black-box A3 service test
// independently drives the same boundary; its own listImpacts call cannot
// stand in for an observed read by the implementation's recipient.
export function gradeGapCapture(bundle, revision) {
  const { workspaceId, runId, recipient, writer, observations } = bundle;
  assert.match(nonempty(revision, 'missing implementation SHA'), /^[a-f\d]{40}$/);
  assert.equal(bundle.revision, revision, 'gap capture refers to another revision');
  nonempty(workspaceId, 'missing gap workspace');
  nonempty(runId, 'missing gap run ID');
  const agentId = nonempty(recipient.agentId, 'missing recipient agent ID');
  nonempty(recipient.instanceId, 'missing recipient instance');
  nonempty(writer.instanceId, 'missing independent writer instance');
  assert.notEqual(writer.instanceId, recipient.instanceId);
  assert.ok(Array.isArray(observations), 'missing gap capture');
  const kinds = { verifier: ['cell-snapshot', 'cell-events'], recipient: ['mcp', 'caught-up'], writer: ['mcp'] };
  const calls = [];
  const polls = [];
  for (const [index, entry] of observations.entries()) {
    assert.equal(entry.seq, index + 1, 'incomplete or reordered gap trace');
    assert.ok(kinds[entry.source]?.includes(entry.kind), 'unrecognized gap observation');
    if (entry.source !== 'verifier') {
      assert.equal(entry.instanceId, bundle[entry.source].instanceId, 'client origin changed in gap trace');
    }
    if (entry.kind !== 'mcp') continue;
    const result = rpcResult(entry);
    if (entry.request.method === 'events/poll' && entry.source === 'recipient') {
      const { arguments: scope, name, cursor } = entry.request.params;
      assert.deepEqual(scope, { workspaceId, agentId }, 'recovery poll scope changed');
      assert.equal(name, 'impact_detected');
      assert.equal(result.resultType, 'complete');
      nonempty(result.cursor, 'missing replay cursor');
      assert.equal(typeof result.truncated, 'boolean');
      assert.equal(typeof result.hasMore, 'boolean');
      assert.deepEqual(result.events, [], 'the controlled gap run must skip the committed impact');
      polls.push({ seq: entry.seq, cursor: cursor ?? null, result });
    }
    const call = decodeHubCall(entry);
    if (call) calls.push({ ...call, source: entry.source, seq: entry.seq });
  }
  assert.ok(polls.length >= 3, 'capture bootstrap, gap, and resumed poll');
  const [boot] = polls;
  assert.equal(boot.cursor, null);
  assert.equal(boot.result.truncated, false);
  assert.equal(boot.result.hasMore, false);
  for (let i = 1; i < polls.length; i++) {
    assert.equal(polls[i].cursor, polls[i - 1].result.cursor, 'recipient did not use the last accepted cursor');
  }
  const gap = one(polls.filter(poll => poll.result.truncated), 'reported history gap');
  assert.notEqual(gap.result.cursor, gap.cursor, 'gap must replace the stale cursor');
  const resumed = polls.find(poll => poll.seq > gap.seq && !poll.result.hasMore);
  assert.ok(resumed, 'missing empty terminal poll after replacing the stale cursor');

  const write = one(calls.filter(call => call.source === 'writer' && call.method === 'recordWorkChange'), 'writer mutation');
  assert.ok(boot.seq < write.seq && write.seq < gap.seq, 'writer must commit after bootstrap and before the gap');
  assert.equal(polls.find(poll => poll.seq > write.seq), gap, 'the first replay after the committed change silently missed it');
  const commandId = nonempty(write.args.command?.id, 'missing writer command ID');
  const writerId = nonempty(write.args.agentId, 'missing writer actor');
  assert.notEqual(writerId, agentId);
  assert.equal(write.args.workspaceId, workspaceId);

  const snapshot = one(observations.filter(entry => entry.kind === 'cell-snapshot'), 'independent pending snapshot');
  const body = cellResponse(snapshot, workspaceId, 'snapshot');
  assert.ok(write.seq < snapshot.seq && snapshot.seq < gap.seq, 'observe the committed pending work before bounded replay');
  assert.equal(body.workspaceId, workspaceId);
  assert.equal(body.state.workspace.id, workspaceId);
  const rows = capturedJournal(observations, workspaceId, {
    seq: snapshot.seq, body, origin: new URL(snapshot.request.url).origin,
  });
  assert.equal(rows[0]?.type, 'workspace_created', 'trace requires a fresh workspace');
  assert.ok(Number.isSafeInteger(body.revision) && body.revision > 0, 'missing cell revision');
  assert.equal(body.revision, rows.at(-1).aggregateRevision, 'snapshot and journal have different revisions');
  const selected = rows.filter(row => row.commandId === commandId);
  const change = one(selected.filter(row => row.type === 'work_change_recorded'), 'committed writer change');
  assert.equal(change.actor.agentId, writerId);
  assert.equal(change.data.change.workspaceId, workspaceId);
  assert.equal(change.data.change.agentId, writerId);
  assert.equal(change.data.change.summary, write.args.summary);
  assert.equal(change.data.change.kind, write.args.kind);
  assert.equal(change.data.change.severity, write.args.severity);
  assert.deepEqual(write.result.change, change.data.change);
  assert.deepEqual(body.state.changes[change.data.change.changeId], change.data.change);
  const impactRow = one(selected.filter(row => row.type === 'impact_detected' && row.data.impact.targetAgentId === agentId),
    'the independently committed impact skipped for this recipient');
  const impact = impactRow.data.impact;
  assert.ok(impactRow.sequence > change.sequence);
  assert.equal(impactRow.actor.agentId, writerId);
  assert.equal(impact.changeId, change.data.change.changeId);
  nonempty(impact.changeId, 'missing change ID');
  nonempty(impact.targetProblemId, 'missing target problem ID');
  assert.ok(Number.isSafeInteger(impact.targetIntentGeneration) && impact.targetIntentGeneration > 0);
  assert.equal(impact.status, 'pending');
  nonempty(impact.impactId, 'missing committed impact ID');
  assert.deepEqual(body.state.impacts[impact.impactId], impact, 'impact must remain pending at gap');
  assert.ok(Object.values(body.state.intents).some(intent =>
    intent.teamRunId === runId && intent.agentId === agentId && intent.problemId === impact.targetProblemId &&
    intent.generation === impact.targetIntentGeneration), 'pending impact is not tied to this recipient run');

  const read = calls.find(call => call.source === 'recipient' && call.method === 'listImpacts' &&
    call.seq > gap.seq && call.args.workspaceId === workspaceId && call.args.agentId === agentId &&
    (call.args.targetAgentId === undefined || call.args.targetAgentId === agentId) &&
    (call.args.status === undefined || call.args.status === 'pending'));
  assert.ok(read, 'recipient did not reconcile through listImpacts after observing the gap');
  const returned = read.result.impacts;
  assert.ok(Array.isArray(returned));
  const selectedPending = returned.filter(record => record.targetAgentId === agentId && record.status === 'pending');
  const wanted = Object.values(body.state.impacts).filter(record => record.targetAgentId === agentId && record.status === 'pending');
  assert.deepEqual(selectedPending.map(i => i.impactId).sort(), wanted.map(i => i.impactId).sort(),
    'recipient did not recover its complete pending impact set');
  for (const record of selectedPending) assert.deepEqual(record, body.state.impacts[record.impactId]);

  // Some clients expose an explicit caught-up transition even when they poll
  // concurrently. Otherwise observe a scoped read before the next empty
  // terminal poll, the client-visible boundary available in the wire trace.
  const catchups = observations.filter(entry => entry.kind === 'caught-up' && entry.seq > gap.seq);
  if (catchups.length) {
    for (const signal of catchups) {
      assert.deepEqual(signal.scope, { workspaceId, agentId });
      const accepted = polls.filter(poll => poll.seq < signal.seq).at(-1);
      assert.equal(signal.cursor, accepted.result.cursor, 'catch-up status reports an unrelated cursor');
      assert.ok(signal.seq > read.seq, 'recipient treated the gap as caught up before reconciling');
    }
  } else {
    assert.ok(read.seq < resumed.seq, 'need an observed reconciliation before treating an empty poll as caught up');
  }
  return { workspaceId, runId };
}
