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

async function recorder(t) {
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
      res.end(JSON.stringify({id: rpc.id, jsonrpc: '2.0', result: {}}));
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
