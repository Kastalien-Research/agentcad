import assert from 'node:assert/strict';
import { basename, dirname } from 'node:path';
import ts from 'typescript';
import { createRequire } from 'node:module';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { connect } from './transport.mjs';
import { assertErrorEnvelope } from './projection.mjs';

const operationNames = ['update_problem', 'list_impacts', 'read_workspace_events'];
const output = {artifact: {formats: ['json', 'csv']}, reviewed: false};

function validateSamples(schema, accepts, rejects, name) {
  // MCP schemas default to 2020-12. The installed MCP SDK brings Ajv and
  // its format registry; use that version even under pnpm's isolated layout.
  const requireAjv = createRequire(import.meta.resolve('@modelcontextprotocol/sdk/validation/ajv'));
  const Ajv = requireAjv(schema.$schema?.includes('draft-07') ? 'ajv' : 'ajv/dist/2020').default;
  const ajv = new Ajv({strict: false});
  requireAjv('ajv-formats')(ajv);
  const validate = new AjvJsonSchemaValidator(ajv).getValidator(schema);
  for (const sample of accepts) {
    const {valid, errorMessage} = validate(sample);
    assert.ok(valid, `${name}: rejected ${JSON.stringify(sample)} (${errorMessage})`);
  }
  for (const sample of rejects) {
    assert.equal(validate(sample).valid, false, `${name}: accepted ${JSON.stringify(sample)}`);
  }
}

export function checkDescriptor(descriptors, scope = {workspaceId: 'workspace', agentId: 'agent'}) {
  const matches = descriptors.filter(d => d.name === 'impact_detected');
  assert.equal(matches.length, 1, 'events/list must expose one impact_detected descriptor');
  const [d] = matches;
  assert.deepEqual(d.delivery, ['poll']);
  assert.match(d.description ?? '', /fetch|look\s*up|retrieve|read|get|load|listImpacts/i, 'descriptor lacks retrieval guidance');
  assert.match(d.description ?? '', /impact/i, 'descriptor does not identify the impact as the reference');
  assert.match(d.description ?? '', /hub|listImpacts|list_impacts/i, 'descriptor does not identify the Hub');
  assert.equal(d.inputSchema?.type, 'object');
  assert.deepEqual(Object.keys(d.inputSchema.properties).sort(), ['agentId','workspaceId']);
  assert.deepEqual([...d.inputSchema.required].sort(), ['agentId','workspaceId']);
  const badIds = ['', false, 42, [], {}, null];
  const badScopes = badIds.flatMap(value => [{...scope, agentId: value}, {...scope, workspaceId: value}]);
  validateSamples(d.inputSchema, [scope], [{}, {agentId: scope.agentId}, {workspaceId: scope.workspaceId}, ...badScopes], 'inputSchema');
  assert.equal(d.payloadSchema?.type, 'object');
  assert.deepEqual(d.payloadSchema.required, ['impactId']);
  assert.deepEqual(Object.keys(d.payloadSchema.properties), ['impactId']);
  assert.equal(d.payloadSchema.additionalProperties, false, 'payload schema must close the ping');
  validateSamples(d.payloadSchema, [{impactId: 'impact-123'}], [{}, ...badIds.map(impactId => ({impactId})),
    {impactId: 'impact-123', summary: 'private'}], 'payloadSchema');
}

export function checkSchemas(entries) {
  const methods = ['updateProblem', 'listImpacts', 'readWorkspaceEvents'];
  operationNames.forEach((name, i) => {
    assert.equal(entries[name]?.sdkMethod, 'tb.hub.' + methods[i], `discovery of ${name}`);
  });
  const update = entries.update_problem.inputSchema;
  assert.ok(Object.hasOwn(update?.properties ?? {}, 'output'), 'update_problem discovery lacks output');
  const args = {workspaceId: 'workspace', problemId: 'problem', status: 'resolved'};
  validateSamples(update, [args, {...args, output}, {...args, output: {another: [false, null, 2]}}],
    [null, [], 'text', 7].map(value => ({...args, output: value})), 'update_problem');
  for (const name of operationNames.slice(1)) {
    const schema = entries[name].inputSchema;
    assert.ok(Object.hasOwn(schema?.properties ?? {}, 'agentId'), `${name} discovery lacks caller agentId`);
    const sample = {workspaceId: 'workspace', agentId: 'reader'};
    if (name === 'list_impacts') {
      assert.ok(Object.hasOwn(schema.properties, 'targetAgentId'), 'list_impacts lacks independent target filter');
      sample.targetAgentId = 'recipient';
    }
    validateSamples(schema, [sample], [{...sample, agentId: 42}], name);
  }
}

// Type-check calls against the declarations advertised to a fresh client.
// Named aliases, inline object types and multiline signatures use identical checks.
export function checkSignatures(description) {
  const blocks = [...description.matchAll(/^`{3}(?:typescript|ts)[^\S\r\n]*\r?\n([\s\S]*?)^`{3}/gmi)];
  // Inspect the served declarations structurally, so renaming the SDK's
  // top-level type or moving parameter shapes into aliases is harmless.
  const declarations = blocks.map(match => match[1]).filter(block => /\b(?:interface|type|declare)\s+/.test(block)).join('\n');
  const parsed = ts.createSourceFile('published.ts', declarations, ts.ScriptTarget.ES2022, true);
  const owner = parsed.statements.find(statement => {
    const members = ts.isInterfaceDeclaration(statement) ? statement.members
      : ts.isTypeAliasDeclaration(statement) && ts.isTypeLiteralNode(statement.type) ? statement.type.members : [];
    return members.some(member => member.name?.getText(parsed) === 'hub');
  });
  const declaredTb = parsed.statements.some(statement => ts.isVariableStatement(statement) &&
    statement.declarationList.declarations.some(item => item.name.getText(parsed) === 'tb'));
  assert.ok(owner || declaredTb, 'thoughtbox_execute lacks its published hub SDK declarations');
  const hubType = declaredTb ? 'typeof tb.hub' : owner.name.text + "['hub']";
  const source = declarations + `
declare const hub: ${hubType};
declare const update: Omit<Parameters<typeof hub.updateProblem>[0], 'output'>;
hub.updateProblem(update);
hub.updateProblem({...update, output: {arbitrary: [false, 5, null, {nested: "yes"}]}});
// @ts-expect-error output is an object
hub.updateProblem({...update, output: 7});
// @ts-expect-error output is a JSON object
hub.updateProblem({...update, output: []});
// @ts-expect-error null is not a JSON object
hub.updateProblem({...update, output: null});
hub.listImpacts({workspaceId: 'w', agentId: 'caller', targetAgentId: 'recipient'});
hub.readWorkspaceEvents({workspaceId: 'w', agentId: 'caller'});
// @ts-expect-error caller ID is a string
hub.listImpacts({workspaceId: 'w', agentId: 7});
// @ts-expect-error caller ID is a string
hub.readWorkspaceEvents({workspaceId: 'w', agentId: 7});
`;
  const path = '/served-rfc0002-sdk.ts';
  const opts = {strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, types: [], skipLibCheck: true};
  const host = ts.createCompilerHost(opts);
  // A served declaration can contain imports and triple-slash references.
  // Resolve only the synthetic source and this verifier's standard TS libs.
  const libDir = dirname(ts.getDefaultLibFilePath(opts));
  const isLib = file => dirname(file) === libDir && /^lib(?:\.[a-z\d]+)*\.d\.ts$/.test(basename(file));
  host.getCurrentDirectory = () => '/';
  host.realpath = file => file;
  host.directoryExists = dir => dir === '/' || dir === libDir;
  host.getDirectories = () => [];
  host.readDirectory = () => [];
  host.fileExists = file => file === path || (isLib(file) && ts.sys.fileExists(file));
  host.readFile = file => file === path ? source : isLib(file) ? ts.sys.readFile(file) : undefined;
  host.getSourceFile = (file, languageVersion) => {
    const text = host.readFile(file);
    return text === undefined ? undefined : ts.createSourceFile(file, text, languageVersion);
  };
  const program = ts.createProgram([path], opts, host);
  const checker = program.getTypeChecker();
  const probe = program.getSourceFile(path);
  const hubDeclaration = probe.statements.find(statement => ts.isVariableStatement(statement) &&
    statement.declarationList.declarations.some(item => item.name.getText(probe) === 'hub'));
  const hub = checker.getTypeAtLocation(hubDeclaration.declarationList.declarations[0].name);
  for (const [method, names] of Object.entries({updateProblem: ['output'], listImpacts: ['agentId','targetAgentId'], readWorkspaceEvents: ['agentId']})) {
    const callable = hub.getProperty(method);
    assert.ok(callable, 'published SDK lacks ' + method);
    const signature = checker.getTypeOfSymbolAtLocation(callable, probe).getCallSignatures()[0];
    assert.ok(signature?.parameters.length, 'published SDK lacks arguments for ' + method);
    const args = checker.getTypeOfSymbolAtLocation(signature.parameters[0], probe);
    for (const key of names) assert.ok(args.getProperty(key), 'published SDK signature lacks explicit ' + method + '.' + key);
  }
  const diagnostics = ts.getPreEmitDiagnostics(program);
  assert.equal(diagnostics.length, 0, 'published SDK signature: ' + diagnostics.map(d =>
    ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n'));
}

export async function gradeFilesystem(ctx) {
  const url = new URL('/mcp', ctx.filesystemHubUrl).href;
  const writer = await connect(ctx, {url, profile: 'legacy', label: 'a1-filesystem-writer'});
  try {
    const {agentId} = await writer.hub('register', {name: 'files-' + ctx.runId});
    const workspace = await writer.hub('createWorkspace', {name: 'files-' + ctx.runId, description: 'RFC 0002 legacy client', agentId});
    assert.ok(typeof workspace.workspaceId === 'string' && workspace.workspaceId.length);
    assert.notEqual(workspace.mainSessionId, 'celld:' + workspace.workspaceId);
    const reader = await connect(ctx, {url, profile: 'legacy', label: 'a1-filesystem-reader'});
    try {
      const status = await reader.hub('workspaceStatus', {workspaceId: workspace.workspaceId, agentId});
      assert.equal(status.workspace.id, workspace.workspaceId);
      const dashboard = await fetch(new URL('/dashboard', ctx.filesystemHubUrl), {redirect: 'error', signal: AbortSignal.timeout(5000)});
      assert.ok(dashboard.ok && /text\/html/i.test(dashboard.headers.get('content-type')), 'filesystem dashboard did not load');
      const html = await dashboard.text();
      assert.match(html, /<title[^>]*>[^<]*(hub|dashboard)/i, 'dashboard HTML does not identify the Hub');
      const snapshot = await fetch(new URL('/hub/workspaces/' + encodeURIComponent(workspace.workspaceId) + '/snapshot', ctx.filesystemHubUrl),
        {redirect: 'error', signal: AbortSignal.timeout(5000)});
      assert.ok(snapshot.ok, 'filesystem dashboard could not load its workspace');
      const data = await snapshot.json();
      assert.equal(data.workspace?.id, workspace.workspaceId, 'dashboard snapshot did not identify the seeded workspace');
      ctx.record('filesystem-dashboard', {status: dashboard.status, workspaceId: workspace.workspaceId, snapshot: data});
    } finally { await reader.close(); }
  } finally { await writer.close(); }
}

export async function gradeSetup(ctx) {
  const {createScenario} = await import('./fixtures.mjs');
  const scenario = await createScenario(ctx, 'a1');
  let fresh;
  try {
    fresh = await connect(ctx, {label: 'a1-fresh-client'});
    const {workspaceId, owner, consumer} = scenario;
    assert.equal(scenario.created.coordination?.backend, 'celld');
    assert.equal(scenario.created.mainSessionId, 'celld:' + workspaceId);
    checkDescriptor(fresh.descriptors, {workspaceId, agentId: consumer.agentId});
    checkSignatures(fresh.tools.find(tool => tool.name === 'thoughtbox_execute').description);
    checkSchemas(await fresh.search(operationNames));

    // Submit the nested object and the legacy omission on different problems.
    // Responses to mutations are not readback evidence.
    for (const [role, value] of [[consumer, output], [owner, undefined]]) {
      const resolution = 'A1 resolved ' + role.problemId;
      await role.client.hub('updateProblem', {
        workspaceId, agentId: role.agentId, problemId: role.problemId, intentGeneration: role.generation,
        status: 'resolved', resolution, ...(value === undefined ? {} : {output: value}), command: scenario.command('resolve-' + role.problemId),
      });
      const readback = await fresh.hub('listProblems', {workspaceId, agentId: role.agentId});
      const found = readback.problems.filter(p => p.id === role.problemId);
      assert.equal(found.length, 1, 'listProblems must identify the resolved problem');
      assert.equal(found[0].status, 'resolved');
      assert.equal(found[0].resolution, resolution);
      if (value !== undefined) assert.deepEqual(found[0].output, value);
    }
    const good = await fresh.poll({workspaceId, agentId: consumer.agentId});
    assert.deepEqual(good.events, []);
    assert.equal(good.resultType, 'complete');
    assert.equal(good.truncated, false);
    assert.equal(good.hasMore, false);
    assert.ok(typeof good.cursor === 'string' && good.cursor.length);
    const fs = await fresh.hub('createWorkspace', {
      agentId: owner.agentId, name: 'a1-mixed-files-' + ctx.runId, description: 'filesystem scope', backend: 'filesystem',
      command: scenario.command('filesystem-scope'),
    });
    assert.notEqual(fs.mainSessionId, 'celld:' + fs.workspaceId);
    const denied = await fresh.pollRaw({workspaceId: fs.workspaceId, agentId: owner.agentId});
    assertErrorEnvelope(denied, 'I6 filesystem scope');
    assert.ok(![-32601, -32020, -32600].includes(denied.error.code), 'filesystem poll failed before evaluating its scope');
    // An ordinary valid scope must still work after the negative request.
    const after = await fresh.poll({workspaceId, agentId: consumer.agentId}, {cursor: good.cursor});
    assert.deepEqual(after.events, []);
    assert.equal(after.truncated, false);
  } finally { await fresh?.close(); await scenario.close(); }
}

export { gradeReadiness } from './readiness.mjs';
