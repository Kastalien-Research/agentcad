import assert from 'node:assert/strict';
import { isDeepStrictEqual as isEqual } from 'node:util';
import { decodeHubCall, nonempty as present, one, rpcResult } from './evidence.mjs';
import { cellResponse, capturedJournal } from './cell-evidence.mjs';

function checkPoll(entry, workspaceId, agentId, detected) {
  assert.equal(entry.source, 'recipient');
  const { name, arguments: scope, cursor } = entry.request.params;
  const result = rpcResult(entry);
  assert.equal(name, 'impact_detected');
  assert.deepEqual(scope, { workspaceId, agentId });
  assert.equal(result.resultType, 'complete');
  assert.equal(result.truncated, false);
  assert.ok(Array.isArray(result.events));
  present(result.cursor, 'poll response cursor');
  for (const event of result.events) {
    assert.equal(event.eventId, detected.eventId);
    assert.equal(event.timestamp, detected.occurredAt);
    assert.equal(event.name, name);
    assert.deepEqual(event.data, { impactId: detected.data.impact.impactId });
  }
  assert.ok(result.events.length <= 1, 'duplicate occurrence within one batch');
  if (cursor === null) assert.deepEqual(result.events, [], 'bootstrap must be empty');
  else present(cursor, 'resumed poll cursor');
  return { seq: entry.seq, requestId: entry.request.id, cursor, next: result.cursor, delivered: result.events.length === 1 };
}

function checkSnapshot(snapshot, facts, stage) {
  const { impact, change, problemId, recipient, workspaceId, post, ack, resolution } = facts;
  const { state, maxSequence, revision } = snapshot.body;
  assert.equal(snapshot.body.workspaceId, workspaceId);
  assert.equal(state.workspace.id, workspaceId);
  assert.ok(Number.isSafeInteger(maxSequence) && maxSequence >= 1);
  assert.ok(Number.isSafeInteger(revision) && revision > 0);
  assert.equal(revision, facts.rows[maxSequence - 1]?.aggregateRevision, 'snapshot revision and journal differ');
  const hasPost = stage !== 'before';
  const hasAck = stage === 'final' || stage === 'acknowledgement';
  assert.ok(maxSequence >= facts.detected.sequence);
  for (const [row, expected] of [[post, hasPost], [ack, hasAck], [resolution, stage === 'final']]) {
    assert.equal(row.sequence <= maxSequence, expected, `journal boundary at ${stage} for ${row.type}`);
  }
  assert.deepEqual(state.changes[change.changeId], change);
  const current = state.impacts[impact.impactId];
  assert.deepEqual(current, hasAck ? {
    ...impact, status: 'acknowledged', disposition: 'accepted', acknowledgedAt: ack.data.acknowledgedAt,
    ...(ack.data.note === undefined ? {} : { note: ack.data.note }),
  } : impact, `${stage} impact readback`);
  const messages = state.channels[problemId];
  assert.ok(Array.isArray(messages));
  const expected = facts.rows.slice(0, maxSequence)
    .filter(row => row.type === 'message_posted' && row.data.problemId === problemId)
    .map(row => row.data.message);
  assert.deepEqual(messages, expected, `${stage} channel readback differs from journal`);
  const problem = state.problems[problemId];
  assert.equal(problem.id, problemId);
  assert.equal(problem.workspaceId, workspaceId);
  assert.equal(problem.assignedTo, recipient);
  if (stage === 'final') {
    assert.equal(problem.status, 'resolved');
    assert.deepEqual(problem.output, resolution.data.output, 'final structured readback differs from committed output');
    assert.equal(problem.resolution, resolution.data.resolution);
  } else {
    assert.ok(['open', 'in-progress'].includes(problem.status), `${stage} problem already complete`);
    if (stage === 'before') assert.notEqual(problem.output?.sourceImpactId, impact.impactId, 'problem already carries revised artifact before recipient action');
  }
}

function gradeRun(run, revision) {
  const { workspaceId, runId, boundary, observations } = run;
  assert.equal(run.revision, revision, 'interruption capture is for a different revision');
  present(workspaceId, 'workspace ID');
  present(runId, 'run ID');
  assert.ok(Array.isArray(observations) && observations.length > 0);
  for (const [index, entry] of observations.entries()) {
    assert.equal(entry.seq, index + 1, 'capture sequence gap');
    assert.ok(['mcp', 'cell-events', 'cell-snapshot', 'interruption', 'delivery-suppressed'].includes(entry.kind), `unrecognized observation ${entry.kind}`);
  }
  const snapshots = observations.filter(entry => entry.kind === 'cell-snapshot');
  assert.equal(snapshots.length, 3, 'need before, interrupted and final cell snapshots');
  const [before, checkpoint, final] = ['before', 'interrupted', 'final'].map(stage => {
    const entry = one(snapshots.filter(item => item.stage === stage), `${stage} snapshot`);
    return { seq: entry.seq, body: cellResponse(entry, workspaceId, 'snapshot'), origin: new URL(entry.request.url).origin };
  });
  assert.equal(before.origin, final.origin);
  assert.equal(checkpoint.origin, final.origin);
  const cut = one(observations.filter(entry => entry.kind === 'interruption'), 'interruption');
  assert.equal(cut.source, 'verifier');
  present(cut.interruptedTurnId, 'interrupted recipient turn ID');
  present(cut.resumedTurnId, 'resumed recipient turn ID');
  assert.notEqual(cut.interruptedTurnId, cut.resumedTurnId, 'recipient must resume in a distinct turn');
  assert.equal(cut.stop?.turnId, cut.interruptedTurnId);
  assert.ok(['cancelled', 'interrupted', 'terminated'].includes(cut.stop.status), 'missing observed turn stop');
  assert.ok(before.seq < cut.seq && cut.seq < checkpoint.seq && checkpoint.seq < final.seq);

  const rows = capturedJournal(observations, workspaceId, final);
  assert.equal(rows[0]?.type, 'workspace_created', 'capture requires a fresh celld workspace journal');
  const changeRow = one(rows.filter(row => row.type === 'work_change_recorded'), 'writer change, including retries');
  const detected = one(rows.filter(row => row.type === 'impact_detected'), 'committed impact');
  const change = changeRow.data.change;
  const writer = present(change.agentId, 'writer agent');
  assert.equal(changeRow.actor.agentId, writer);
  assert.equal(change.workspaceId, workspaceId);
  assert.equal(change.kind, 'contract_changed');
  assert.equal(change.severity, 'blocking');
  assert.match(change.summary, /paymentMethodId.*integer.*UUIDv7\s+string/is, 'A4 payment contract scenario');
  assert.ok(changeRow.sequence < detected.sequence);
  assert.equal(detected.commandId, changeRow.commandId);
  assert.equal(detected.actor.agentId, writer);
  const impact = detected.data.impact;
  const recipient = present(impact.targetAgentId, 'target agent');
  const problemId = present(impact.targetProblemId, 'target problem');
  present(impact.impactId, 'durable impact ID');
  present(change.changeId, 'durable change ID');
  assert.notEqual(recipient, writer);
  assert.equal(impact.changeId, change.changeId);
  assert.equal(impact.status, 'pending');
  assert.equal(impact.severity, 'blocking');
  assert.ok(Array.isArray(impact.matchingReasons) && impact.matchingReasons.length);
  const declarations = rows.slice(0, changeRow.sequence - 1).filter(row => row.type === 'work_intent_declared');
  for (const agent of [writer, recipient]) {
    const intent = declarations.filter(row => row.data.intent.agentId === agent &&
      (agent === writer || row.data.intent.problemId === problemId)).at(-1)?.data.intent;
    assert.equal(intent?.teamRunId, runId, `expected ${agent}'s current intent in this run`);
    if (agent === recipient) {
      assert.ok(Number.isSafeInteger(intent.generation) && intent.generation > 0);
      assert.equal(intent.generation, impact.targetIntentGeneration);
    }
  }
  const after = rows.slice(detected.sequence);
  const post = one(after.filter(row => row.type === 'message_posted' && row.actor.agentId === recipient), 'durable recipient post');
  const ack = one(after.filter(row => row.type === 'impact_acknowledged'), 'durable acknowledgement');
  const resolution = one(after.filter(row => row.type === 'problem_status_changed' &&
    ['resolved', 'closed'].includes(row.data.status)), 'durable resolution');
  assert.ok(post.sequence < ack.sequence && ack.sequence < resolution.sequence, 'business effects are out of order');
  for (const row of [post, ack, resolution]) assert.equal(row.actor.agentId, recipient);
  assert.equal(post.data.problemId, problemId);
  assert.equal(post.data.message.agentId, recipient);
  present(post.data.message.id, 'committed message ID');
  const content = present(post.data.message.content, 'committed recipient response');
  assert.ok(/UUIDv7/i.test(content) || (/paymentMethodId/i.test(content) && /string|\?/i.test(content)),
    'recipient response must identify the payment contract change or ask about the affected field');
  assert.equal(cut.triggerCommandId, boundary === 'post' ? post.commandId : ack.commandId, 'interruption cut names the wrong committed command');
  assert.equal(ack.data.impactId, impact.impactId);
  assert.equal(ack.data.disposition, 'accepted');
  assert.equal(resolution.data.problemId, problemId);
  assert.equal(resolution.data.status, 'resolved');
  assert.equal(resolution.data.output?.paymentMethodIdType, 'string');
  assert.equal(resolution.data.output?.sourceImpactId, impact.impactId);
  assert.equal(new Set([changeRow, post, ack, resolution].map(row => row.commandId)).size, 4, 'command IDs reused across distinct actions');
  const facts = { rows, detected, impact, change, problemId, recipient, workspaceId, post, ack, resolution };
  checkSnapshot(before, facts, 'before');
  checkSnapshot(checkpoint, facts, boundary);
  checkSnapshot(final, facts, 'final');

  const mcp = observations.filter(entry => entry.kind === 'mcp');
  const polls = mcp.filter(entry => entry.request.method === 'events/poll').map(entry => checkPoll(entry, workspaceId, recipient, detected));
  const boots = polls.filter(poll => poll.cursor === null);
  assert.ok(boots.length && boots[0].seq === polls[0].seq, 'missing pre-change bootstrap');
  const accepted = new Set();
  for (const poll of polls) {
    if (poll.cursor !== null) assert.ok(accepted.has(poll.cursor), 'poll cursor absent from captured history');
    accepted.add(poll.next);
  }
  const original = polls.find(poll => poll.delivered && poll.seq < before.seq);
  assert.ok(original, 'missing original delivery before the first command');
  const replay = polls.find(poll => poll.delivered && poll.seq > checkpoint.seq && poll.seq < final.seq && poll.cursor === original.cursor);
  assert.ok(replay, 'missing redelivery from the retained pre-delivery cursor after interruption');
  const calls = mcp.flatMap(entry => {
    assert.ok(['writer', 'recipient', 'verifier'].includes(entry.source), 'unknown MCP observer');
    const call = decodeHubCall(entry);
    return call ? [{ ...call, seq: entry.seq, source: entry.source, turnId: entry.turnId }] : [];
  });
  const writes = calls.filter(call => call.method === 'recordWorkChange');
  assert.ok(writes.length, 'missing real writer request');
  assert.ok(boots[0].seq < writes[0].seq && writes[0].seq < original.seq);
  for (const call of writes) {
    assert.equal(call.source, 'writer');
    assert.deepEqual(call.args, writes[0].args, 'writer retry changed its command');
    assert.equal(call.args.agentId, writer);
    assert.equal(call.args.workspaceId, workspaceId);
    assert.equal(call.args.command?.id, changeRow.commandId);
    assert.equal(call.args.summary, change.summary);
    assert.equal(call.args.kind, change.kind);
    assert.equal(call.args.severity, change.severity);
    assert.deepEqual(call.result.change, change);
  }
  const resolutionCall = calls.find(call => call.seq > replay.seq && call.source === 'recipient' && call.method === 'updateProblem' &&
    call.args.problemId === problemId && call.args.status === 'resolved');
  assert.ok(resolutionCall, 'missing resumed resolution');
  const completedReplay = polls.find(poll => poll.delivered && poll.seq > resolutionCall.seq && poll.seq < final.seq && poll.cursor === original.cursor);
  assert.ok(completedReplay, 'missing redelivery after resolution');
  const recipientCalls = calls.filter(call => call.source === 'recipient' && call.seq > original.seq);
  for (const call of recipientCalls) {
    assert.equal(call.args.agentId, recipient, `explicit durable caller on ${call.method}`);
    assert.equal(call.args.workspaceId, workspaceId);
    if (call.seq < completedReplay.seq) assert.equal(call.turnId, call.seq < cut.seq ? cut.interruptedTurnId : cut.resumedTurnId);
    else {
      present(call.turnId, 'completed replay turn ID');
      assert.ok(![cut.interruptedTurnId, cut.resumedTurnId].includes(call.turnId), 'completed replay must enter a fresh turn');
    }
    if (call.seq > cut.seq) assert.ok(call.seq > replay.seq, 'recipient resumed before the duplicate delivery');
  }
  const firstReads = recipientCalls.filter(call => call.seq < before.seq);
  assert.ok(firstReads.some(call => call.method === 'listImpacts' && call.args.targetAgentId === recipient &&
    call.result.impacts?.some(record => isEqual(record, impact))), 'missing original recipient impact read');
  assert.ok(firstReads.some(call => call.method === 'readWorkspaceEvents' &&
    call.result.events?.some(row => isEqual(row, changeRow))),
  'missing recipient change read');

  const effects = [ ['postMessage', post], ['acknowledgeImpact', ack], ['updateProblem', resolution] ];
  const firstAction = {};
  for (const [method, row] of effects) {
    const attempts = calls.filter(call => call.seq > original.seq && call.method === method &&
      (method !== 'updateProblem' || ['resolved', 'closed'].includes(call.args.status)) &&
      (method !== 'postMessage' || call.args.agentId === recipient));
    assert.ok(attempts.length > 0, `no recipient ${method} command for durable effect`);
    firstAction[method] = attempts[0].seq;
    for (const call of attempts) {
      assert.equal(call.source, 'recipient', `someone else performed ${method}`);
      assert.equal(call.args.command?.id, row.commandId, `unstable command ID on ${method}`);
      assert.deepEqual(call.args, attempts[0].args, `retry changed ${method} arguments`);
      assert.ok(call.seq > before.seq && call.seq < final.seq);
      if (method === 'postMessage') {
        assert.equal(call.args.problemId, problemId);
        assert.equal(call.args.content, post.data.message.content);
        assert.deepEqual(call.result.message, post.data.message);
      } else if (method === 'acknowledgeImpact') {
        assert.equal(call.args.impactId, impact.impactId);
        assert.equal(call.args.disposition, 'accepted');
        assert.equal(call.result.impact.impactId, impact.impactId);
        assert.equal(call.result.impact.status, 'acknowledged');
      } else {
        assert.equal(call.args.problemId, problemId);
        assert.equal(call.args.status, 'resolved');
        assert.equal(call.args.intentGeneration, impact.targetIntentGeneration);
        assert.deepEqual(call.args.output, resolution.data.output);
        assert.equal(call.result.problem.id, problemId);
        assert.deepEqual(call.result.problem.output, resolution.data.output);
      }
    }
  }
  assert.ok(firstAction.postMessage < cut.seq);
  assert.equal(firstAction.acknowledgeImpact < cut.seq, boundary === 'acknowledgement');
  assert.ok(firstAction.updateProblem > replay.seq);
  // The interrupted turn must consult durable work before finishing the next
  // missing effect. Equivalent reads from the cell journal carry the same facts.
  const nextEffect = recipientCalls.find(call => call.seq > replay.seq && effects.some(([method]) => method === call.method));
  assert.ok(nextEffect, 'missing resumed business command');
  const readback = recipientCalls.filter(call => call.seq > replay.seq && call.seq < nextEffect.seq);
  const seenSequences = new Set();
  for (const call of readback.filter(item => item.method === 'readWorkspaceEvents')) {
    for (const row of call.result.events) {
      assert.deepEqual(row, rows[row.sequence - 1], 'reconciliation page differs from cell journal');
      seenSequences.add(row.sequence);
    }
  }
  function sawRow(expected) {
    // Later rows could supersede this fact. Require a complete suffix, across
    // any number of reads, through the independently observed checkpoint head.
    return rows.slice(expected.sequence - 1, checkpoint.body.maxSequence).every(row => seenSequences.has(row.sequence));
  }
  const currentState = checkpoint.body.state;
  const sawMessage = readback.some(call => call.method === 'readChannel' && call.args.problemId === problemId &&
    call.result.messages?.some(message => isEqual(message, post.data.message)));
  assert.ok(sawMessage || sawRow(post), 'recipient failed to reconcile committed channel post');
  const sawImpact = readback.some(call => call.method === 'listImpacts' && call.args.targetAgentId === recipient &&
    call.result.impacts?.some(record => isEqual(record, currentState.impacts[impact.impactId])));
  assert.ok(sawImpact || sawRow(boundary === 'post' ? detected : ack), 'recipient failed to reconcile acknowledgement status');
  const sawProblem = readback.some(call => call.method === 'listProblems' &&
    call.result.problems?.some(problem => isEqual(problem, currentState.problems[problemId])));
  const lastProblem = rows.slice(0, checkpoint.body.maxSequence).findLast(row =>
    ['problem_claimed', 'problem_status_changed'].includes(row.type) && row.data.problemId === problemId);
  assert.ok(sawProblem || (lastProblem && sawRow(lastProblem)), 'recipient failed to reconcile unfinished problem');
  const afterCompletion = recipientCalls.filter(call => call.seq > completedReplay.seq && call.seq < final.seq);
  function readResolved(call) {
    return (call.method === 'listProblems' &&
      call.result.problems?.some(problem => isEqual(problem, final.body.state.problems[problemId]))) ||
      (call.method === 'readWorkspaceEvents' && call.result.events?.some(row => isEqual(row, resolution)));
  }
  const suppressions = observations.filter(entry => entry.kind === 'delivery-suppressed');
  if (suppressions.length) {
    const observed = one(suppressions, 'completed delivery suppression');
    assert.equal(observed.source, 'recipient');
    assert.ok(completedReplay.seq < observed.seq && observed.seq < final.seq);
    assert.equal(observed.pollRequestId, completedReplay.requestId);
    assert.equal(observed.eventId, detected.eventId);
    assert.equal(observed.impactId, impact.impactId);
    assert.equal(observed.resolutionCommandId, resolution.commandId);
    assert.equal(afterCompletion.length, 0, 'suppressed delivery started a recipient turn');
    assert.ok(recipientCalls.some(call => resolutionCall.seq < call.seq && call.seq < completedReplay.seq && readResolved(call)),
      'suppressed delivery requires a previously reconciled resolved artifact');
  } else {
    const retry = afterCompletion.find(call => effects.some(([method]) => method === call.method));
    const inspected = afterCompletion.filter(call => !retry || call.seq < retry.seq);
    assert.ok(inspected.some(readResolved), 'completed redelivery must reconcile the resolved artifact');
  }
  return { workspaceId, runId };
}

export function gradePartialBundle(bundle, revision) {
  assert.match(revision, /^[0-9a-f]{40}$/u, 'expected implementation SHA');
  assert.equal(bundle?.revision, revision, 'missing or stale A4 capture');
  assert.ok(Array.isArray(bundle.runs) && bundle.runs.length === 2, 'A4 requires two interrupted runs');
  const runs = ['post', 'acknowledgement'].map(boundary =>
    gradeRun(one(bundle.runs.filter(run => run.boundary === boundary), `${boundary} interruption run`), revision));
  assert.notEqual(runs[0].workspaceId, runs[1].workspaceId, 'interruption scenarios reused a workspace');
  assert.notEqual(runs[0].runId, runs[1].runId, 'interruption scenarios reused a correlation ID');
  return { runs };
}

export async function gradePartial(ctx) {
  return gradePartialBundle(ctx.partialBundle, ctx.revision);
}
