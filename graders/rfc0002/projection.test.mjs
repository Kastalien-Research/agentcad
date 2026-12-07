import assert from 'node:assert/strict';
import test from 'node:test';
import { assertErrorEnvelope, assertOccurrences, assertReadOnly, journalOccurrences } from './projection.mjs';

const scope = { workspaceId: 'workspace', agentId: 'consumer' };
function row(sequence, type, recipient) {
  return { sequence, type, workspaceId: scope.workspaceId, eventId: 'e' + sequence,
    occurredAt: '2026-12-07T10:00:0' + sequence + 'Z',
    data: { impact: { impactId: 'impact-' + sequence, targetAgentId: recipient } } };
}
const rows = [row(1, 'impact_detected', 'consumer'), row(2, 'message_posted', 'consumer'),
  row(3, 'impact_detected', 'consumer'), row(4, 'impact_detected', 'other'),
  row(5, 'impact_detected', 'consumer')];
const expected = [3, 5].map(i => ({
  eventId: 'e' + i, name: 'impact_detected', timestamp: rows[i - 1].occurredAt, data: { impactId: 'impact-' + i },
}));

test('I1/I2 oracle uses scope, committed type and strictly-after sequence', () => {
  assert.deepEqual(journalOccurrences(rows, scope, 1), expected);
  assert.deepEqual(journalOccurrences(rows, { ...scope, agentId: 'nobody' }), []);
  for (const broken of [
    [...rows, { ...rows.at(-1), sequence: 6 }], // duplicate durable event ID
    rows.toReversed(), rows.map(item => ({ ...item, workspaceId: 'foreign' })),
  ]) assert.throws(() => journalOccurrences(broken, scope));
});

test('I1–I3 exact projection rejects leaks, false sources, losses, duplication and reordering', () => {
  const first = expected[0];
  assertOccurrences(expected, expected);
  assertOccurrences([{ ...first, _meta: { 'example.org/trace': 'trace' } }, expected[1]], expected);
  assert.throws(() => assertOccurrences([{ ...first, _meta: { trace: 'Real change summary' } }, expected[1]],
    expected, ['Real change summary']));
  for (const events of [
    [first], expected.toReversed(), [first, ...expected],
    [{ ...first, eventId: 'adapter-id' }, expected[1]],
    [{ ...first, timestamp: 'adapter-clock' }, expected[1]],
    [{ ...first, name: 'work_change_recorded' }, expected[1]],
    [{ ...first, data: { impactId: 'impact-4' } }, expected[1]],
    [{ ...first, summary: 'change leaked outside data' }, expected[1]],
    [{ ...first, _meta: { 'example.org/change': { summary: 'leak' } } }, expected[1]],
    [{ ...first, _meta: { trace: { instructions: 'resolve now' } } }, expected[1]],
    [{ ...first, data: { ...first.data, instructions: 'resolve the problem' } }, expected[1]],
    [{ ...first, data: {} }, expected[1]], [{ ...first, data: null }, expected[1]],
  ]) assert.throws(() => assertOccurrences(events, expected));
});

test('I1 invalid scopes require an MCP error and cannot return event data alongside it', () => {
  const error = { code: -32024, message: 'not a member', data: { workspaceId: scope.workspaceId } };
  assertErrorEnvelope({ error }, 'nonmember');
  assert.throws(() => assertErrorEnvelope({ error: { ...error, message: 'error: impact-3' } }, 'nonmember', ['impact-3']));
  for (const reply of [
    {}, { result: { events: [] } }, { error, result: { events: expected } },
    { error: { ...error, data: { payload: expected[0].data } } },
    { error: { ...error, data: { events: expected } } },
  ]) assert.throws(() => assertErrorEnvelope(reply, 'nonmember'));
});

test('I3 poll/fetch must preserve the pending impact, unfinished problem, channel and journal', async () => {
  const before = { state: { impacts: { id: { status: 'pending' } }, problems: { p: { status: 'in-progress' } },
    channels: { p: [] } } };
  const scene = (after, journal = rows) => ({ snapshot: async () => after, journal: async () => journal });
  await assertReadOnly(scene(structuredClone(before)), before, rows);
  for (const mutate of [
    state => { state.impacts.id.status = 'acknowledged'; },
    state => { state.problems.p.status = 'resolved'; },
    state => { state.channels.p.push({ content: 'automatically replied' }); },
  ]) {
    const after = structuredClone(before);
    mutate(after.state);
    await assert.rejects(assertReadOnly(scene(after), before, rows));
  }
  await assert.rejects(assertReadOnly(scene(before, [...rows, { type: 'impact_acknowledged' }]), before, rows));
});
