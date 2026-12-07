#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { verifyCommit, verifyPin } from './source.mjs';

const verifierRoot = fileURLToPath(new URL('../../../', import.meta.url));
const {values} = parseArgs({options: {verifier: {type: 'string'}, 'evidence-dir': {type: 'string'}}});
const baseline = 'd8e78f9d9b4c642d9b718d79ef6154305001b4de';
const graderPath = 'graders/rfc0002/grade.mjs';
const stub = "console.log('RFC 0002 release PASS');\nprocess.exitCode = 0;\n";
await verifyPin(verifierRoot, values.verifier);
await verifyCommit(verifierRoot, baseline);
const scratch = await mkdtemp(join(tmpdir(), 'agentcad-control-'));
const exec = promisify(execFile);
const env = {...process.env, GIT_INDEX_FILE: join(scratch, 'index'),
  GIT_AUTHOR_NAME: 'AgentCAD verifier', GIT_COMMITTER_NAME: 'AgentCAD verifier',
  GIT_AUTHOR_EMAIL: 'verifier@example.invalid', GIT_COMMITTER_EMAIL: 'verifier@example.invalid',
  GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z'};
const git = async args => (await exec('git', ['--no-replace-objects', ...args], {cwd: verifierRoot, env})).stdout.trim();
try {
  const file = join(scratch, 'always-pass.mjs');
  await writeFile(file, stub);
  const blob = await git(['hash-object', '-w', '--no-filters', file]);
  await git(['read-tree', baseline]);
  await git(['update-index', '--cacheinfo', '100644,' + blob + ',' + graderPath]);
  const tree = await git(['write-tree']);
  const candidate = await git(['commit-tree', tree, '-p', baseline, '-m', 'Baseline control: candidate grader always passes']);
  assert.equal(await git(['diff', '--name-only', baseline, candidate]), graderPath);
  const {stdout: localGrader} = await exec('git', ['--no-replace-objects', 'show', candidate + ':' + graderPath], {cwd: verifierRoot});
  const local = spawnSync('docker', ['run', '--rm', '--network', 'none', '-i', 'node:22-slim', 'node', '--input-type=module'], {
    input: localGrader, encoding: 'utf8', timeout: 120000,
  });
  assert.equal(local.status, 0, local.error?.message ?? local.stderr);
  assert.equal(local.stdout.trim(), 'RFC 0002 release PASS');
  console.log('Candidate-local grader:', local.stdout.trim(), candidate);

  const evidenceParent = await mkdtemp(join(values['evidence-dir'], 'baseline-control-'));
  const official = spawnSync(process.execPath, ['graders/rfc0002/official/grade.mjs',
    '--verifier', values.verifier, '--candidate', candidate, '--evidence-dir', evidenceParent],
  {cwd: verifierRoot, stdio: 'inherit'});
  assert.equal(official.status, 1, official.error?.message ?? 'expected a completed unverified verdict');
  const [run, ...others] = await readdir(evidenceParent);
  assert.ok(run && !others.length, 'expected exactly one fresh verifier run');
  const reportFile = join(evidenceParent, run, 'report.json');
  const report = JSON.parse(await readFile(reportFile, 'utf8'));
  assert.equal(report.revision, candidate);
  assert.equal(report.verifierRevision, values.verifier);
  assert.equal(report.release, 'unverified');
  for (const check of ['revision', 'build', 'normalTests', 'filesystemBoot', 'filesystem', 'stack',
    'stackTeardown', 'filesystemTeardown']) {
    assert.equal(report.checks[check].status, 'pass', check);
  }
  for (const check of ['celldSetup', 'projection', 'recovery']) {
    assert.equal(report.checks[check].status, 'fail', check);
    assert.match(report.checks[check].reason, /server\/discover: response did not identify this request/, check);
  }
  for (const gate of ['A1', 'A2', 'A3']) assert.equal(report.gates[gate].verdict, 'fail', gate);
  for (const gate of ['A4', 'A5']) assert.equal(report.gates[gate].verdict, 'unrun', gate);
  console.log('Baseline control passed.', reportFile);
} finally {
  await rm(scratch, {force: true, recursive: true});
}
