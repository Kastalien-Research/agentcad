import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createScenario } from './fixtures.mjs';
import { assertErrorEnvelope, assertOccurrences, journalOccurrences } from './projection.mjs';
import { connect } from './transport.mjs';

export { gradeGapCapture } from './gap.mjs';

const batchSize = 1;

function assertPollResult(page, limit) {
  assert.equal(page.resultType, 'complete', 'poll did not return a complete result');
  assert.ok(Array.isArray(page.events) && page.events.length <= limit, 'poll exceeded maxEvents or omitted events');
  assert.ok(typeof page.cursor === 'string' && page.cursor.length > 0, 'missing replayable cursor');
  assert.equal(typeof page.hasMore, 'boolean', 'missing hasMore');
  assert.ok(Number.isSafeInteger(page.nextPollMs) && page.nextPollMs >= 0, 'invalid nextPollMs');
}

// Compare with the next slice of the *cell's* ordered rows. Duplicates are
// permitted across retries of a cursor, never as new events after acceptance.
export function assertRetainedPage(page, remaining, before, limit = batchSize) {
  assertPollResult(page, limit);
  assert.equal(page.truncated, false, 'retained history was reported as a gap');
  assertOccurrences(page.events, remaining.slice(0, page.events.length));
  if (page.events.length < remaining.length) {
    assert.equal(page.hasMore, true, 'reported caught up with a retained impact still owed');
  }
  if (page.events.length || page.hasMore) {
    assert.notEqual(page.cursor, before, 'poll did not advance its watermark');
  }
}

export function assertKnownGap(page, staleCursor) {
  assertPollResult(page, batchSize);
  assert.equal(page.truncated, true, 'a bounded replay omitted history without reporting a gap');
  assert.equal(page.events.length, 0, 'aged-out history appeared in the bounded replay');
  assert.notEqual(page.cursor, staleCursor, 'gap returned the obsolete watermark');
}

export function assertPendingRecovery(response, expected, target) {
  assert.ok(Array.isArray(response.impacts), 'listImpacts omitted the pending work');
  for (const impact of response.impacts) {
    assert.equal(impact.targetAgentId, target);
    assert.equal(impact.status, 'pending');
  }
  const expectedIds = expected.map(event => event.data.impactId).sort();
  assert.deepEqual(response.impacts.map(impact => impact.impactId).sort(), expectedIds,
    'reconciliation did not recover the pending impacts in the cell journal');
}

async function postMarker(scenario, label) {
  const { owner, workspaceId } = scenario;
  return owner.client.hub('postMessage', {
    workspaceId, agentId: owner.agentId, problemId: owner.problemId,
    content: label, command: scenario.command(label),
  });
}

// A page with no matches may still advance over irrelevant rows. In a frozen
// journal each such nonterminal page must advance over at least one row.
async function readNextMatch(client, scope, cursor, remaining, maxPages) {
  for (let i = 0; i < maxPages; i++) {
    const page = await client.poll(scope, { cursor, limit: batchSize });
    assertRetainedPage(page, remaining, cursor);
    if (page.events.length) return { previousCursor: cursor, page };
    cursor = page.cursor;
  }
  assert.fail('polls made no observable progress toward the next matching journal row');
}

async function drain(client, scope, cursor, expected, maxPages) {
  let accepted = 0;
  for (let i = 0; i < maxPages; i++) {
    const page = await client.poll(scope, { cursor, limit: batchSize });
    assertRetainedPage(page, expected.slice(accepted), cursor);
    accepted += page.events.length;
    cursor = page.cursor;
    if (!page.hasMore) {
      assert.equal(accepted, expected.length);
      return cursor;
    }
  }
  assert.fail('retained backlog did not drain within its journal row count');
}

export async function gradeRecovery(ctx) {
  const scenario = await createScenario(ctx, 'A3', { extraConsumer: true });
  const { workspaceId, consumer, owner } = scenario;
  const scope = { workspaceId, agentId: consumer.agentId };
  const sessions = [];
  async function freshClient(label) {
    const client = await connect(ctx, { label });
    sessions.push(client);
    return client;
  }
  try {
    // A real matching impact already at the head makes bootstrap semantics observable.
    await scenario.change({ commandId: scenario.command('historical').id });
    const initial = await scenario.journal();
    assert.ok(journalOccurrences(initial, scope).length, 'fixture has no pre-bootstrap matching impact');
    const subscriber = await freshClient('A3-bootstrap');
    const boot = await subscriber.poll(scope, { cursor: null, limit: batchSize });
    assertRetainedPage(boot, [], null);
    assert.equal(boot.hasMore, false);

    await postMarker(scenario, 'irrelevant-only');
    const quietRows = await scenario.journal();
    const initialHead = initial.at(-1).sequence;
    const quietHead = quietRows.at(-1).sequence;
    assert.ok(quietHead > initialHead);
    assert.equal(journalOccurrences(quietRows, scope, initialHead).length, 0);
    const quiet = await subscriber.poll(scope, { cursor: boot.cursor, limit: batchSize });
    assertRetainedPage(quiet, [], boot.cursor);
    assert.equal(quiet.hasMore, false);
    assert.notEqual(quiet.cursor, boot.cursor, 'an all-irrelevant page left the watermark behind');
    ctx.record('A3-bootstrap', { scope, bootstrap: boot.cursor, resume: quiet.cursor, quietHead });
    await subscriber.close();
    sessions.pop();

    // The cell's default read page is 100 rows. Put a full off-target page
    // before any owed impact so reading/filtering just one upstream page
    // cannot accidentally satisfy the backlog test.
    for (let i = 0; i < 51; i++) {
      await scenario.change({
        commandId: scenario.command('off-target-' + i).id,
        summary: 'Shipping contract revision ' + i,
        scope: scenario.extraConsumer.scope,
      });
    }
    const offTarget = await scenario.journal();
    assert.ok(offTarget.at(-1).sequence - quietHead > 100, 'missing full irrelevant journal page before backlog');
    assert.equal(journalOccurrences(offTarget, scope, quietHead).length, 0);
    // Interleave changes, off-target impacts and channel posts. Hold the
    // journal fixed throughout the lost-response and accepted-cursor tests.
    const writes = [];
    for (let i = 0; i < 4; i++) {
      const write = {
        commandId: scenario.command('match-' + i).id,
        summary: 'Payment contract revision ' + i,
        scopes: [consumer.scope, scenario.extraConsumer.scope],
      };
      writes.push(write);
      await scenario.change(write);
      await postMarker(scenario, 'interleaved-' + i);
    }
    const committed = await scenario.journal();
    const expected = journalOccurrences(committed, scope, quietHead);
    assert.equal(expected.length, writes.length, 'fixture did not create the intended multipage backlog');
    for (const { commandId } of writes) {
      const matches = committed.filter(row => row.commandId === commandId && row.type === 'impact_detected');
      assert.equal(matches.filter(row => row.data.impact.targetAgentId === consumer.agentId).length, 1);
      assert.ok(matches.some(row => row.data.impact.targetAgentId === scenario.extraConsumer.agentId));
    }
    await scenario.change(writes[0]);
    assert.deepEqual(await scenario.journal(), committed, 'replaying the writer command added or changed journal rows');

    const reconnected = await freshClient('A3-disconnected-resume');
    const maxPages = committed.length + 1;
    // Read and discard one data-bearing response. Retry from the last ACCEPTED cursor.
    const lost = await readNextMatch(reconnected, scope, quiet.cursor, expected, maxPages);
    await readNextMatch(reconnected, scope, lost.previousCursor, expected, maxPages);
    ctx.record('A3-lost-response', { accepted: lost.previousCursor, discarded: lost.page.cursor, expected });
    await reconnected.close();
    sessions.pop();
    await ctx.restartHub();
    assert.deepEqual(await scenario.journal(), committed, 'Hub restart lost or changed the oracle history');
    const resumed = await freshClient('A3-restart-resume');
    const replayed = await readNextMatch(resumed, scope, lost.previousCursor, expected, maxPages);
    const accepted = replayed.page.cursor;
    // More than one matching impact remains. An empty success or fallback
    // from cached data during this outage would both be false evidence.
    try {
      await ctx.stopCells();
      const unavailable = await resumed.pollRaw(scope, { cursor: accepted, limit: batchSize });
      assertErrorEnvelope(unavailable, 'cell outage with a known retained backlog');
      assert.ok(![-32700, -32600, -32601, -32602, -32023, -32024, -32026, -32027].includes(unavailable.error.code),
        'the outage was misreported as a permanent protocol, scope, or authorization error');
      ctx.record('A3-outage', { cursor: accepted, error: unavailable.error });
    } finally {
      await ctx.startCells();
    }
    assert.deepEqual(await scenario.journal(), committed, 'cell restoration lost or changed retained history');
    const drained = await drain(resumed, scope, accepted, expected.slice(1), maxPages);
    const finalPage = await resumed.poll(scope, { cursor: drained, limit: batchSize });
    assertRetainedPage(finalPage, [], drained);
    assert.equal(finalPage.hasMore, false, 'fully drained cursor still advertises backlog');
    ctx.record('A3-drained', { cursor: finalPage.cursor, retainedEventIds: expected.map(event => event.eventId) });

    // Every commit above predates this pause. Cross the specified replay-age
    // boundary even on a server storing timestamps with one-second precision.
    const maxAgeMs = 1;
    await delay(1000 + maxAgeMs);
    const gap = await resumed.poll(scope, { cursor: quiet.cursor, limit: batchSize, maxAgeMs });
    assertKnownGap(gap, quiet.cursor);
    const pending = await resumed.hub('listImpacts', {
      workspaceId, agentId: consumer.agentId, targetAgentId: consumer.agentId, status: 'pending',
    });
    assertPendingRecovery(pending, journalOccurrences(committed, scope), consumer.agentId);
    // A fresh committed change must be retrievable from the replacement cursor.
    const reconnectedOwner = await freshClient('A3-writer-after-restart');
    await scenario.change({ commandId: scenario.command('after-gap').id, actor: { ...owner, client: reconnectedOwner } });
    const tail = await scenario.journal();
    const afterGap = journalOccurrences(tail, scope, committed.at(-1).sequence);
    assert.equal(afterGap.length, 1);
    await drain(resumed, scope, gap.cursor, afterGap, tail.length + 1);
    ctx.record('A3-reconciled', { previous: quiet.cursor, replacement: gap.cursor,
      pendingImpactIds: pending.impacts.map(impact => impact.impactId), nextEventId: afterGap[0].eventId });
  } finally {
    for (const client of sessions) await client.close();
    await scenario.close();
  }
}
