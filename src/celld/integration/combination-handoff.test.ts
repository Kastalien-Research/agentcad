import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { connectHub, handoffEvent } from '../../../plugins/unicomplex-impact/hub.mjs';
import { checkCombination } from '../../../scripts/check-combination.mjs';
import { createPair } from '../../../scripts/fixtures/combination.mjs';

// Three independent MCP callers. Only the local harness selects the trusted
// checker. No command, branch reference or path comes from channel text.
it('routes a witnessed failure between disjoint edits, then verifies the repaired pair from the other side', async () => {
  const pair = createPair();
  onTestFinished(pair.close);
  const before = checkCombination(pair.options);
  expect(before.outcome).toBe('combination-failed');

  const teamRunId = randomUUID();
  const cmd = (label: string) => ({ id: teamRunId + '-' + label, teamRunId });
  const url = process.env.CELLD_IT_HUB_URL! + '/mcp/modern';
  const producer = connectHub(url);
  const { agentId } = await producer.hub('register', { name: 'warehouse-' + teamRunId });
  const { workspaceId } = await producer.hub('createWorkspace', {
    agentId, name: teamRunId, description: 'Disjoint change check', backend: 'celld', command: cmd('workspace'),
  });
  const scope = { agentId, workspaceId };
  const author = (method: string, args: object) => producer.hub(method, { ...scope, ...args });
  const joinTask = async (name: string) => {
    const client = connectHub(url);
    const { agentId } = await client.hub('register', { name: name + '-' + teamRunId });
    const actor = { agentId, workspaceId };
    const call = (method: string, args: object) => client.hub(method, { ...actor, ...args });
    await call('joinWorkspace', { command: cmd(name + '-join') });
    const { problem } = await call('createProblem', { title: name, description: name, command: cmd(name + '-create') });
    const problemId = problem.id;
    await call('claimProblem', { problemId, command: cmd(name + '-claim') });
    await call('declareWorkIntent', {
      problemId, writeScopes: [name + '.mjs'], branchId: name, command: cmd(name + '-intent'),
      leaseUntil: new Date(Date.now() + 300_000).toISOString(),
    });
    const cursor = await client.initialImpactCursor(actor, handoffEvent);
    return { call, agentId, problemId, poll: () => client.poll(actor, cursor, handoffEvent) };
  };
  const cart = await joinTask('cart');
  const other = await joinTask('unrelated');
  const { problemId } = cart;
  const { problems: [task] } = await author('listProblems', { problemId, includeIntents: true });
  const [intent] = task.intents;
  expect(intent).toMatchObject({ branchId: 'cart', agentId: cart.agentId, writeScopes: ['cart.mjs'] });
  const authorCursor = await producer.initialImpactCursor(scope, handoffEvent);
  const named = {
    agentId: intent.agentId, problemId, intentGeneration: intent.generation,
    reason: 'The quantity round trip failed only with both commits.',
  };
  const receipt = {
    kind: 'combined-check', scopes: ['warehouse.mjs'], severity: 'blocking', alsoNotify: [named],
    summary: JSON.stringify(before), openingQuestion: 'Can the cart preserve fractional quantities?',
    command: cmd('change'),
  };
  const { contacts, change } = await author('recordWorkChange', receipt);
  expect(contacts).toHaveLength(1);
  const [{ impactId, openingMessageId }] = contacts;
  expect(contacts[0].matchingReasons).toEqual([{ kind: 'explicit', source: named.reason, target: problemId }]);
  expect((await cart.poll()).notices).toEqual([{ impactId }]);
  const { events: [row] } = await cart.call('readWorkspaceEvents', { changeId: change.changeId });
  expect(row.data.change.agentId).toBe(agentId);
  const received = JSON.parse(row.data.change.summary);
  expect(received).toEqual(before);
  expect(checkCombination(pair.options)).toEqual(received);
  const done = { problemId, status: 'resolved', intentGeneration: intent.generation, resolution: 'Verified the repaired cart' };
  await expect(cart.call('updateProblem', { ...done, command: cmd('premature') }))
    .rejects.toThrow(/BLOCKING_IMPACT_UNACKNOWLEDGED/);
  const ack = { impactId, disposition: 'accepted', note: 'Reproduced on both pinned tips', command: cmd('ack') };
  await cart.call('acknowledgeImpact', ack);
  const afterAck = await author('listProblems', { problemId });
  expect(afterAck.problems[0].status).toBe('in-progress');
  expect((await cart.call('listImpacts', { needsAttention: true })).count).toBe(1);

  const fixed = pair.repair();
  const after = checkCombination(pair.options);
  expect(after.outcome).toBe('no-failure-observed');
  expect(after.checkSha256).toBe(before.checkSha256);
  expect(after.commits).toEqual({ ...before.commits, right: fixed });
  const answer = {
    problemId, impactId, replyTo: openingMessageId, content: 'Retained two fractional digits at ' + fixed,
    command: cmd('reply'),
  };
  const { message } = await cart.call('postMessage', answer);
  const output = { sourceImpactId: impactId, check: after };
  const complete = { ...done, output, command: cmd('done') };
  await cart.call('updateProblem', complete);
  // Replay an interrupted turn. Neither the conversation nor the proof may fork.
  for (const [method, args] of [['acknowledgeImpact', ack], ['postMessage', answer], ['updateProblem', complete]] as const) {
    expect((await cart.call(method, args)).coordination.replayed).toBe(true);
  }
  expect((await producer.poll(scope, authorCursor, handoffEvent)).notices).toEqual([{ impactId, messageId: message.id }]);
  expect((await other.poll()).notices).toEqual([]);
  const { messages } = await author('readChannel', { problemId, impactId });
  expect(messages.map((m: { id: string }) => m.id)).toEqual([openingMessageId, message.id]);
  const { problems: [saved] } = await author('listProblems', { problemId });
  expect(saved).toMatchObject({ status: 'resolved', output });
  expect(checkCombination(pair.options)).toEqual(saved.output.check);
  expect((await cart.call('listImpacts', { needsAttention: true })).count).toBe(0);
  const { events } = await author('readWorkspaceEvents', { headersOnly: true });
  expect(events.filter((e: { type: string }) => e.type === 'impact_acknowledged')).toHaveLength(1);
  const dir = process.env.CELLD_IT_EVIDENCE_DIR!;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'combination-handoff.json'), JSON.stringify({
    workspaceId, problemId, impactId, before, messages, saved, events,
  }, null, 2));
});
