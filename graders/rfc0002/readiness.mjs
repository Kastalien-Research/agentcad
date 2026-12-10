import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { once } from 'node:events';

// Invalidate one observed celld authority field. Code Mode can wrap the Hub
// result in a JSON text content block or return it as structuredContent.
export function corruptAuthority(value, field, hits) {
  if (!value || typeof value !== 'object') return;
  // Restrict the mutation to a genuine createWorkspace authority tuple. A
  // failure in an unrelated tool call cannot serve as the negative control.
  const authority = typeof value.workspaceId === 'string' && value.workspaceId.length > 0 &&
    value.mainSessionId === 'celld:' + value.workspaceId && value.coordination?.backend === 'celld';
  if (authority && field === 'backend') {
    value.coordination.backend = 'filesystem';
    hits.push(field);
  }
  if (authority && field === 'mainSessionId') {
    value.mainSessionId = 'filesystem-test-session';
    hits.push(field);
  }
  if (value.type === 'text' && typeof value.text === 'string') {
    let parsed;
    try { parsed = JSON.parse(value.text); } catch { return; }
    const before = hits.length;
    corruptAuthority(parsed, field, hits);
    if (hits.length !== before) value.text = JSON.stringify(parsed);
  } else {
    for (const child of Object.values(value)) corruptAuthority(child, field, hits);
  }
}

function alterReply(body, contentType, field, hits) {
  function alter(json) {
    const reply = JSON.parse(json);
    if (reply.result) corruptAuthority(reply.result, field, hits);
    return JSON.stringify(reply);
  }
  if (contentType.includes('application/json')) return alter(body);
  assert.ok(contentType.includes('text/event-stream'), 'setup MCP control returned an unexpected content type');
  return body.replace(/\r\n?/g, '\n').split('\n\n').map(frame => {
    const lines = frame.split('\n');
    const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
    if (!data) return frame;
    return [...lines.filter(line => !line.startsWith('data:')), 'data: ' + alter(data)].join('\n');
  }).join('\n\n');
}

// The same local relay serves the valid control and both faults. It forwards
// real requests unchanged and records whether the setup actually observed a
// modified MCP reply. Non-tool responses (including dashboard SSE) are streamed.
async function withRelay(ctx, work) {
  let field;
  let relayFailure;
  const hits = [];
  const upstream = new URL(ctx.hubUrl);
  assert.equal(upstream.protocol, 'http:', 'readiness controls require the disposable local Hub');
  const server = createServer(async (incoming, clientResponse) => {
    try {
      assert.ok(incoming.url.startsWith('/') && !incoming.url.startsWith('//') && !incoming.url.includes('\\'),
        'setup relay requires a path on the assigned Hub');
      const chunks = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const headers = {...incoming.headers, host: upstream.host, 'accept-encoding': 'identity'};
      const proxy = request({hostname: upstream.hostname, port: upstream.port, method: incoming.method,
        path: incoming.url, headers}, async response => {
        try {
          if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
            response.destroy();
            throw new Error('setup relay received a redirect from the assigned Hub');
          }
          const isRpc = incoming.url.split('?')[0] === new URL(ctx.mcpUrl).pathname && incoming.method === 'POST';
          const isToolReply = isRpc && field && JSON.parse(body).method === 'tools/call';
          if (!isToolReply) {
            clientResponse.writeHead(response.statusCode, response.headers);
            response.pipe(clientResponse);
            clientResponse.on('close', () => response.destroy());
            return;
          }
          const chunks = [];
          for await (const chunk of response) chunks.push(chunk);
          const altered = alterReply(Buffer.concat(chunks).toString('utf8'), response.headers['content-type'] ?? '', field, hits);
          const headers = {...response.headers};
          delete headers['content-length'];
          delete headers['transfer-encoding'];
          clientResponse.writeHead(response.statusCode, headers);
          clientResponse.end(altered);
        } catch (err) { fail(err, clientResponse); }
      });
      proxy.on('error', err => fail(err, clientResponse));
      proxy.end(body);
    } catch (err) { fail(err, clientResponse); }
  });
  function fail(err, response) {
    relayFailure = err;
    response.destroy();
  }
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = 'http://127.0.0.1:' + server.address().port;
    await work(url, value => { hits.length = 0; field = value; }, hits);
    if (relayFailure) throw relayFailure;
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

function expectDenied(outcome, cause) {
  assert.equal(outcome.signal, null, 'candidate setup crashed or timed out on ' + cause);
  assert.ok(Number.isInteger(outcome.exitCode) && outcome.exitCode !== 0, 'setup reported ready on ' + cause);
  const diagnostic = [outcome.stderr, outcome.stdout].join('\n').trim();
  assert.ok(diagnostic.length, 'setup failed with no diagnostic on ' + cause);
  assert.match(diagnostic, /celld|filesystem|mainSessionId|coordination\.backend|authority|server\/discover|protocol version|events.*(?:missing|unsupported|unavailable)/i,
    'setup did not identify the rejected capability or authority on ' + cause);
}

export async function gradeReadiness(ctx) {
  assert.equal(typeof ctx.runSetupProbe, 'function', 'the release setup probe was not supplied');
  const endpoint = hub => new URL(new URL(ctx.mcpUrl).pathname + new URL(ctx.mcpUrl).search, hub).href;
  await withRelay(ctx, async (url, setFault, hits) => {
    const call = async label => ctx.runSetupProbe({hubUrl: url, mcpUrl: endpoint(url), runId: ctx.runId + '-' + label});
    const good = await call('ready');
    assert.equal(good.signal, null);
    assert.equal(good.exitCode, 0, 'setup did not report readiness on the healthy celld-backed control');
    for (const field of ['backend', 'mainSessionId']) {
      setFault(field);
      const result = await call(field);
      ctx.record('setup-authority-fault', {field, modifiedFields: hits.length, ...result});
      if (!hits.length) throw Object.assign(new Error('setup never observed the injected ' + field + ' fault'), {unverified: true});
      expectDenied(result, 'incorrect ' + field);
    }
  });
  const rejected = await ctx.runSetupProbe({hubUrl: ctx.filesystemHubUrl, mcpUrl: endpoint(ctx.filesystemHubUrl),
    runId: ctx.runId + '-denied'});
  expectDenied(rejected, 'filesystem-only Hub');
}
