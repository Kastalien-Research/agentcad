import assert from 'node:assert/strict';
import { connect } from './transport.mjs';

function stringId(value, label) {
  assert.ok(typeof value === 'string' && value.length > 0, label + ' must be a nonempty string');
  return value;
}

// Bypass the Hub and its Events implementation. Read the worker's persisted
// data through a host port of the isolated Compose project.
async function cellRead(ctx, workspaceId, resource) {
  const path = '/v1/workspaces/' + encodeURIComponent(workspaceId) + '/' + resource;
  const errors = [];
  for (const base of ctx.cellUrls) {
    const url = new URL(path, base).href;
    let response;
    let body;
    try {
      response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10000) });
      body = await response.text();
    } catch (error) {
      errors.push(error);
      continue;
    }
    assert.equal(response.status, 200, 'celld oracle HTTP ' + response.status + ' at ' + url);
    const parsed = JSON.parse(body);
    ctx.record('celld-read', { url, result: parsed });
    return parsed;
  }
  throw new AggregateError(errors, 'Cannot read the authoritative cell at ' + path);
}

export async function readCellSnapshot(ctx, workspaceId) {
  const snap = await cellRead(ctx, workspaceId, 'snapshot');
  assert.equal(snap.workspaceId, workspaceId, 'snapshot workspace mismatch');
  assert.equal(snap.state?.workspace?.id, workspaceId, 'missing initialized workspace in cell');
  assert.ok(Number.isSafeInteger(snap.maxSequence) && snap.maxSequence > 0, 'missing committed journal head');
  return snap;
}

export async function readCellJournal(ctx, workspaceId) {
  // Read a fixed prefix at a separately observed committed head. A short or
  // empty response before that watermark cannot silently shorten expectations.
  const { maxSequence } = await readCellSnapshot(ctx, workspaceId);
  const rows = [];
  const ids = new Set();
  const pageSize = 32;
  let after = 0;
  while (after < maxSequence) {
    const limit = Math.min(pageSize, maxSequence - after);
    const page = await cellRead(ctx, workspaceId, 'events?after=' + after + '&limit=' + limit);
    assert.ok(Array.isArray(page.events), 'cell journal page must contain an events array');
    assert.equal(page.count, page.events.length, 'cell journal page count mismatch');
    assert.ok(page.count > 0 && page.count <= limit, 'cell journal returned an incomplete or oversized page');
    for (const row of page.events) {
      assert.equal(row.workspaceId, workspaceId, 'cell journal returned a row from another workspace');
      assert.equal(row.sequence, after + 1, 'non-contiguous journal in fresh celld canary workspace');
      stringId(row.eventId, 'journal eventId');
      assert.ok(!ids.has(row.eventId), 'duplicate eventId in journal');
      ids.add(row.eventId);
      rows.push(row);
      after = row.sequence;
    }
  }
  return rows;
}

function refFor(scope) {
  return 'contract:' + scope;
}

export async function createScenario(ctx, label, options = {}) {
  const prefix = ctx.runId + '-' + label;
  const command = action => ({ id: prefix + '-' + action, teamRunId: ctx.runId });
  const clients = [];
  async function close() {
    const results = await Promise.allSettled(clients.map(client => client.close()));
    for (const outcome of results) {
      if (outcome.status === 'rejected') ctx.record('fixture-session-close', { error: String(outcome.reason) });
    }
  }
  async function register(role) {
    const client = await connect(ctx, { label: prefix + '-' + role });
    clients.push(client);
    const result = await client.hub('register', { name: prefix + '-' + role });
    return { client, agentId: stringId(result.agentId, 'register agentId') };
  }

  // The primary consumer can share an identity with another isolated
  // workspace. Copy the participant so its problem and intent stay distinct.
  try {
    const owner = await register('owner');
    const consumer = options.consumer ? { ...options.consumer } : await register('consumer');
    const extraConsumer = options.extraConsumer ? await register('extra-consumer') : undefined;
    const participants = extraConsumer ? [owner, consumer, extraConsumer] : [owner, consumer];
    assert.equal(new Set(participants.map(actor => actor.agentId)).size, participants.length, 'agent IDs must differ');

    const created = await owner.client.hub('createWorkspace', {
      agentId: owner.agentId, backend: 'celld', name: prefix,
      description: 'RFC 0002 invariant grader ' + label, command: command('workspace'),
    });
    const workspaceId = stringId(created.workspaceId, 'created workspaceId');
    assert.equal(created.coordination?.backend, 'celld', 'Hub did not verify celld authority');
    assert.equal(created.mainSessionId, 'celld:' + workspaceId, 'Hub returned a different main session');
    const snapshot = () => readCellSnapshot(ctx, workspaceId);
    const journal = () => readCellJournal(ctx, workspaceId);
    await snapshot();

    async function join(actor, action = 'join-' + actor.agentId) {
      return actor.client.hub('joinWorkspace', { workspaceId, agentId: actor.agentId, command: command(action) });
    }
    await join(consumer, 'join-consumer');
    if (extraConsumer) await join(extraConsumer, 'join-extra-consumer');

    const leaseUntil = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    async function seedIntent(actor, role, scope, description) {
      const args = { workspaceId, agentId: actor.agentId };
      const problem = await actor.client.hub('createProblem', {
        ...args, title: role, description, command: command('problem-' + role),
      });
      actor.problemId = stringId(problem.problem?.id, 'created problemId');
      const claim = await actor.client.hub('claimProblem', {
        ...args, problemId: actor.problemId, command: command('claim-' + role),
      });
      assert.equal(claim.problem?.assignedTo, actor.agentId, 'wrong claimed problem owner');
      actor.scope = scope;
      actor.contractRef = refFor(scope);
      const declared = await actor.client.hub('declareWorkIntent', {
        ...args, problemId: actor.problemId, leaseUntil, contractRefs: [actor.contractRef],
        readScopes: actor === owner ? [] : [scope], writeScopes: actor === owner ? [scope] : [],
        command: command('intent-' + role),
      });
      actor.generation = declared.intent?.generation;
      assert.ok(Number.isSafeInteger(actor.generation) && actor.generation > 0, 'invalid intent generation');
      assert.equal(declared.intent?.teamRunId, ctx.runId, 'intent run ID mismatch');
    }
    const scope = 'contracts/payments';
    await seedIntent(owner, 'schema-owner', scope, 'Own the shared payment contract.');
    await seedIntent(consumer, 'api-consumer', scope, 'Initial design uses integer paymentMethodId.');
    if (extraConsumer) {
      await seedIntent(extraConsumer, 'shipping-consumer', 'contracts/shipping', 'Consume the shipping contract.');
    }
    const seeded = await snapshot();
    for (const actor of participants) {
      const { agentId, problemId, generation } = actor;
      assert.ok(Object.hasOwn(seeded.state.members, agentId), 'missing durable workspace membership');
      assert.equal(seeded.state.problems[problemId]?.assignedTo, agentId, 'missing durable problem claim');
      const intents = Object.values(seeded.state.intents)
        .filter(intent => intent.problemId === problemId && intent.agentId === agentId);
      assert.equal(intents.length, 1, 'missing or ambiguous work intent');
      assert.equal(intents[0].generation, generation);
      assert.equal(intents[0].teamRunId, ctx.runId);
      assert.equal(intents[0].leaseUntil, leaseUntil);
      assert.ok(Date.parse(leaseUntil) > Date.parse(intents[0].declaredAt), 'intent expired when declared');
      assert.ok(intents[0].contractRefs.includes(actor.contractRef), 'missing declared contract');
      assert.ok((actor === owner ? intents[0].writeScopes : intents[0].readScopes).includes(actor.scope),
        'missing declared scope');
    }
    ctx.record('fixture', {
      label, runId: ctx.runId, workspaceId, created, revision: seeded.revision,
      participants: participants.map(({ client, ...actor }) => actor),
    });

    let nextChange = 1;
    async function change({
      actor = owner, summary = 'paymentMethodId changes from integer to UUIDv7 string',
      scope = consumer.scope, scopes = [scope], contractRefs = [refFor(scope)],
      commandId = command('change-' + nextChange++).id,
    } = {}) {
      return actor.client.hub('recordWorkChange', {
        workspaceId, agentId: actor.agentId, kind: 'contract_changed', severity: 'blocking',
        summary, scopes, contractRefs, command: { id: commandId, teamRunId: ctx.runId },
      });
    }
    return { workspaceId, created, owner, consumer, extraConsumer, change, command, join, journal, snapshot, close };
  } catch (error) {
    await close();
    throw error;
  }
}
