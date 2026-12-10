import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { capturedJournal } from '../cell-evidence.mjs';

const sources = {
  gap: ['writer', 'recipient'],
  post: ['writer', 'recipient', 'verifier'],
  acknowledgement: ['writer', 'recipient', 'verifier'],
  live: ['fast-agent', 'mcpjam', 'verifier'],
};
const nativeKinds = {
  gap: {recipient: ['caught-up']},
  partial: {recipient: ['delivery-suppressed'], verifier: ['interruption']},
  live: {mcpjam: ['playground', 'occurrence', 'turn', 'conversation', 'operator'], dashboard: ['channel']},
};

function present(value, label) {
  assert.ok(typeof value === 'string' && value.trim(), 'missing ' + label);
  return value;
}

function rpcResponse(contentType, body, id) {
  if (contentType?.startsWith('application/json')) return JSON.parse(body);
  assert.ok(contentType?.startsWith('text/event-stream'), 'unexpected MCP response content type');
  const replies = body.split(/\r?\n\r?\n/).map(frame => frame.split(/\r?\n/)
    .filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n'))
    .filter(Boolean).map(data => JSON.parse(data)).filter(reply => reply.id === id);
  assert.equal(replies.length, 1, 'expected one correlated MCP response');
  return replies[0];
}

async function readBody(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > 16 * 1024 * 1024) throw new Error('capture exceeds the 16 MiB per-message limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function protocolHeaders(headers) {
  return Object.fromEntries(Object.entries(headers).filter(([key]) =>
    key.startsWith('mcp-') || ['content-type', 'accept', 'last-event-id'].includes(key)));
}

async function openEpisode(ctx, scenario, emit) {
  assert.ok(Object.hasOwn(sources, scenario), 'unknown scenario');
  const runId = randomUUID();
  const kind = ['post', 'acknowledgement'].includes(scenario) ? 'partial' : scenario;
  const rawDir = join(ctx.evidenceDir, 'observations', runId);
  mkdirSync(rawDir, {mode: 0o700});
  const rawPath = join(rawDir, 'originals.ndjson');
  let retainedBytes = 0;
  const raw = record => {
    const line = JSON.stringify({at: new Date().toISOString(), ...record}) + '\n';
    retainedBytes += Buffer.byteLength(line);
    if (retainedBytes > 256 * 1024 * 1024) throw new Error('episode exceeds 256 MiB capture limit');
    appendFileSync(rawPath, line, {mode: 0o600});
  };
  raw({kind: 'start', scenario, runId, releaseRunId: ctx.runId, revision: ctx.revision, verifierRevision: ctx.verifierRevision});
  const observations = [];
  const observe = entry => observations.push({...entry, seq: observations.length + 1});
  const clients = {};
  const lanes = new Map();
  let fault, inflight = 0, journal, workspaceId, recipientId;
  const upstream = new URL(ctx.mcpUrl);
  assert.equal(upstream.protocol, 'http:', 'expected a verifier-created HTTP endpoint');
  const sockets = new Set();
  const server = createServer(async (req, res) => {
    const lane = lanes.get(req.url);
    if (!lane) { res.writeHead(404).end(); return; }
    let counted = false;
    try {
      assert.ok(['POST', 'GET', 'DELETE'].includes(req.method), 'unexpected MCP transport method');
      const requestBody = await readBody(req);
      const requestHeaders = protocolHeaders(req.headers);
      const rpc = req.method === 'POST' ? JSON.parse(requestBody.toString('utf8')) : null;
      if (rpc) assert.equal(rpc.jsonrpc, '2.0', 'expected a single MCP envelope');
      if (rpc?.id !== undefined) {
        counted = true;
        inflight++;
        if (lane.hold) {
          assert.ok(!lane.waiting, 'two concurrent held requests on one lane');
          emit({held: lane.source, id: rpc.id, method: rpc.method});
          let closed;
          try {
            await new Promise((resolve, reject) => {
              lane.waiting = {resolve, reject};
              closed = () => reject(new Error('client disconnected before forwarding'));
              res.once('close', closed);
            });
          } catch (error) {
            if (!res.destroyed) throw error;
            raw({kind: 'cancelled-before-forwarding', source: lane.source, request: rpc});
            return;
          } finally {
            res.off('close', closed);
            lane.waiting = undefined;
          }
        }
      }
      const turnId = lane.turnId;
      const incoming = await new Promise((resolve, reject) => {
        const forward = httpRequest(upstream, {method: req.method, headers: requestHeaders}, resolve);
        forward.on('error', reject);
        res.on('close', () => forward.destroy());
        forward.setTimeout(90000, () => forward.destroy(new Error('MCP upstream timed out')));
        forward.end(requestBody);
      });
      const responseHeaders = protocolHeaders(incoming.headers);
      if (incoming.statusCode >= 300 && incoming.statusCode < 400) {
        incoming.destroy();
        throw new Error('unexpected redirect from the observed Hub');
      }
      // A long-lived GET is ancillary to the prescribed poll scenario. Only
      // completed, correlated RPC replies count as observed client behavior.
      if (req.method === 'GET') {
        raw({kind: 'transport', source: lane.source, method: 'GET', status: incoming.statusCode});
        res.writeHead(incoming.statusCode, responseHeaders);
        incoming.on('error', error => res.destroy(error));
        incoming.pipe(res);
        return;
      }
      const responseBody = await readBody(incoming);
      raw({kind: 'wire', source: lane.source, instanceId: lane.instanceId, method: req.method,
        requestHeaders, requestBody: requestBody.toString('utf8'), status: incoming.statusCode,
        responseHeaders, responseBody: responseBody.toString('utf8')});
      if (rpc?.id !== undefined) {
        const response = rpcResponse(responseHeaders['content-type'], responseBody.toString('utf8'), rpc.id);
        assert.equal(response?.id, rpc.id, 'mismatched MCP response');
        observe({kind: 'mcp', source: lane.source, instanceId: lane.instanceId, request: rpc, response,
          ...(turnId ? {turnId} : {})});
        if (rpc.method === 'server/discover' && lane.source === 'mcpjam' &&
          !Object.hasOwn(clients.mcpjam, 'protocolVersion') &&
          Object.hasOwn(response.result?.capabilities?.extensions ?? {}, 'io.modelcontextprotocol/events')) {
          clients.mcpjam.protocolVersion = rpc.params?._meta?.['io.modelcontextprotocol/protocolVersion'];
        }
      }
      res.writeHead(incoming.statusCode, responseHeaders).end(responseBody);
    } catch (error) {
      fault ??= error;
      try { raw({kind: 'recorder-error', source: lane.source, error: error.message}); }
      catch { /* The primary failure is raised when closing this episode. */ }
      res.writeHead(502).end();
    } finally {
      if (counted) inflight--;
    }
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  for (const source of sources[scenario]) {
    const path = '/' + randomUUID();
    const instanceId = randomUUID();
    clients[source] = {instanceId, endpoint: 'http://127.0.0.1:' + server.address().port + path};
    lanes.set(path, {source, instanceId});
  }
  emit({scenario, runId, endpoints: Object.fromEntries(Object.entries(clients).map(([name, c]) => [name, c.endpoint]))});

  async function cell(stage) {
    present(workspaceId, 'workspace');
    assert.ok(!['.', '..'].includes(workspaceId) && !workspaceId.includes('/'), 'invalid workspace ID');
    assert.ok(kind === 'partial' ? ['before', 'interrupted', 'final'].includes(stage) : stage === 'final', 'unexpected cell stage');
    const base = new URL('/v1/workspaces/' + encodeURIComponent(workspaceId) + '/', ctx.cellUrls[0]);
    async function read(resource, suffix = '') {
      const url = new URL(resource + suffix, base).href;
      const response = await fetch(url, {redirect: 'error', signal: AbortSignal.timeout(10000)});
      const bytes = await readBody(response.body);
      raw({kind: 'cell-read', url, stage, status: response.status, body: bytes.toString('utf8')});
      assert.equal(response.status, 200, 'verifier cell HTTP read failed');
      const entry = {kind: 'cell-' + resource, source: 'verifier', stage, request: {method: 'GET', url},
        response: {status: response.status, body: JSON.parse(bytes.toString('utf8'))}};
      if (kind !== 'live') observe(entry);
      return entry;
    }
    const snapshot = (await read('snapshot')).response.body;
    assert.equal(snapshot.workspaceId, workspaceId, 'cell returned another workspace');
    if (stage !== 'final') return;
    assert.ok(!journal, 'final snapshot already collected');
    const pages = [];
    let after = 0;
    assert.ok(Number.isSafeInteger(snapshot.maxSequence) && snapshot.maxSequence > 0, 'missing committed head');
    while (after < snapshot.maxSequence) {
      const limit = Math.min(snapshot.maxSequence - after, 32);
      const entry = await read('events', '?after=' + after + '&limit=' + limit);
      const count = entry.response.body.count;
      assert.ok(Number.isSafeInteger(count) && count > 0 && count <= limit, 'bad journal page size');
      pages.push({...entry, seq: pages.length + 1});
      after += count;
    }
    journal = {source: 'celld', workspaceId, snapshot,
      rows: capturedJournal(pages, workspaceId, {seq: 0, body: snapshot, origin: base.origin})};
  }

  return {
    scenario,
    async control(command) {
      raw({kind: 'reviewer-control', command});
      const {op, source} = command;
      const lane = [...lanes.values()].find(l => l.source === source);
      if (op === 'bind') {
        assert.ok(!workspaceId, 'workspace already bound');
        workspaceId = present(command.workspaceId, 'workspace ID');
        if (kind === 'gap') recipientId = present(command.recipientId, 'recipient ID');
      } else if (op === 'cell') {
        await cell(command.stage);
      } else if (op === 'client') {
        assert.ok(kind === 'live' && ['fast-agent','mcpjam'].includes(source), 'unexpected client metadata');
        assert.ok(!clients[source].version && command.original, 'supply the original startup record exactly once');
        clients[source].version = present(command.version, 'client version');
        if (source === 'mcpjam') clients.mcpjam.locality = present(command.locality, 'client locality');
      } else if (op === 'turn') {
        assert.ok(lane && ['mcpjam', 'recipient'].includes(source), 'unexpected turn source');
        lane.turnId = command.turnId === null ? undefined : present(command.turnId, 'turn ID');
        // The resumed turn ID may only exist once the real client starts it.
        if (kind === 'partial' && lane.turnId) {
          const cut = observations.find(entry => entry.kind === 'interruption' && !entry.resumedTurnId);
          if (cut && cut.interruptedTurnId !== lane.turnId) cut.resumedTurnId = lane.turnId;
        }
      } else if (op === 'dispatch') {
        assert.ok(lane && command.original && command.span, 'missing dispatch observation');
        const matches = observations.filter(entry => entry.source === source && entry.kind === 'mcp' &&
          entry.request.id === command.span.requestId && entry.request.params?.name === 'thoughtbox_execute');
        assert.equal(matches.length, 1, 'dispatch must identify one observed code-mode invocation');
        const [entry] = matches;
        assert.ok(!entry.dispatch, 'dispatch already recorded');
        const text = entry.response.result?.content;
        assert.ok(text?.length === 1 && text[0].type === 'text', 'expected one observed tool result');
        assert.deepEqual(command.span.result, JSON.parse(text[0].text).result, 'dispatch result differs from wire');
        entry.dispatch = command.span;
      } else if (['hold','step','resume'].includes(op)) {
        assert.ok(lane, 'unknown lane');
        lane.hold = op !== 'resume';
        if (op === 'step') assert.ok(lane.waiting, 'step needs a held request');
        if (op !== 'hold') lane.waiting?.resolve();
      } else if (op === 'native') {
        assert.ok(nativeKinds[kind][source]?.includes(command.kind), 'unexpected native record source or kind');
        assert.ok(command.original && command.fields && typeof command.fields === 'object' && !Array.isArray(command.fields),
          'supply the original native record and its normalized fields');
        observe({...command.fields, ...(lane ? {instanceId: lane.instanceId} : {}),
          kind: command.kind, source});
        if (kind === 'live' && command.kind === 'turn') lane.turnId = present(command.fields.turnId, 'turn ID');
      } else if (op === 'finish') {
        assert.ok(!inflight, 'stop client polling and wait for in-flight calls before finishing');
        if (fault) throw fault;
        assert.ok(journal, 'missing final verifier cell read');
        const bundle = {runId, revision: ctx.revision, workspaceId, observations};
        if (kind === 'gap') return {...bundle, writer: clients.writer, recipient: {...clients.recipient, agentId: recipientId}};
        if (kind === 'partial') return {...bundle, boundary: scenario};
        return {...bundle, clients: {'fast-agent': clients['fast-agent'], mcpjam: clients.mcpjam}, journal};
      } else {
        throw new Error('Unknown observation control: ' + op);
      }
    },
    async close() {
      for (const lane of lanes.values()) lane.waiting?.reject(new Error('capture closed'));
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

async function collect(ctx, input, output) {
  const episodes = new Map();
  const emit = value => output.write(JSON.stringify(value) + '\n');
  mkdirSync(join(ctx.evidenceDir, 'observations'), {mode: 0o700});
  const controls = createInterface({input, terminal: false});
  let episode;
  emit({recorder: 'ready', runId: ctx.runId, revision: ctx.revision});
  try {
    for await (const line of controls) {
      if (!line.trim()) continue;
      const command = JSON.parse(line);
      if (command.op === 'done') { assert.ok(!episode, 'unfinished episode'); break; }
      if (command.op === 'begin') {
        assert.ok(!episode && !episodes.has(command.scenario), 'episode already active or completed');
        episode = await openEpisode(ctx, command.scenario, emit);
        continue;
      }
      assert.ok(episode, 'begin an episode first');
      const bundle = await episode.control(command);
      if (bundle) {
        episodes.set(episode.scenario, bundle);
        await episode.close();
        emit({finished: episode.scenario});
        episode = undefined;
      }
    }
    assert.ok(!episode, 'capture ended during an episode');
  } finally {
    controls.close();
    if (episode) await episode.close();
  }
  return {gap: episodes.get('gap'), live: episodes.get('live'),
    partial: episodes.has('post') && episodes.has('acknowledgement') ?
      {revision: ctx.revision, runs: [episodes.get('post'), episodes.get('acknowledgement')]} : undefined};
}

export function createCapture({observe = false, input = process.stdin, output = process.stderr} = {}) {
  let collection;
  return async (kind, ctx) => {
    if (!observe) return undefined;
    collection ??= collect(ctx, input, output);
    const bundle = (await collection)[kind];
    return bundle && Buffer.from(JSON.stringify(bundle));
  };
}
