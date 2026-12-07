import assert from 'node:assert/strict';
import test from 'node:test';
import { gradeGapCapture } from './gap.mjs';

const revision = 'a'.repeat(40);
function example() {
  const workspaceId = 'workspace';
  const runId = 'test-gap';
  const agentId = 'consumer';
  const scope = { workspaceId, agentId };
  const change = { changeId: 'change', workspaceId, agentId: 'owner',
    summary: 'payment ID changes', kind: 'contract_changed', severity: 'blocking' };
  const impact = { impactId: 'impact', changeId: 'change', targetAgentId: agentId,
    targetProblemId: 'problem', targetIntentGeneration: 1, status: 'pending' };
  const intent = { teamRunId: runId, agentId, problemId: 'problem', generation: 1 };
  const rows = [
    ['workspace_created', 'create', {}], ['work_change_recorded', 'record', { change }],
    ['impact_detected', 'record', { impact }],
  ].map(([type, commandId, data], i) => ({
    workspaceId, type, commandId, data, sequence: i + 1, aggregateRevision: i === 0 ? 1 : 2,
    eventId: workspaceId + ':' + (i + 1), actor: { agentId: 'owner' },
  }));
  const bundle = { revision, runId, workspaceId, writer: { instanceId: 'writer-client' },
    recipient: { instanceId: 'recipient-client', agentId }, observations: [] };
  const add = entry => bundle.observations.push({ ...entry, seq: bundle.observations.length + 1 });
  function rpc(source, method, params, result) {
    const id = bundle.observations.length + 1;
    add({ source, kind: 'mcp', instanceId: bundle[source].instanceId, request: { jsonrpc: '2.0', id, method, params },
      response: { jsonrpc: '2.0', id, result } });
  }
  function hub(source, method, args, result) {
    rpc(source, 'tools/call', { name: 'thoughtbox_execute', arguments: {
      code: 'async () => await tb.hub.' + method + '(' + JSON.stringify(args) + ')' } },
    { content: [{ type: 'text', text: JSON.stringify({ result }) }] });
  }
  function poll(cursor, next, truncated) {
    rpc('recipient', 'events/poll', { name: 'impact_detected', arguments: scope, cursor },
      { resultType: 'complete', cursor: next, events: [], hasMore: false, truncated, nextPollMs: 1000 });
  }
  function read(resource, kind, body) {
    add({ source: 'verifier', kind, request: { method: 'GET', url: 'http://cell/v1/workspaces/workspace/' + resource },
      response: { status: 200, body } });
  }
  poll(null, 'old', false);
  hub('writer', 'recordWorkChange', { workspaceId, agentId: 'owner', summary: change.summary,
    kind: change.kind, severity: change.severity, command: { id: 'record' } }, { change });
  read('snapshot', 'cell-snapshot', { workspaceId, maxSequence: rows.length, revision: 2,
    state: { workspace: { id: workspaceId }, changes: { change }, impacts: { impact }, intents: { intent } } });
  read('events?after=0', 'cell-events', { count: rows.length, events: rows });
  poll('old', 'new', true);
  hub('recipient', 'listImpacts', { ...scope, targetAgentId: agentId }, { impacts: [impact] });
  poll('new', 'new', false);
  return bundle;
}

test('actual recipient reconciles the separately observed pending impact before continuing', () => {
  const capture = example();
  assert.deepEqual(gradeGapCapture(capture, revision), { workspaceId: capture.workspaceId, runId: capture.runId });
});

test('an explicit catch-up transition cannot precede reconciliation', () => {
  const capture = example();
  const status = { source: 'recipient', kind: 'caught-up', instanceId: capture.recipient.instanceId,
    scope: { workspaceId: capture.workspaceId, agentId: capture.recipient.agentId }, cursor: 'new' };
  capture.observations.push({ ...status, seq: 8 });
  gradeGapCapture(capture, revision);
  capture.observations.splice(5, 0, status);
  capture.observations.forEach((entry, i) => { entry.seq = i + 1; });
  assert.throws(() => gradeGapCapture(capture, revision), /before reconciling/);
});

test('server silence, verifier reads, stale capture and missing pending work cannot establish F7', () => {
  for (const mutate of [
    b => { b.revision = 'b'.repeat(40); },
    b => { b.observations[4].response.result.truncated = false; },
    b => { b.observations[5].source = 'verifier'; },
    b => { b.observations[5].instanceId = b.writer.instanceId; },
    b => { b.observations[5].response.result.content[0].text = JSON.stringify({ result: { impacts: [] } }); },
    b => { b.observations[6].request.params.cursor = 'old'; },
    b => { b.observations[2].response.body.maxSequence++; },
    b => { b.observations[2].response.body.state.intents.intent.teamRunId = 'another-run'; },
    b => { b.observations[3].response.body.events.pop(); },
    b => { [b.observations[5], b.observations[6]] = [b.observations[6], b.observations[5]];
      b.observations.forEach((e, i) => { e.seq = i + 1; }); },
  ]) {
    const capture = example();
    mutate(capture);
    assert.throws(() => gradeGapCapture(capture, revision));
  }
});
