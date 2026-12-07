import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runProvider } from './providers.mjs';

// Executable doubles exercise the same stdin, pipes and cwd as real CLIs.
const fakeCli = `#!/usr/bin/env node
const { writeFileSync, readFileSync } = require('node:fs');
const { basename } = require('node:path');
const args = process.argv.slice(2);
const name = basename(process.argv[1]);
if (args.includes('--version')) {
  console.log(name + ' 1.2.3');
  process.exit(0);
}
const prompt = readFileSync(0, 'utf8');
const schema = name === 'codex'
  ? JSON.parse(readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8'))
  : JSON.parse(args[args.indexOf('--json-schema') + 1]);
writeFileSync(process.env.TEST_GRADER_CAPTURE, JSON.stringify({args, prompt, cwd:process.cwd(), schema}));
const judgment = { outcome: 'observed' };
const mode = process.env.TEST_GRADER_MODE;
if (mode === 'hang') setInterval(() => {}, 60000);
else if (mode === 'oversize') process.stdout.write('x'.repeat(2 * 1024 * 1024 + 1));
else if (mode === 'exit') { console.error('CLI authentication required'); process.exit(2); }
else if (mode === 'claude-auth') {
  console.log(JSON.stringify({type:'result', subtype:'error_during_execution', is_error:true, result:'Not logged in. Run claude auth login.'}));
  process.exitCode = 1;
}
else if (name === 'claude') console.log(JSON.stringify({
  type:'result', subtype:'success', is_error:false, modelUsage:{'actual-model':{}},
  structured_output: mode === 'missing' ? undefined : judgment, result:'ordinary prose',
}));
else {
  const emit = event => console.log(JSON.stringify(event));
  emit({type:'thread.started', thread_id:'123'});
  if (mode === 'warning' || mode === 'warning-only') emit({type:'item.completed',item:{type:'error',message:'Some optional capabilities could not load.'}});
  if (mode === 'warning-only') process.exit(0);
  if (mode === 'failed') {
    emit({type:'turn.failed', error:{message:'Model unavailable. Bearer secret-example'}});
    process.exitCode = 1;
  }
  if (mode === 'tool') emit({type:'item.started',item:{type:'command_execution'}});
  emit({type:'item.completed',item:{type:'reasoning',text:'reason'}});
  emit({type:'item.completed',item:{type:'agent_message',text: mode === 'bad-json' ? 'not json' : JSON.stringify(judgment)}});
  if (mode !== 'incomplete') emit({type:'turn.completed',usage:{}});
}
`;

const schema = { type: 'object', properties: { outcome: { type: 'string' } }, required: ['outcome'], additionalProperties: false };
const prompt = 'Grade only the supplied output.\nA two-line example.';

async function setup(t, mode = 'success') {
  const dir = await mkdtemp(join(tmpdir(), 'grader-provider-test-'));
  const capture = join(dir, 'capture.json');
  await Promise.all(['claude', 'codex'].map(name => writeFile(join(dir, name), fakeCli, { mode: 0o700 })));
  const vars = { PATH: dir + delimiter + process.env.PATH, TEST_GRADER_MODE: mode, TEST_GRADER_CAPTURE: capture };
  const prev = Object.fromEntries(Object.keys(vars).map(key => [key, process.env[key]]));
  Object.assign(process.env, vars);
  t.after(async () => {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });
  return async () => JSON.parse(await readFile(capture, 'utf8'));
}

for (const provider of ['claude', 'codex']) {
  test(provider + ' uses structured output and passes evidence through stdin in a disposable cwd', async t => {
    const capture = await setup(t);
    const result = await runProvider({ provider, prompt, schema, model: 'requested-model' });
    assert.deepEqual(result, { judgment: { outcome: 'observed' }, model: provider === 'claude' ? 'actual-model' : null,
      cliVersion: provider + ' 1.2.3', warnings: [] });
    const seen = await capture();
    assert.equal(seen.prompt, prompt);
    assert.deepEqual(seen.schema, schema);
    assert.ok(!seen.args.includes(prompt));
    assert.equal(seen.args[seen.args.indexOf('--model') + 1], 'requested-model');
    if (provider === 'claude') {
      assert.equal(seen.args[seen.args.indexOf('--tools') + 1], '');
      assert.ok(seen.args.includes('--strict-mcp-config'));
      assert.ok(seen.args.includes('--safe-mode'));
    } else {
      assert.ok(seen.args.includes('--ignore-user-config'));
      assert.equal(seen.args[seen.args.indexOf('--sandbox') + 1], 'read-only');
      assert.equal(seen.args[seen.args.indexOf('--ask-for-approval') + 1], 'never');
    }
    await assert.rejects(access(seen.cwd), { code: 'ENOENT' });
  });
}

for (const [provider, mode, error] of [
  ['claude', 'missing', /no structured/],
  ['codex', 'tool', /unexpected grading item/],
  ['codex', 'incomplete', /did not complete/],
  ['codex', 'bad-json', /invalid JSON/],
  ['codex', 'exit', /CLI authentication required/],
  ['claude', 'claude-auth', /Not logged in/],
  ['codex', 'warning-only', /did not complete.*optional capabilities/],
  ['codex', 'failed', /Model unavailable\. Bearer \[redacted\]/],
  ['claude', 'oversize', /output limit/],
]) {
  test(provider + ' rejects ' + mode + ' and cleans the work directory', async t => {
    const capture = await setup(t, mode);
    await assert.rejects(runProvider({ provider, prompt, schema }), error);
    await assert.rejects(access((await capture()).cwd), { code: 'ENOENT' });
  });
}

test('Codex retains a nonfatal startup notice alongside a completed judgment', async t => {
  await setup(t, 'warning');
  const result = await runProvider({ provider: 'codex', prompt, schema });
  assert.deepEqual(result.judgment, { outcome: 'observed' });
  assert.deepEqual(result.warnings, ['Some optional capabilities could not load.']);
});

test('a stalled CLI is stopped when its time budget expires', async t => {
  const capture = await setup(t, 'hang');
  await assert.rejects(runProvider({ provider:'codex', prompt, schema, timeoutMs: 1000 }), /timed out/);
  await assert.rejects(access((await capture()).cwd), { code: 'ENOENT' });
});

test('an already aborted invocation never launches a provider', async t => {
  const capture = await setup(t);
  const signal = AbortSignal.abort(new Error('cancelled'));
  await assert.rejects(runProvider({ provider:'claude', prompt, schema, signal }), /cancelled/);
  await assert.rejects(capture(), { code: 'ENOENT' });
});

test('caller cancellation stops a CLI that has received the grading request', async t => {
  const capture = await setup(t, 'hang');
  const controller = new AbortController();
  const outcome = assert.rejects(runProvider({
    provider: 'claude', prompt, schema, signal: controller.signal, timeoutMs: 5000,
  }), /user cancelled/);
  let seen;
  try {
    const until = Date.now() + 3000;
    while (!seen && Date.now() < until) {
      try { seen = await capture(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (!seen) await delay(10);
    }
  } finally {
    controller.abort(new Error('user cancelled'));
    await outcome;
  }
  assert.ok(seen, 'provider must already be running when cancelled');
  await assert.rejects(access(seen.cwd), { code: 'ENOENT' });
});
