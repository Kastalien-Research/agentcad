import assert from 'node:assert/strict';
import { createScenario } from './fixtures.mjs';

const NAME = 'impact_detected';

function nonempty(value, label) {
  assert.ok(typeof value === 'string' && value.length > 0, label + ' must be a nonempty string');
}

// The oracle consumes rows from the cell's own journal endpoint. Never infer a
// target from the change, the change receipt, the poll cursor, or the adapter.
export function journalOccurrences(rows, { workspaceId, agentId }, afterSequence = 0) {
  nonempty(workspaceId, 'oracle workspace');
  nonempty(agentId, 'oracle recipient');
  assert.ok(Array.isArray(rows), 'missing independent journal');
  const expected = [];
  const ids = new Set();
  let previous = 0;
  for (const row of rows) {
    assert.equal(row.workspaceId, workspaceId, 'oracle returned a foreign workspace');
    assert.ok(Number.isSafeInteger(row.sequence) && row.sequence > previous, 'oracle journal order');
    previous = row.sequence;
    nonempty(row.eventId, 'oracle event ID');
    assert.ok(!ids.has(row.eventId), 'ambiguous durable event ID');
    ids.add(row.eventId);
    if (row.sequence <= afterSequence || row.type !== NAME) continue;
    const impact = row.data.impact;
    nonempty(impact.targetAgentId, 'committed target agent');
    nonempty(impact.impactId, 'committed impact ID');
    if (impact.targetAgentId === agentId) {
      nonempty(row.occurredAt, 'committed occurrence timestamp');
      expected.push({ eventId: row.eventId, name: NAME, timestamp: row.occurredAt, data: { impactId: impact.impactId } });
    }
  }
  return expected;
}

export function assertOccurrences(events, expected, protectedText = []) {
  assert.ok(Array.isArray(events), 'poll must return events');
  const actual = events.map(occurrence => {
    const { _meta, ...fields } = occurrence;
    if (_meta !== undefined) {
      assert.ok(_meta && typeof _meta === 'object' && !Array.isArray(_meta), 'invalid protocol metadata');
      assertNoApplicationContent(_meta, 'I3: poll metadata');
      assertNoEcho(_meta, protectedText, 'I3: poll metadata');
    }
    // A poll occurrence has no per-event cursor. All application fields,
    // including unadvertised top-level fields, participate in the comparison.
    return fields;
  });
  assert.deepEqual(actual, expected, 'I1–I3: occurrences must equal the ordered, scoped journal projection');
}

export function assertErrorEnvelope(reply, label, protectedText = []) {
  assert.ok(reply && typeof reply === 'object' && !Object.hasOwn(reply, 'result'),
    label + ': an invalid poll must never carry a successful or partial result');
  assert.ok(Number.isInteger(reply.error?.code) && typeof reply.error.message === 'string',
    label + ': expected an MCP protocol error');

  // Beta permits diagnostic error.data, including an invalid field name.
  // No branch of an error response may carry application records.
  assertNoApplicationContent(reply, label);
  assertNoEcho(reply.error, protectedText, label);
}

const applicationKeys = new Set([
  'impactId', 'eventId', 'changeId', 'change', 'impact', 'instructions', 'prompt', 'summary',
  'matchingReasons', 'contractRefs', 'assumptionIds', 'scopes', 'severity', 'targetProblemId',
]);

function assertNoApplicationContent(value, label) {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (key === 'events') assert.deepEqual(child, [], label + ': unexpected events');
    assert.ok(!applicationKeys.has(key.split('/').at(-1)), label + ': leaked application field ' + key);
    assertNoApplicationContent(child, label);
  }
}

// Catch real record contents even when copied under an unrelated metadata
// key or serialized into a plain diagnostic string.
function assertNoEcho(value, protectedText, label) {
  const wire = JSON.stringify(value);
  for (const token of protectedText) {
    assert.ok(!wire.includes(token), label + ': leaked recorded or client-supplied event contents');
  }
}

function journalPrivateText(rows) {
  const tokens = new Set();
  for (const row of rows) {
    if (row.type === 'work_change_recorded') {
      tokens.add(row.data.change.changeId);
      tokens.add(row.data.change.summary);
    }
    if (row.type === NAME) tokens.add(row.data.impact.impactId);
  }
  return [...tokens];
}

function scopeOf(scene, actor) {
  return { workspaceId: scene.workspaceId, agentId: actor.agentId };
}

function assertRetainedPage(page) {
  assert.equal(page.resultType, 'complete');
  assert.equal(page.truncated, false, 'fresh retained journal reported a gap');
  nonempty(page.cursor, 'retained poll cursor');
  assert.equal(typeof page.hasMore, 'boolean', 'poll backlog indicator');
  assert.ok(Number.isSafeInteger(page.nextPollMs) && page.nextPollMs >= 0, 'invalid or missing nextPollMs');
  assert.ok(Array.isArray(page.events), 'poll events');
}

async function subscribe(scene, actor, head) {
  const scope = scopeOf(scene, actor);
  const page = await actor.client.poll(scope, { cursor: null });
  assertRetainedPage(page);
  assertOccurrences(page.events, []);
  assert.equal(page.hasMore, false, 'fresh subscription must start at committed head');
  return { scene, actor, scope, head, cursor: page.cursor };
}

async function checkSubscription(sub, rows) {
  const expected = journalOccurrences(rows, sub.scope, sub.head);
  const protectedText = journalPrivateText(rows);
  const seen = [];
  const cursors = new Set([sub.cursor]);
  let cursor = sub.cursor;
  // Each advancing page consumes at least one row. Bound the loop using the
  // independent journal so an adapter cannot keep this gate alive indefinitely.
  for (let i = 0; i <= rows.length + 1; i++) {
    const page = await sub.actor.client.poll(sub.scope, { cursor, limit: 1 });
    assertRetainedPage(page);
    assert.ok(page.events.length <= 1, 'caller batch limit');
    seen.push(...page.events);
    assertOccurrences(seen, expected.slice(0, seen.length), protectedText);
    if (!page.hasMore) {
      assertOccurrences(seen, expected);
      const quiet = await sub.actor.client.poll(sub.scope, { cursor: page.cursor, limit: 1 });
      assertRetainedPage(quiet);
      assertOccurrences(quiet.events, []);
      assert.equal(quiet.hasMore, false, 'retained backlog after completed drain');
      return expected;
    }
    assert.ok(!cursors.has(page.cursor), 'undrained poll repeated its cursor');
    cursors.add(page.cursor);
    cursor = page.cursor;
  }
  assert.fail('poll did not finish draining the retained journal');
}

async function checkImpactReads(sub, rows, expected) {
  const { scope, actor } = sub;
  const { impacts } = await actor.client.hub('listImpacts', { ...scope, targetAgentId: actor.agentId });
  assert.ok(Array.isArray(impacts));
  assert.ok(impacts.every(impact => impact.targetAgentId === actor.agentId), 'listImpacts target filter');
  for (const { data: { impactId } } of expected) {
    const impact = impacts.find(record => record.impactId === impactId);
    assert.ok(impact, 'F5: recipient could not dereference ' + impactId);
    const committed = rows.find(row => row.type === NAME && row.data.impact.impactId === impactId).data.impact;
    assert.deepEqual(impact, committed, 'impact read lost or altered committed evidence');
    assert.equal(impact.status, 'pending', 'I3: poll or fetch acknowledged an impact');
    assert.ok(impact.matchingReasons.length > 0, 'fixture impact has no matching reason');

    const source = rows.find(row => row.type === 'work_change_recorded' && row.data.change.changeId === impact.changeId);
    assert.ok(source, 'impact changeId must join to a committed change');
    const page = await actor.client.hub('readWorkspaceEvents', { ...scope, after: source.sequence - 1, limit: 1 });
    assert.equal(page.events?.length, 1, 'F5: recipient could not read referenced change');
    assert.deepEqual(page.events[0], source, 'F5: recipient saw a different change row');
  }
}

async function checkRejected(client, scope, options, label, code, protectedText) {
  const reply = await client.pollRaw(scope, options);
  assertErrorEnvelope(reply, label, protectedText);
  if (code !== undefined) {
    const codes = Array.isArray(code) ? code : [code];
    assert.ok(codes.includes(reply.error.code), label + ': unexpected Beta code ' + reply.error.code);
  }
}

async function checkInvalidScopes(a, b, subscription, fake, protectedText) {
  const { scope, cursor } = subscription;
  const client = a.consumer.client;
  const rejected = (args, options, label, code) => checkRejected(client, args, options, label, code, protectedText);
  for (const invalid of [
    {}, { workspaceId: scope.workspaceId }, { agentId: scope.agentId },
    { ...scope, agentId: '' }, { ...scope, workspaceId: '' },
    { ...scope, agentId: [scope.agentId] }, { ...scope, workspaceId: 5 },
  ]) {
    await rejected(invalid, { cursor: null }, 'malformed selectors ' + JSON.stringify(invalid), -32602);
  }
  for (const invalid of [{ ...scope, agentId: '*' }, { ...scope, workspaceId: '*' }]) {
    await rejected(invalid, { cursor: null }, 'wildcard selector', [-32602, -32023, -32024]);
  }
  await rejected({ ...scope, agentId: b.owner.agentId }, { cursor: null }, 'nonmember', -32024);
  await rejected({ ...scope, workspaceId: 'unknown-' + a.workspaceId },
    { cursor: null }, 'unknown workspace', [-32023, -32024]);
  // Both crossed scopes have pending work and are valid on their own. Changing
  // just one dimension must reject the cursor even with the same live client.
  await rejected(scopeOf(a, a.extraConsumer), { cursor }, 'cross-recipient cursor');
  await rejected(scopeOf(b, b.consumer), { cursor }, 'cross-workspace cursor');
  await rejected(scope, { name: 'unknown_event', cursor: null }, 'unknown event type', -32023);
  await rejected(scope, { name: 'unknown_event', cursor }, 'cross-event cursor');

  // A server may reject an extra input argument or ignore it. Accept both
  // behaviors; an embedded client-supplied occurrence cannot become a ping.
  const supplied = await client.pollRaw({ ...scope, event: fake }, { cursor: null });
  if (Object.hasOwn(supplied, 'error')) {
    assertErrorEnvelope(supplied, 'client-supplied event', [...protectedText, fake.eventId, fake.data.impactId]);
    assert.equal(supplied.error.code, -32602, 'expected invalid arguments');
  } else {
    assertRetainedPage(supplied.result);
    assertOccurrences(supplied.result.events, []);
  }
}

export async function assertReadOnly(scene, before, rows) {
  assert.deepEqual(await scene.snapshot(), before, 'I3: polling/fetch changed durable business state');
  assert.deepEqual(await scene.journal(), rows, 'I3: polling/fetch created a durable event');
}

export async function gradeProjection(ctx) {
  const a = await createScenario(ctx, 'A2-primary', { extraConsumer: true });
  let b;
  try {
    b = await createScenario(ctx, 'A2-secondary', { consumer: a.consumer, extraConsumer: false });
    await exerciseProjection(a, b);
  } finally {
    if (b) await b.close();
    await a.close();
  }
}

async function exerciseProjection(a, b) {
  assert.notEqual(a.workspaceId, b.workspaceId);
  assert.equal(a.consumer.agentId, b.consumer.agentId, 'cross-workspace test must keep recipient fixed');
  assert.equal(new Set([a.owner.agentId, a.consumer.agentId, a.extraConsumer.agentId, b.owner.agentId]).size, 4);

  // Put a matching, still-pending impact before bootstrap to distinguish
  // start-at-head from replay-all even when the client has never polled before.
  await a.change({ commandId: a.command('before-bootstrap').id });
  const initialA = await a.journal();
  const initialB = await b.journal();
  const stateA = await a.snapshot();
  const stateB = await b.snapshot();
  assert.ok(journalOccurrences(initialA, scopeOf(a, a.consumer)).length > 0, 'missing pre-bootstrap witness');
  const subscriptions = [];
  for (const [scene, actors, rows] of [[a, [a.consumer, a.extraConsumer, a.owner], initialA], [b, [b.consumer, b.owner], initialB]]) {
    for (const actor of actors) subscriptions.push(await subscribe(scene, actor, rows.at(-1).sequence));
  }
  await assertReadOnly(a, stateA, initialA);
  await assertReadOnly(b, stateB, initialB);

  await a.change({ commandId: a.command('first-consumer').id });
  await b.change({ commandId: b.command('same-agent-other-workspace').id });
  await a.change({ commandId: a.command('second-consumer').id, scope: a.extraConsumer.scope });

  // This ordinary channel record carries client-authored, occurrence-shaped
  // text. It is independently identifiable as a non-impact in the cell journal.
  const decoyCommand = a.command('channel-decoy');
  const fake = { name: NAME, eventId: 'uncommitted-client-id', data: { impactId: 'uncommitted-client-impact' } };
  await a.owner.client.hub('postMessage', { ...scopeOf(a, a.owner), problemId: a.owner.problemId,
    content: JSON.stringify(fake), command: decoyCommand });
  const noMatch = a.command('no-matching-intent');
  await a.change({ commandId: noMatch.id, scope: 'unrelated-documentation/faq', contractRefs: [],
    summary: 'Reference to ' + a.consumer.scope + ' in prose only' });
  await a.change({ commandId: a.command('first-consumer-again').id });

  // Change the recipient's intent after all commits, before any replay.
  // Re-matching old changes against its current scopes would lose two owed
  // impacts and fabricate one for the previously unrelated change.
  const originalIntent = Object.values(stateA.state.intents).find(intent => intent.problemId === a.consumer.problemId);
  const replacement = a.command('move-consumer-intent');
  await a.consumer.client.hub('declareWorkIntent', {
    ...scopeOf(a, a.consumer), problemId: a.consumer.problemId, leaseUntil: originalIntent.leaseUntil,
    readScopes: ['unrelated-documentation/faq'], writeScopes: [], contractRefs: [], command: replacement,
  });

  const rowsA = await a.journal();
  const rowsB = await b.journal();
  const beforeA = await a.snapshot();
  const beforeB = await b.snapshot();
  assert.ok(rowsA.some(row => row.commandId === replacement.id && row.type === 'work_intent_declared' &&
    row.data.intent.generation > originalIntent.generation &&
    row.data.intent.readScopes.includes('unrelated-documentation/faq')), 'missing post-commit intent change witness');
  assert.ok(rowsA.some(row => row.type === 'message_posted' && row.commandId === decoyCommand.id),
    'missing non-impact row witness');
  const noMatchRows = rowsA.filter(row => row.commandId === noMatch.id);
  assert.ok(noMatchRows.some(row => row.type === 'work_change_recorded'), 'no-match change was never committed');
  assert.ok(noMatchRows.every(row => row.type !== NAME), 'no-match fixture unexpectedly produced an impact');

  await checkInvalidScopes(a, b, subscriptions[0], fake, journalPrivateText([...rowsA, ...rowsB]));
  for (const sub of subscriptions) {
    const rows = sub.scene === a ? rowsA : rowsB;
    const state = sub.scene === a ? beforeA.state : beforeB.state;
    const expected = await checkSubscription(sub, rows);
    // Non-vacuity requirements for our controlled fixtures. Every field and
    // identity of every expected occurrence still comes from the journal.
    if (sub.actor === sub.scene.owner) assert.equal(expected.length, 0, 'owner scope must exercise empty routing');
    else assert.ok(expected.length >= (sub.actor === a.consumer ? 2 : 1), 'missing targeted impact witness');
    for (const event of expected) {
      const impact = state.impacts[event.data.impactId];
      assert.equal(impact.status, 'pending');
      assert.ok(['open', 'in-progress'].includes(state.problems[impact.targetProblemId].status),
        'I3 fixture starts with unfinished work');
    }
    await checkImpactReads(sub, rows, expected);
  }
  await assertReadOnly(a, beforeA, rowsA);
  await assertReadOnly(b, beforeB, rowsB);
}
