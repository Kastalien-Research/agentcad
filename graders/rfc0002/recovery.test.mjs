import assert from 'node:assert/strict';
import test from 'node:test';
import { assertKnownGap, assertPendingRecovery, assertRetainedPage } from './recovery.mjs';

const expected = ['a', 'b'].map(id => ({
  eventId: 'workspace:' + id, name: 'impact_detected', timestamp: '2026-01-01T00:00:00Z', data: { impactId: id },
}));
const page = { resultType: 'complete', events: [expected[0]], cursor: 'after-a',
  truncated: false, hasMore: true, nextPollMs: 2000 };

test('retained replay preserves ordering and the watermark across bounded pages', () => {
  assertRetainedPage(page, expected, 'head');
  assertRetainedPage({ ...page, cursor: 'past-noise', events: [] }, expected, 'head');
  assertRetainedPage({ ...page, cursor: 'after-b', events: [expected[1]], hasMore: false }, expected.slice(1), 'after-a');
  const corruptions = [
    { events: [expected[1]] }, { hasMore: false }, { truncated: true },
    { cursor: 'head' }, { events: expected }, { cursor: null }, { events: [], hasMore: false },
  ];
  for (const mutation of corruptions) {
    assert.throws(() => assertRetainedPage({ ...page, ...mutation }, expected, 'head'));
  }
  assert.throws(() => assertRetainedPage(page, expected.slice(1), 'after-a'), 'duplicate after cursor accepted');
});

test('bounded replay requires a gap signal and a replacement cursor', () => {
  const gap = { ...page, truncated: true, cursor: 'new-head', events: [], hasMore: false };
  assertKnownGap(gap, 'old-head');
  for (const mutation of [{ truncated: false }, { cursor: 'old-head' }, { events: expected.slice(0, 1) }]) {
    assert.throws(() => assertKnownGap({ ...gap, ...mutation }, 'old-head'));
  }
});

test('pending reconciliation recovers all skipped work exactly for the caller', () => {
  const impacts = expected.map(event => ({ impactId: event.data.impactId, targetAgentId: 'recipient', status: 'pending' }));
  assertPendingRecovery({ impacts: [...impacts].reverse() }, expected, 'recipient');
  for (const mutation of [
    impacts.slice(1), [impacts[0], impacts[0]],
    [impacts[0], { ...impacts[1], status: 'acknowledged' }],
    [impacts[0], { ...impacts[1], targetAgentId: 'stranger' }],
  ]) {
    assert.throws(() => assertPendingRecovery({ impacts: mutation }, expected, 'recipient'));
  }
});
