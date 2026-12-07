import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { checkDescriptor, checkSchemas, checkSignatures, gradeReadiness } from './setup.mjs';
import { connect, EXTENSION, VERSION } from './transport.mjs';

const nonempty = {type: 'string', minLength: 1};
function obj(properties, required) { return {type: 'object', properties, required}; }
function descriptor() {
  return {name: 'impact_detected', delivery: ['poll'], description: 'Read the impact from the Hub using listImpacts.',
    inputSchema: obj({workspaceId: nonempty, agentId: nonempty}, ['workspaceId', 'agentId']),
    payloadSchema: {...obj({impactId: nonempty}, ['impactId']), additionalProperties: false}};
}

test('descriptor rejects extra payload, empty identifiers and missing routing constraints', () => {
  checkDescriptor([descriptor()]);
  for (const change of [
    d => { d.payloadSchema.additionalProperties = true; },
    d => { d.payloadSchema.properties.impactId = {type: 'string'}; },
    d => { d.inputSchema.properties.agentId = {type: 'string'}; },
    d => { d.inputSchema.required = ['workspaceId']; },
    d => { d.delivery.push('push'); },
  ]) {
    const broken = descriptor();
    change(broken);
    assert.throws(() => checkDescriptor([broken]));
  }
});

test('discovery rejects required/scalar/absent structured output and conflated agent IDs', () => {
  const entries = {
    update_problem: {sdkMethod: 'tb.hub.updateProblem', inputSchema: obj({
      workspaceId: nonempty, problemId: nonempty, status: nonempty, output: {type: 'object'},
    }, ['workspaceId', 'problemId', 'status'])},
    list_impacts: {sdkMethod: 'tb.hub.listImpacts', inputSchema: obj({workspaceId: nonempty, agentId: nonempty, targetAgentId: nonempty}, ['workspaceId'])},
    read_workspace_events: {sdkMethod: 'tb.hub.readWorkspaceEvents', inputSchema: obj({workspaceId: nonempty, agentId: nonempty}, ['workspaceId'])},
  };
  checkSchemas(entries);
  for (const change of [
    e => { e.update_problem.inputSchema.required.push('output'); },
    e => { e.update_problem.inputSchema.properties.output = {}; },
    e => { delete e.update_problem.inputSchema.properties.output; },
    e => { delete e.list_impacts.inputSchema.properties.agentId; },
    e => { delete e.read_workspace_events.inputSchema.properties.agentId; },
  ]) {
    const broken = structuredClone(entries);
    change(broken);
    assert.throws(() => checkSchemas(broken));
  }
});

test('published types are checked at the individual SDK methods', () => {
  const types = [
    '```ts', 'type Caller = {workspaceId: string, agentId?: string};',
    'interface TB {hub: {',
    'updateProblem(args: {workspaceId: string, problemId: string, status: string, output?: Record<string, unknown>}): void;',
    'listImpacts(args: Caller & {targetAgentId?: string}): void;',
    'readWorkspaceEvents(args: Caller): void;',
    '}}', '```',
  ].join('\n');
  checkSignatures(types);
  for (const mutation of [
    types.replace('output?', 'output'),
    types.replace('Record<string, unknown>', 'unknown'),
    types.replace('agentId?', 'other?'),
  ]) assert.throws(() => checkSignatures(mutation), /published SDK signature/);
  const privateDeclaration = fileURLToPath(new URL('typescript.d.ts', import.meta.resolve('typescript')));
  const referenced = types.replace('```ts\n', '```ts\n/// <reference path="' + privateDeclaration + '" />\n');
  assert.throws(() => checkSignatures(referenced), /File .*typescript\.d\.ts.* not found/);
});

async function serve(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return 'http://127.0.0.1:' + server.address().port;
}

test('wire probe keeps its requests at the assigned endpoint', async t => {
  const paths = [];
  const url = await serve(t, (req, res) => {
    paths.push(req.url);
    if (req.url === '/mcp') res.writeHead(307, {location: '/other'});
    res.end();
  });
  await assert.rejects(connect({record(){}, mcpUrl: url + '/mcp'}));
  assert.deepEqual(paths, ['/mcp']);
});

test('wire probe sends the pinned beta metadata, maxEvents and declared routing headers', async t => {
  const requests = [];
  const url = await serve(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push({body, headers: req.headers});
    const d = descriptor();
    d.inputSchema.properties.agentId = {...nonempty, 'x-mcp-header': 'Target'};
    let result = {resultType: 'complete'};
    if (body.method === 'server/discover') Object.assign(result, {supportedVersions: [VERSION], capabilities: {extensions: {[EXTENSION]: {}}}});
    if (body.method === 'tools/list') result.tools = ['thoughtbox_search','thoughtbox_execute'].map(name => ({name}));
    if (body.method === 'events/list') result.events = [d];
    if (body.method === 'events/poll') result = {resultType: 'complete', events: [], cursor: 'next', hasMore: false, truncated: false, nextPollMs: 1000};
    res.writeHead(200, {'content-type': 'text/event-stream'});
    res.end('event: message\r\ndata: ' + JSON.stringify({jsonrpc: '2.0', id: body.id, result}) + '\r\n\r\n');
  });
  const client = await connect({record(){}, mcpUrl: url + '/mcp'});
  const result = await client.poll({workspaceId: 'w', agentId: 'r'}, {cursor: 'previous', limit: 1});
  assert.equal(result.cursor, 'next');
  for (const {body, headers} of requests) {
    assert.equal(headers['mcp-method'], body.method);
    assert.equal(headers['mcp-protocol-version'], VERSION);
    assert.equal(body.params._meta['io.modelcontextprotocol/protocolVersion'], VERSION);
    assert.ok(body.params._meta['io.modelcontextprotocol/clientCapabilities'].extensions[EXTENSION]);
  }
  const {body, headers} = requests.at(-1);
  assert.equal(body.params.maxEvents, 1);
  assert.equal(headers['mcp-name'], 'impact_detected');
  assert.equal(headers['mcp-param-target'], 'r');
});

test('readiness fault controls catch a setup which trusts just one marker', async t => {
  const hubUrl = await serve(t, (_req,res) => {
    const value = {workspaceId: 'w', mainSessionId: 'celld:w', coordination: {backend: 'celld'}};
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({jsonrpc: '2.0', id: 1, result: {content: [{type: 'text', text: JSON.stringify({result: value})}]}}));
  });
  const filesystemHubUrl = await serve(t, (_req, res) => {
    res.writeHead(200, {'content-type':'application/json'});
    res.end(JSON.stringify({jsonrpc:'2.0', id:1, error:{code:-32601, message:'no celld'}}));
  });
  const ctx = {hubUrl, mcpUrl: hubUrl + '/mcp', filesystemHubUrl, runId: 'readiness-test', record(){}};
  const run = async verifyBoth => {
    await gradeReadiness({...ctx, async runSetupProbe({mcpUrl}) {
      const response = await fetch(mcpUrl, {method:'POST', body: JSON.stringify({jsonrpc:'2.0', id:1, method:'tools/call'})});
      const reply = await response.json();
      const value = reply.result ? JSON.parse(reply.result.content[0].text).result : null;
      const ready = value?.coordination.backend === 'celld' && (!verifyBoth || value.mainSessionId === 'celld:' + value.workspaceId);
      return {exitCode: ready ? 0 : 1, signal: null, stdout:'', stderr: ready ? '' : 'celld authority missing'};
    }});
  };
  await run(true);
  await assert.rejects(run(false), /reported ready on incorrect mainSessionId/);
});
