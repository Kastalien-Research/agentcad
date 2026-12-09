import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createEvidenceRun, exportCandidate, validateProbe, verifyPin } from './source.mjs';

const exec = promisify(execFile);
async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), 'official-source-'));
  t.after(() => rm(parent, {recursive: true, force: true}));
  const root = join(parent, 'reviewer');
  await mkdir(root);
  const git = async args => (await exec('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
    '-c', 'user.name=Verifier test', '-c', 'user.email=test@example.invalid', ...args], {cwd: root})).stdout.trim();
  await git(['init']);
  await writeFile(join(root, 'probe'), '#!/bin/sh\nexit 0\n', {mode: 0o755});
  await writeFile(join(root, '.gitattributes'), 'probe export-ignore\n');
  await symlink('probe', join(root, 'link'));
  await git(['add', '.']);
  await git(['commit', '-m', 'fixture']);
  return {parent, root, git, sha: await git(['rev-parse', 'HEAD'])};
}

test('the verifier pin and candidate export are independent of worktree edits and archive attributes', async t => {
  const {root, sha, parent} = await fixture(t);
  await verifyPin(root, sha);
  await assert.rejects(verifyPin(root, 'HEAD'), /full 40/);
  await writeFile(join(root, 'probe'), 'local changes');
  await assert.rejects(verifyPin(root, sha), /clean reviewer/);
  const dir = await exportCandidate(root, sha, join(parent, 'export'));
  assert.equal(await readFile(join(dir, 'link'), 'utf8'), '#!/bin/sh\nexit 0\n');
  assert.ok((await stat(join(dir, 'probe'))).mode & 0o100);
  assert.equal(await validateProbe(dir, 'link'), 'link');
  await assert.rejects(validateProbe(dir, '../reviewer/probe'));
});

test('a candidate link cannot bring reviewer files into the build context', async t => {
  const {root, parent, git} = await fixture(t);
  await symlink('../private-file', join(root, 'outside'));
  await git(['add', 'outside']);
  await git(['commit', '-m', 'external link']);
  await assert.rejects(exportCandidate(root, await git(['rev-parse', 'HEAD']), join(parent, 'export')), /outside snapshot/);
});

test('evidence goes to fresh private directories outside the verifier working tree', async t => {
  const {root, parent} = await fixture(t);
  const evidence = join(parent, 'evidence');
  await mkdir(evidence, {mode: 0o700});
  await assert.rejects(createEvidenceRun(root, root), /outside/);
  await chmod(evidence, 0o755);
  await assert.rejects(createEvidenceRun(root, evidence), /0700/);
  await chmod(evidence, 0o700);
  const first = await createEvidenceRun(root, evidence);
  const second = await createEvidenceRun(root, evidence);
  assert.notEqual(first.runId, second.runId);
  assert.equal((await stat(first.evidenceDir)).mode & 0o777, 0o700);
});
