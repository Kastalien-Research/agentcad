import test from 'node:test';
import assert from 'node:assert/strict';
import { gradePartialBundle } from './partial.mjs';

// Tiny in-memory captures exercise the evidence predicate only. They never
// contact a Hub, run a recipient, or enter the release command's evidence path.
const revision = 'e'.repeat(40);
const capturedAt = '2026-12-07T10:00:00Z';
function sample(boundary) {
  const workspaceId = 'workspace-' + boundary;
  const runId = 'run-' + boundary;
  const writer = 'schema-owner';
  const recipient = 'api-consumer';
  const problemId = 'problem';
  const problem = { id: problemId, workspaceId, assignedTo: recipient, status: 'in-progress' };
  const change = { workspaceId, agentId: writer, changeId: 'change', kind: 'contract_changed',
    severity: 'blocking', summary: 'paymentMethodId changes from integer to UUIDv7 string' };
  const impact = { impactId: 'impact', changeId: 'change', targetProblemId: problemId, targetAgentId: recipient,
    status: 'pending', severity: 'blocking', targetIntentGeneration: 1, matchingReasons: [{ kind: 'scope', source: 'payment', target: 'payment' }] };
  const message = { id: 'message', agentId: recipient, content: 'The consumer must now accept UUIDv7 strings.', timestamp: capturedAt };
  const accepted = { ...impact, status: 'acknowledged', disposition: 'accepted', acknowledgedAt: capturedAt };
  const output = { sourceImpactId: impact.impactId, paymentMethodIdType: 'string' };
  const fixed = { ...problem, status: 'resolved', resolution: 'validator updated', output };
  const rows = [];
  function row(type, agentId, commandId, data) {
    const sequence = rows.length + 1;
    const record = { eventId: workspaceId + ':' + sequence, workspaceId, sequence, aggregateRevision: sequence,
      actor: { agentId }, type, commandId, occurredAt: capturedAt, data };
    rows.push(record);
    return record;
  }
  row('workspace_created', writer, 'create', { workspace: { id: workspaceId } });
  row('problem_claimed', recipient, 'claim', { problemId, assignedTo: recipient, status: 'in-progress' });
  for (const agent of [writer, recipient]) row('work_intent_declared', agent, 'intent-' + agent,
    { intent: { teamRunId: runId, problemId, agentId: agent, generation: 1 } });
  const changeRow = row('work_change_recorded', writer, 'record', { change });
  const detected = row('impact_detected', writer, 'record', { impact });
  const postRow = row('message_posted', recipient, 'post', { problemId, message });
  const ack = row('impact_acknowledged', recipient, 'ack', { impactId: impact.impactId, disposition: 'accepted', acknowledgedAt: capturedAt });
  const resolution = row('problem_status_changed', recipient, 'resolve', { problemId, status: 'resolved', resolution: fixed.resolution, output });
  const observations = [];
  let turnId = 'initial';
  function observe(source, kind, data) { observations.push({ seq: observations.length + 1, kind, source, ...data }); }
  function rpc(source, method, params, result) {
    const id = observations.length + 1;
    observe(source, 'mcp', { turnId, request: { jsonrpc: '2.0', id, method, params }, response: { jsonrpc: '2.0', id, result } });
  }
  function call(source, method, args, result) {
    const code = `async () => await tb.hub.${method}(${JSON.stringify({ workspaceId, agentId: source === 'writer' ? writer : recipient, ...args })})`;
    rpc(source, 'tools/call', { name: 'thoughtbox_execute', arguments: { code } },
      { content: [{ type: 'text', text: JSON.stringify({ result }) }] });
  }
  function poll(cursor) {
    const event = { eventId: detected.eventId, name: 'impact_detected', timestamp: capturedAt, data: { impactId: impact.impactId } };
    rpc('recipient', 'events/poll', { name: event.name, arguments: { workspaceId, agentId: recipient }, cursor },
      { resultType: 'complete', events: cursor ? [event] : [], cursor: cursor ? 'next' : 'start', truncated: false, hasMore: false, nextPollMs: 1000 });
  }
  const base = `http://cell.test/v1/workspaces/${workspaceId}`;
  function snapshot(stage, rowAtHead, current, messages, task) {
    observe('verifier', 'cell-snapshot', { stage, request: { method: 'GET', url: base + '/snapshot' },
      response: { status: 200, body: { workspaceId, maxSequence: rowAtHead.sequence, revision: rowAtHead.aggregateRevision,
        state: { workspace: { id: workspaceId }, changes: { change }, impacts: { impact: current },
          channels: { [problemId]: messages }, problems: { [problemId]: task } } } } });
  }
  const acknowledge = () => call('recipient', 'acknowledgeImpact',
    { impactId: impact.impactId, disposition: 'accepted', command: { id: 'ack' } }, { impact: accepted });
  poll(null);
  call('writer', 'recordWorkChange', { kind: change.kind, severity: change.severity, summary: change.summary, command: { id: 'record' } }, { change });
  poll('start');
  call('recipient', 'listImpacts', { targetAgentId: recipient }, { impacts: [impact] });
  call('recipient', 'readWorkspaceEvents', {}, { events: [changeRow] });
  snapshot('before', detected, impact, [], problem);
  call('recipient', 'postMessage', { problemId, content: message.content, command: { id: 'post' } }, { message });
  if (boundary === 'acknowledgement') acknowledge();
  turnId = 'resumed';
  observe('verifier', 'interruption', { interruptedTurnId: 'initial', resumedTurnId: turnId, triggerCommandId: boundary === 'post' ? 'post' : 'ack', stop: { turnId: 'initial', status: 'terminated' } });
  const atCut = boundary === 'acknowledgement' ? accepted : impact;
  snapshot('interrupted', boundary === 'acknowledgement' ? ack : postRow, atCut, [message], problem);
  poll('start');
  call('recipient', 'readChannel', { problemId }, { messages: [message] });
  call('recipient', 'listImpacts', { targetAgentId: recipient }, { impacts: [atCut] });
  call('recipient', 'listProblems', {}, { problems: [problem] });
  if (boundary === 'post') acknowledge();
  call('recipient', 'updateProblem', { problemId, status: 'resolved', resolution: fixed.resolution, intentGeneration: 1, output, command: { id: 'resolve' } }, { problem: fixed });
  turnId = 'completed-replay';
  poll('start');
  call('recipient', 'listProblems', {}, { problems: [fixed] });
  snapshot('final', resolution, accepted, [message], fixed);
  observe('verifier', 'cell-events', { request: { method: 'GET', url: base + '/events?after=0' }, response: { status: 200, body: { count: rows.length, events: rows } } });
  return JSON.parse(JSON.stringify({ workspaceId, runId, revision, boundary, observations }));
}
const capture = () => ({ revision, runs: [sample('post'), sample('acknowledgement')] });
const check = bundle => gradePartialBundle(bundle, revision);
function renumber(run) { run.observations.forEach((item, index) => { item.seq = index + 1; }); }
function byStage(run, stage) { return run.observations.find(item => item.stage === stage).response.body; }
function byCall(run, name) { return run.observations.filter(item => item.request?.params?.arguments?.code?.includes('tb.hub.' + name + '(')); }

test('observed interrupted states, replay and durable commands in both scenarios', () => {
  assert.equal(check(capture()).runs.length, 2);
});

for (const [name, corrupt, expected] of [
  ['acknowledgement presented as completion', run => { byStage(run, 'final').state.problems.problem.status = 'in-progress'; }, /resolved/],
  ['poll silently acknowledges the impact', run => { byStage(run, 'before').state.impacts.impact.status = 'acknowledged'; }, /before impact readback/],
  ['duplicate committed channel write', run => {
    const page = run.observations.at(-1).response.body;
    const clone = structuredClone(page.events.find(row => row.type === 'message_posted'));
    clone.sequence = ++page.count;
    clone.eventId = `extra-${clone.sequence}`;
    clone.commandId = 'new-command';
    page.events.push(clone);
    byStage(run, 'final').maxSequence = clone.sequence;
  }, /durable recipient post/],
  ['recipient resumes without reading unfinished problem', run => {
    run.observations = run.observations.filter(item => !byCall(run, 'listProblems').includes(item));
    renumber(run);
  }, /unfinished problem/],
  ['replayed command changes ID despite one durable effect', run => {
    const retry = structuredClone(byCall(run, 'postMessage')[0]);
    retry.turnId = 'resumed';
    retry.request.params.arguments.code = retry.request.params.arguments.code.replace('"id":"post"', '"id":"second-post"');
    run.observations.splice(run.observations.indexOf(byCall(run, 'updateProblem')[0]), 0, retry);
    renumber(run);
  }, /unstable command ID/],
  ['only a single delivery', run => {
    for (const replay of run.observations.filter(item => item.request?.method === 'events/poll').slice(2)) replay.response.result.events = [];
  }, /missing redelivery/],
  ['completed impact is never replayed', run => {
    run.observations.filter(item => item.request?.method === 'events/poll').at(-1).response.result.events = [];
  }, /missing redelivery after resolution/],
  ['completed replay ignores the artifact', run => {
    run.observations = run.observations.filter(item => item !== byCall(run, 'listProblems').at(-1));
    renumber(run);
  }, /reconcile the resolved artifact/],
  ['wrong impact in final artifact', run => { byStage(run, 'final').state.problems.problem.output.sourceImpactId = 'wrong'; }, /structured readback/],
  ['journal omitted its tail', run => { const page = run.observations.at(-1).response.body; page.events.pop(); page.count--; }, /final head/],
  ['same turn is counted twice', run => { run.observations.find(item => item.kind === 'interruption').resumedTurnId = 'initial'; }, /distinct turn/],
  ['stale implementation capture', run => { run.revision = 'b'.repeat(40); }, /different revision/],
]) {
  test(`rejects ${name}`, () => {
    const bundle = capture();
    corrupt(bundle.runs[0]);
    assert.throws(() => check(bundle), expected);
  });
}

test('reconciles the same stored facts across multiple journal pages and rejects a missing intervening row', () => {
  const bundle = capture();
  const run = bundle.runs[1];
  const rows = run.observations.at(-1).response.body.events;
  const head = byStage(run, 'interrupted').maxSequence;
  const read = byCall(run, 'readWorkspaceEvents')[0];
  const pages = rows.slice(0, head).map((row, index) => {
    const call = structuredClone(read);
    call.turnId = 'resumed';
    call.request.id = call.response.id = 100 + index;
    call.request.params.arguments.code = `async () => await tb.hub.readWorkspaceEvents(${JSON.stringify({
      workspaceId: run.workspaceId, agentId: 'api-consumer', after: row.sequence - 1, limit: 1,
    })})`;
    call.response.result.content[0].text = JSON.stringify({ result: { count: 1, events: [row] } });
    return call;
  });
  const firstRead = run.observations.indexOf(byCall(run, 'readChannel')[0]);
  run.observations.splice(firstRead, 3, ...pages);
  renumber(run);
  assert.equal(check(bundle).runs.length, 2);
  run.observations.splice(firstRead + head - 2, 1);
  renumber(run);
  assert.throws(() => check(bundle), /reconcile committed channel post/);
});


test('accepts observable suppression of a completed delivery after the candidate verified its artifact', () => {
  const bundle = capture();
  const run = bundle.runs[0];
  const completed = run.observations.filter(item => item.request?.method === 'events/poll').at(-1);
  const finalRead = byCall(run, 'listProblems').at(-1);
  finalRead.turnId = 'resumed';
  run.observations.splice(run.observations.indexOf(finalRead), 1);
  run.observations.splice(run.observations.indexOf(completed), 0, finalRead);
  const suppression = { source: 'recipient', kind: 'delivery-suppressed', pollRequestId: completed.request.id,
    eventId: completed.response.result.events[0].eventId, impactId: 'impact', resolutionCommandId: 'resolve' };
  run.observations.splice(run.observations.indexOf(completed) + 1, 0, suppression);
  renumber(run);
  assert.equal(check(bundle).runs.length, 2);
  run.observations.splice(run.observations.indexOf(finalRead), 1);
  renumber(run);
  assert.throws(() => check(bundle), /previously reconciled resolved artifact/);
});
