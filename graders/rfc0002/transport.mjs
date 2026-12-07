import assert from 'node:assert/strict';

export const VERSION = '2026-07-28';
export const EXTENSION = 'io.modelcontextprotocol/events';
const legacyVersion = '2025-06-18';

function encodedHeader(value) {
  const raw = String(value);
  if (raw.trim() !== raw || /[^\x20-\x7e\t]/.test(raw) || /^=\?base64\?.*\?=$/.test(raw)) {
    return '=?base64?' + Buffer.from(raw, 'utf8').toString('base64') + '?=';
  }
  return raw;
}

function resultOf(reply, method) {
  if (reply.error) throw Object.assign(new Error(`${method}: ${reply.error.message}`), {code: reply.error.code});
  return reply.result;
}

async function readReply(response, request) {
  const body = await response.text();
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  let messages;
  if (type === 'text/event-stream') {
    // This is a response to one finite RPC. Dashboard SSE is never an input.
    messages = body.replace(/\r\n?/g, '\n').split('\n\n').flatMap(frame => {
      const data = frame.split(/\r\n|\n|\r/).filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).replace(/^ /, '')).join('\n');
      return data ? [JSON.parse(data)] : [];
    });
  } else {
    assert.equal(type, 'application/json', `${request.method}: HTTP ${response.status} did not return an MCP reply`);
    messages = [JSON.parse(body)];
  }
  const replies = messages.filter(message => Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'));
  assert.equal(replies.length, 1, `${request.method}: expected one JSON-RPC reply`);
  const [reply] = replies;
  assert.equal(reply.jsonrpc, '2.0');
  assert.equal(reply.id, request.id, `${request.method}: response did not identify this request`);
  assert.notEqual(Object.hasOwn(reply, 'error'), Object.hasOwn(reply, 'result'), 'ambiguous JSON-RPC reply');
  if (Object.hasOwn(reply, 'error')) {
    assert.ok(Number.isInteger(reply.error?.code) && typeof reply.error.message === 'string');
  } else {
    assert.ok(response.ok, `${request.method}: HTTP ${response.status} carried a success result`);
  }
  return reply;
}

export async function connect(ctx, {url = ctx.mcpUrl, label = 'grader', profile = 'modern'} = {}) {
  assert.ok(profile === 'modern' || profile === 'legacy');
  const modern = profile === 'modern';
  const clientInfo = { name: `rfc0002-${label}`, version: '1' };
  let nextId = 1;
  let sessionId;
  let discovery;
  const schemas = new Map();

  async function raw(method, params = {}, notification = false) {
    const headers = {'content-type': 'application/json', accept: 'application/json, text/event-stream'};
    if (!modern && sessionId) headers['mcp-session-id'] = sessionId;
    if (method !== 'initialize') headers['mcp-protocol-version'] = modern ? VERSION : legacyVersion;
    if (modern) {
      params = {...params, _meta: {
        'io.modelcontextprotocol/protocolVersion': VERSION,
        'io.modelcontextprotocol/clientInfo': clientInfo,
        'io.modelcontextprotocol/clientCapabilities': {extensions: {[EXTENSION]: {}}},
      }};
      headers['mcp-method'] = method;
      if (params.name !== undefined) headers['mcp-name'] = encodedHeader(params.name);
      for (const [key, def] of Object.entries(schemas.get(method + '/' + params.name)?.properties ?? {})) {
        if (def['x-mcp-header'] && params.arguments?.[key] !== undefined) {
          headers['mcp-param-' + def['x-mcp-header']] = encodedHeader(params.arguments[key]);
        }
      }
    }
    const request = {jsonrpc: '2.0', ...(notification ? {} : {id: nextId++}), method, params};
    ctx.record('mcp-request', {client: label, profile, request});
    const response = await fetch(url, {
      method: 'POST', headers, body: JSON.stringify(request), redirect: 'error', signal: AbortSignal.timeout(30_000),
    });
    if (!modern && method === 'initialize') sessionId = response.headers.get('mcp-session-id');
    if (notification) {
      assert.equal(response.status, 202, 'legacy initialization notification rejected');
      await response.arrayBuffer();
      return;
    }
    const reply = await readReply(response, request);
    ctx.record('mcp-response', {client: label, profile, status: response.status, method, reply});
    return reply;
  }

  async function list(method, key, callMethod) {
    const values = [];
    const seen = new Set();
    let cursor;
    do {
      const reply = resultOf(await raw(method, cursor ? {cursor} : {}), method);
      if (modern) assert.equal(reply.resultType, 'complete', method);
      assert.ok(Array.isArray(reply[key]), method);
      values.push(...reply[key]);
      cursor = reply.nextCursor;
      if (cursor !== undefined && cursor !== null) {
        assert.ok(typeof cursor === 'string' && cursor.length > 0 && !seen.has(cursor), `${method}: invalid pagination`);
        seen.add(cursor);
        assert.ok(seen.size <= 100, method + ': descriptor pagination did not terminate');
      }
    } while (cursor);
    for (const descriptor of values) schemas.set(callMethod + '/' + descriptor.name, descriptor.inputSchema);
    return values;
  }

  async function codeTool(name, code) {
    const result = resultOf(await raw('tools/call', {name, arguments: {code}}), name);
    if (modern) assert.equal(result.resultType, 'complete', name);
    const text = result.content?.find(item => item.type === 'text')?.text;
    if (result.isError) throw new Error(`${name}: ${text ?? 'tool error'}`);
    const outcome = result.structuredContent ?? JSON.parse(text);
    if (outcome.error !== undefined) throw new Error(`${name}: ${outcome.error}`);
    assert.equal(Boolean(outcome.truncated), false, `${name}: truncated result`);
    assert.ok(Object.hasOwn(outcome, 'result'), `${name}: missing Code Mode result`);
    return outcome.result;
  }

  const listTools = () => list('tools/list', 'tools', 'tools/call');
  const listEvents = () => list('events/list', 'events', 'events/poll');
  if (modern) {
    discovery = resultOf(await raw('server/discover'), 'server/discover');
    assert.equal(discovery.resultType, 'complete');
    assert.ok(discovery.supportedVersions?.includes(VERSION), `server/discover omitted ${VERSION}`);
    const extension = discovery.capabilities?.extensions?.[EXTENSION];
    assert.ok(extension && typeof extension === 'object' && !Array.isArray(extension), 'Events Beta extension not advertised');
    assert.ok(extension.listChanged === undefined || typeof extension.listChanged === 'boolean', 'invalid Events settings');
  } else {
    const init = resultOf(await raw('initialize', {protocolVersion: legacyVersion, capabilities: {}, clientInfo}), 'initialize');
    assert.equal(init.protocolVersion, legacyVersion);
    await raw('notifications/initialized', {}, true);
  }
  const tools = await listTools();
  for (const name of ['thoughtbox_search', 'thoughtbox_execute']) {
    assert.equal(tools.filter(tool => tool.name === name).length, 1, `tool discovery: ${name}`);
  }
  const descriptors = modern ? await listEvents() : [];
  async function pollRaw(scope, {name = 'impact_detected', cursor = null, limit, maxAgeMs} = {}) {
    return raw('events/poll', {name, arguments: scope, cursor, maxEvents: limit, maxAgeMs});
  }
  return {
    discovery, tools, descriptors, listTools, listEvents, pollRaw,
    async poll(scope, options) { return resultOf(await pollRaw(scope, options), 'events/poll'); },
    async hub(method, args) {
      assert.match(method, /^[A-Za-z][A-Za-z0-9]*$/);
      return codeTool('thoughtbox_execute', `async () => await tb.hub.${method}(${JSON.stringify(args)})`);
    },
    async search(operations) {
      return codeTool('thoughtbox_search', `async () => Object.fromEntries(${JSON.stringify(operations)}.map(name => [name, catalog.operations.hub[name]]))`);
    },
    async close() {
      if (modern || !sessionId) return;
      const response = await fetch(url, {method: 'DELETE', headers: {'mcp-session-id': sessionId, 'mcp-protocol-version': legacyVersion},
        redirect: 'error', signal: AbortSignal.timeout(5000)});
      await response.arrayBuffer();
    },
  };
}
