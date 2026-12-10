import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createCapture } from './capture.mjs';
import { readEpisode } from './soft.mjs';
import { gradeLiveSetup } from '../live.mjs';

async function recorder(t, rpcResult = () => ({})) {
  const evidenceDir = await mkdtemp(join(tmpdir(), 'rfc0002-recorder-'));
  t.after(() => rm(evidenceDir, {recursive: true, force: true}));
  const seen = [];
  const hub = createServer(async (req, res) => {
    seen.push({path: req.url, headers: req.headers});
    res.setHeader('content-type', 'application/json');
    if (req.url === '/mcp') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rpc = JSON.parse(Buffer.concat(chunks));
      res.end(JSON.stringify({id: rpc.id, jsonrpc: '2.0', result: rpcResult(rpc)}));
    } else if (req.url.endsWith('/snapshot')) {
      res.end(JSON.stringify({workspaceId: 'ws', maxSequence: 1}));
    } else if (req.url.endsWith('/events?after=0&limit=1')) {
      res.end(JSON.stringify({count: 1, events: [
        {workspaceId: 'ws', sequence: 1, commandId: 'c1', eventId: 'e1', actor: {agentId: 'a1'}},
      ]}));
    } else res.writeHead(400).end();
  });
  await new Promise((resolve, reject) => { hub.once('error', reject); hub.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => hub.close(resolve)));
  const output = new PassThrough(), input = new PassThrough();
  const lines = createInterface({input: output})[Symbol.asyncIterator]();
  const next = async () => JSON.parse((await lines.next()).value);
  const send = command => input.write(JSON.stringify(command) + '\n');
  const origin = 'http://127.0.0.1:' + hub.address().port;
  const ctx = {evidenceDir, runId: 'release-run', revision: 'a'.repeat(40), verifierRevision: 'b'.repeat(40),
    mcpUrl: origin + '/mcp', cellUrls: [origin]};
  const capture = createCapture({observe: true, input, output});
  return {capture, ctx, send, next, seen, input};
}

test('unattended official capture reads no evidence', async () => {
  assert.equal(await createCapture()('live', {}), undefined);
});

test('collector binds actual wire traffic and direct cell reads to reviewer-issued identities', async t => {
  const {capture, ctx, send, next, seen} = await recorder(t);
  const pending = capture('gap', ctx);
  await next();
  send({op: 'begin', scenario: 'gap', runId: 'candidate-value'});
  const {endpoints, runId} = await next();
  assert.notEqual(runId, 'candidate-value');
  const request = {jsonrpc: '2.0', id: 1, method: 'tools/list'};
  const response = await fetch(endpoints.writer, {method: 'POST', body: JSON.stringify(request),
    headers: {'content-type': 'application/json', 'authorization': 'Bearer private', 'mcp-method': 'tools/list'}});
  assert.equal(response.status, 200);
  assert.equal(seen[0].headers.authorization, undefined);
  assert.equal(seen[0].headers['mcp-method'], 'tools/list');
  send({op: 'bind', workspaceId: 'ws', recipientId: 'recipient-a'});
  send({op: 'cell', stage: 'final'});
  send({op: 'finish'});
  await next();
  send({op: 'done'});
  const bundle = JSON.parse(await pending);
  assert.equal(bundle.runId, runId);
  assert.equal(bundle.revision, ctx.revision);
  assert.deepEqual(bundle.observations.map(o => o.kind), ['mcp', 'cell-snapshot', 'cell-events']);
  assert.equal(bundle.observations[0].instanceId, bundle.writer.instanceId);
  assert.deepEqual(bundle.observations[0].request, request);
  assert.equal(await capture('partial', ctx), undefined);
  const originals = (await readFile(join(ctx.evidenceDir, 'observations', runId, 'originals.ndjson'), 'utf8')).trim()
    .split('\n').map(JSON.parse);
  assert.equal(originals[0].verifierRevision, ctx.verifierRevision);
  assert.equal(originals.find(row => row.kind === 'wire').requestBody, JSON.stringify(request));
  assert.equal(originals.filter(row => row.kind === 'cell-read').length, 2);
});

test('reviewer controls cannot insert purported wire observations', async t => {
  const {capture, ctx, send, next} = await recorder(t);
  const verdict = capture('live', ctx);
  await next();
  send({op: 'begin', scenario: 'live'});
  await next();
  send({op: 'native', source: 'mcpjam', kind: 'mcp', fields: {response: {}}, original: {}});
  await assert.rejects(verdict, /unexpected native record/);
  assert.equal((await readdir(join(ctx.evidenceDir, 'observations'))).length, 1);
});

test('live setup reader accepts the captured negotiation and role-specific endpoints', async t => {
  const replies = new Map();
  const {capture, ctx, send, next} = await recorder(t, rpc => replies.get(rpc.id));
  const pending = capture('live', ctx);
  await next();
  send({op: 'begin', scenario: 'live'});
  const {endpoints, runId} = await next();
  send({op: 'client', source: 'fast-agent', version: '0.10.80', original: 'unit-test startup'});
  send({op: 'client', source: 'mcpjam', version: '3.28.0', locality: 'local', original: 'unit-test startup'});
  async function rpc(source, method, params, result) {
    const id = replies.size + 1;
    replies.set(id, result);
    const response = await fetch(endpoints[source], {method: 'POST', headers: {'content-type': 'application/json'},
      body: JSON.stringify({jsonrpc: '2.0', id, method, params})});
    assert.equal(response.status, 200);
  }
  function hub(source, method, args, result) {
    return rpc(source, 'tools/call', {name: 'thoughtbox_execute', arguments: {
      code: 'async () => tb.hub.' + method + '(' + JSON.stringify(args) + ')'}},
    {content: [{type: 'text', text: JSON.stringify({result})}]});
  }
  const scope = {workspaceId: 'ws', agentId: 'consumer'};
  for (const [source, id] of [['fast-agent', 'owner'], ['mcpjam', 'consumer']]) {
    await rpc(source, 'tools/list', {}, {tools: [{name: 'thoughtbox_search'}, {name: 'thoughtbox_execute'}]});
    await hub(source, 'register', {name: source}, {agentId: id});
  }
  await hub('fast-agent', 'createWorkspace', {agentId: 'owner', backend: 'celld'},
    {workspaceId: 'ws', mainSessionId: 'celld:ws', coordination: {backend: 'celld'}});
  await hub('mcpjam', 'joinWorkspace', scope, scope);
  await rpc('mcpjam', 'server/discover', {_meta: {'io.modelcontextprotocol/protocolVersion': '2026-07-28'}},
    {resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: {extensions: {'io.modelcontextprotocol/events': {}}}});
  await rpc('mcpjam', 'events/list', {}, {events: [{name: 'impact_detected', delivery: ['poll']}]});
  await rpc('mcpjam', 'events/poll', {arguments: scope, name: 'impact_detected', cursor: null},
    {resultType: 'complete', events: [], hasMore: false, truncated: false, cursor: 'start'});
  await rpc('mcpjam', 'server/discover', {}, {capabilities: {}});
  send({op: 'native', source: 'mcpjam', kind: 'playground', original: 'unit-test binding', fields: {
    conversationId: 'chat', serverName: 'Hub', subscription: {logicalId: 'sub', arguments: scope,
      profile: 'beta@c77b843', mode: 'poll', eventName: 'impact_detected', desiredState: 'active'}}});
  send({op: 'bind', workspaceId: 'ws'});
  send({op: 'cell', stage: 'final'});
  send({op: 'finish'});
  await next();
  send({op: 'done'});
  const bundle = JSON.parse(await pending);
  assert.deepEqual(gradeLiveSetup(bundle, ctx.revision), {workspaceId: 'ws', runId});
});

test('partial captures preserve the actual cut while binding the later resumed turn ID', async t => {
  const {capture, ctx, send, next} = await recorder(t);
  const pending = capture('partial', ctx);
  await next();
  for (const scenario of ['post', 'acknowledgement']) {
    send({op: 'begin', scenario});
    await next();
    send({op: 'bind', workspaceId: 'ws'});
    send({op: 'cell', stage: 'before'});
    send({op: 'native', source: 'verifier', kind: 'interruption', original: 'unit-test cancellation',
      fields: {interruptedTurnId: 'initial', triggerCommandId: 'effect', stop: {turnId: 'initial', status: 'cancelled'}}});
    send({op: 'cell', stage: 'interrupted'});
    send({op: 'turn', source: 'recipient', turnId: 'resumed'});
    send({op: 'cell', stage: 'final'});
    send({op: 'finish'});
    await next();
  }
  send({op: 'done'});
  const {runs} = JSON.parse(await pending);
  assert.deepEqual(runs.map(r => r.boundary), ['post', 'acknowledgement']);
  for (const run of runs) {
    const cut = run.observations.find(o => o.kind === 'interruption');
    const checkpoint = run.observations.find(o => o.stage === 'interrupted');
    assert.ok(cut.seq < checkpoint.seq);
    assert.equal(cut.resumedTurnId, 'resumed');
  }
});

test('official advisory packet includes every episode file and refuses links', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rfc0002-packet-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const folder = join(dir, 'episodes', 'quality');
  await mkdir(folder, {recursive: true});
  await writeFile(join(folder, 'brief.md'), 'Goal');
  await writeFile(join(folder, 'design.txt'), 'Design');
  assert.deepEqual(await readEpisode(dir, 'quality'), [{id: 'brief', content: 'Goal'}, {id: 'design', content: 'Design'}]);
  await symlink(join(folder, 'brief.md'), join(folder, 'extra.md'));
  await assert.rejects(readEpisode(dir, 'quality'), /regular UTF-8/);
  await assert.rejects(readEpisode(dir, '..'), /invalid episode/);
});
