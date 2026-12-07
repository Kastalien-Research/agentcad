import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./grade.mjs', import.meta.url));
const rubric = {
  id: 'user-guide', version: '1',
  criteria: [{id: 'consistency', question: 'Does the guide agree with the UI?',
    anchors: {weak: 'They disagree', mixed: 'The names are ambiguous', strong: 'The names match'}}],
};
const judgment = {
  results: [{criterion: 'consistency', rating: 'weak', rationale: 'The button names disagree.',
    citations: [{artifact: 'guide', quote: 'Click Save.'}, {artifact: 'ui', quote: 'Submit'}]}],
};
const fakeClaude = `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(process.env.INVOCATIONS, 'claude\\n');
if (process.argv.includes('--version')) {
  console.log('claude test');
} else {
  fs.readFileSync(0, 'utf8');
  if (process.env.SIMULATED_FAILURE) {
    console.error('test provider unavailable');
    process.exit(2);
  }
  console.log(JSON.stringify({type: 'result', subtype: 'success', is_error: false,
    modelUsage: {'offline-double': {}}, structured_output: ${JSON.stringify(judgment)}}));
}
`;

async function fixture(t) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'soft-grader-command-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const invocations = join(dir, 'calls.log');
  await Promise.all([
    symlink(process.execPath, join(dir, 'node')),
    writeFile(join(dir, 'claude'), fakeClaude, {mode: 0o700}),
    writeFile(join(dir, 'rubric.json'), JSON.stringify(rubric)),
    writeFile(join(dir, 'quick start=v2.txt'), 'Click Save.'),
    writeFile(join(dir, 'buttons.txt'), 'Submit'),
  ]);
  const args = [cli, '--rubric', 'rubric.json', '--primary', 'codex', '--candidate', 'guide v2',
    '--evidence-dir', 'reports', '--artifact', 'guide=quick start=v2.txt', '--artifact', 'ui=buttons.txt'];
  return {dir, invocations, run(extraArgs = [], env = {}) {
    // Only test executables are reachable; a routing regression cannot launch a paid CLI.
    const result = spawnSync(process.execPath, [...args, ...extraArgs], {
      cwd: dir, env: {PATH: dir, INVOCATIONS: invocations, ...env}, encoding: 'utf8', timeout: 15000,
    });
    if (result.error) throw result.error;
    return result;
  }};
}

test('a downstream rubric grades multiple named files and archives each advisory run', async t => {
  const {dir, run} = await fixture(t);
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stderr, '');
  const path = first.stdout.trim();
  const reportText = await readFile(path, 'utf8');
  const report = JSON.parse(reportText);
  assert.equal(path, join(dir, 'reports', report.runId, 'report.json'));
  assert.equal(report.status, 'graded');
  assert.deepEqual(report.rubric, rubric);
  assert.equal(report.candidate, 'guide v2');
  assert.equal(report.judge.provider, 'claude');
  assert.deepEqual(report.artifacts.map(a => a.id), ['guide', 'ui']);
  assert.deepEqual(report.results, judgment.results);
  const repeat = run();
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.notEqual(repeat.stdout.trim(), path);
  assert.equal(await readFile(path, 'utf8'), reportText);
});

test('a binary artifact fails before any judge invocation', async t => {
  const {dir, invocations, run} = await fixture(t);
  await writeFile(join(dir, 'binary'), Buffer.from([0]));
  const result = run(['--artifact', 'binary=binary']);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Expected UTF-8 text/);
  await assert.rejects(access(invocations), {code: 'ENOENT'});
});

test('a failed judge exits nonzero and prints the path to its error report', async t => {
  const {dir, run} = await fixture(t);
  const result = run([], {SIMULATED_FAILURE: '1'});
  assert.equal(result.status, 1);
  assert.match(result.stderr, /test provider unavailable/);
  const path = result.stdout.trim();
  const report = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(path, join(dir, 'reports', report.runId, 'report.json'));
  assert.equal(report.status, 'error');
  assert.equal(report.error.stage, 'provider');
  assert.ok(!Object.hasOwn(report, 'results'));
});
