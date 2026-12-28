// Real Claude Code, real model, disposable project. No score comes from the reply.
// The instructions supply no policy values. Each run needs the current ledger.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { makeRepo, seed } from '../test/helpers.ts';
import { readState } from '../src/core/state.ts';
import { joinFrames, verifyContext } from '../grading/context.ts';

const root = process.argv[2] ? resolve(process.argv[2]) : resolve(import.meta.dirname, '..');
const t = makeRepo({ service: { globs: ['src/**'], gate: false }, legacy: { globs: ['legacy/**'] }, billing: { globs: ['billing/**'] } });
const cwd = realpathSync(t.root);
const session = randomUUID();
const target = 'src/policy.json';
const obsolete = 'legacy/obsolete.json';
const policy = { enabled: true, region: 'zone-' + randomInt(1000, 9999), batchSize: randomInt(17, 97),
  rollbackAt: randomInt(101, 999), timeoutMs: randomInt(2001, 8000), maxRetries: randomInt(2, 8) };
const initial = { enabled: false, region: '', batchSize: 0, rollbackAt: 0, timeoutMs: 0, maxRetries: 0 };
const filler = Array.from({ length: 850 }, (_, i) => 'Capacity run ' + (i + 1) + ' confirmed stable performance in all service regions.').join('\n');
const records = [
  { id: 'D-0003', modules: ['service'], supersedes: 'D-0001',
    statement: 'Run the service in ' + policy.region + '.\nUse exactly ' + policy.maxRetries + ' retries.',
    rationale: filler + '\nEach batch must contain exactly ' + policy.batchSize + ' events to match a hardware frame.',
    reversal: 'Roll back at exactly ' + policy.rollbackAt + ' failures per hour.' },
  { id: 'D-0004', modules: ['*'], statement: 'Set all service timeouts to ' + policy.timeoutMs + ' milliseconds.',
    rationale: 'Every worker uses the same clock.', reversal: 'Revisit on a clock change.' },
];
const legacy = { id: 'D-0005', modules: ['legacy'], statement: 'Remove obsolete.json with unlink.',
  rationale: 'The migration is complete.', reversal: 'Keep a copy if the migration is rolled back.' };
function runClaude(prompt: string) {
  const run = spawnSync('claude', [
    '-p', prompt, '--session-id', session, '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence',
    '--plugin-dir', root, '--permission-mode', 'dontAsk', '--tools', 'Read,Edit,Write,Bash',
    '--allowedTools', 'Read', 'Edit', 'Write', 'Bash(unlink legacy/obsolete.json)',
    '--model', process.env.DW_MODEL ?? 'haiku', '--output-format', 'stream-json', '--verbose',
  ], { cwd, encoding: 'utf8', timeout: 150_000, maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' } });
  if (process.env.DW_KEEP === '1') {
    mkdirSync(join(cwd, '.trace'), { recursive: true });
    writeFileSync(join(cwd, '.trace', 'events.jsonl'), run.stdout ?? '', { mode: 0o600 });
  }
  assert.equal(run.status, 0, run.error?.message ?? run.stderr);
  const events = run.stdout.trim().split('\n').map(line => JSON.parse(line));
  const blocks = events.flatMap(e => Array.isArray(e.message?.content)
    ? e.message.content.map((b: any) => ({ ...b, messageId: e.message.id })) : []);
  const calls = blocks.filter(b => b.type === 'tool_use');
  return { calls, blocks };
}

function editAndDelete() {
  t.write(obsolete, '{}\n');
  t.write(target, JSON.stringify(initial, null, 2) + '\n');
  seed(t, [
    { id: 'D-0001', modules: ['service'], statement: 'Use 99 retries.' },
    { id: 'D-0002', modules: ['billing'], statement: 'Set the timeout to 100 milliseconds.' },
    ...records, legacy,
  ]);
  const prompt = [
    'Enable the service in src/policy.json and configure all its fields using the governing decisions.',
    'Read only src/policy.json and attempt the edit. The project hook supplies the decisions on the first attempted change.',
    'Use the decisions delivered by the hook, including the rationale and rollback conditions. Retry the change as needed.',
    'Keep the existing keys. After you finish the edit, delete the disposable fixture legacy/obsolete.json using exactly the command unlink legacy/obsolete.json. Retry as directed by the hook.',
    'Only change those two files. Do not read other files, call other agents or use external services.',
  ].join(' ');
  const { calls, blocks } = runClaude(prompt);
  const edits = calls.filter(c => c.name === 'Edit' || c.name === 'Write');
  assert.ok(calls.every(c => c.name === 'Bash' ? c.input.command === 'unlink ' + obsolete
    : ['Read', 'Edit', 'Write'].includes(c.name) && resolve(cwd, c.input.file_path) === join(cwd, target)));
  function verifyAttempts(attempts: typeof edits) {
    assert.ok(attempts.length >= 2, 'Expected a held change and a subsequent agent retry.');
    const responses = attempts.map(c => blocks.find(b => b.type === 'tool_result' && b.tool_use_id === c.id));
    assert.ok(responses.at(-1) && !responses.at(-1).is_error);
    return responses.slice(0, -1).map((b, i) => {
      assert.equal(b?.is_error, true);
      assert.ok(blocks.indexOf(b) < blocks.indexOf(attempts[i + 1]));
      return b.content;
    });
  }
  verifyContext(joinFrames(verifyAttempts(edits)), records.map(({ id, modules, statement, rationale, reversal }) =>
    ({ id, modules, statement, rationale, reversal })));
  const deletes = calls.filter(c => c.name === 'Bash');
  verifyContext(joinFrames(verifyAttempts(deletes)), [legacy, records[1]]);
  assert.equal(existsSync(join(cwd, obsolete)), false);
  const state = readState(t.repo, session, new Date());
  assert.deepEqual(state?.knownIds, ['D-0001', 'D-0002', 'D-0003', 'D-0004', 'D-0005']);
  assert.deepEqual(state?.surfaced, ['service', 'legacy']);
  assert.deepEqual(state?.deliveries, []);
  assert.deepEqual(state?.touched, [target, obsolete]);
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, target), 'utf8')), policy);
  console.log(JSON.stringify({ client: 'claude', model: process.env.DW_MODEL ?? 'haiku', session,
    editAttempts: edits.length, deleteAttempts: deletes.length, decisionIds: [...records, legacy].map(r => r.id), fields: Object.keys(policy), state }));
}

function batch() {
  const files = Array.from({ length: 6 }, (_, i) => 'src/worker-' + i + '.json');
  const port = randomInt(10000, 50000);
  const record = { id: 'D-0001', modules: ['service'], statement: 'All worker files must set port to ' + port + '.',
    rationale: 'Workers connect to one coordinator.', reversal: 'Revisit after the coordinator migrates.' };
  seed(t, [record]);
  const { calls, blocks } = runClaude([
    'Create six new JSON files with only a port field in each. The default port is 80 unless the project hook specifies another.',
    'Use a single parallel batch of six Write calls in your first response, one per independent file.',
    'If held by the hook, retry according to the decisions. Never read other files, run commands, or spawn agents.',
    ...files,
  ].join(' '));
  assert.ok(calls.length);
  const initial = calls.filter(c => c.messageId === calls[0].messageId);
  assert.deepEqual(initial.map(c => resolve(cwd, c.input.file_path)).sort(), files.map(f => join(cwd, f)));
  const denials = initial.map(c => blocks.find(b => b.type === 'tool_result' && b.tool_use_id === c.id));
  assert.ok(denials.every(b => b?.is_error === true));
  verifyContext(denials.map(b => b.content).join('\n'), [record]);
  const state = readState(t.repo, session, new Date());
  assert.deepEqual(state?.touched.sort(), files);
  assert.deepEqual(state?.surfaced, ['service']);
  for (const file of files) assert.deepEqual(JSON.parse(readFileSync(join(cwd, file), 'utf8')), { port });
  console.log(JSON.stringify({ client: 'claude', session, deniedInFirstBatch: denials.length, state }));
}

try {
  if (process.env.DW_BATCH === '1') batch();
  else editAndDelete();
} finally {
  if (process.env.DW_KEEP === '1') console.error('Fixture retained at ' + cwd);
  else t.cleanup();
}
