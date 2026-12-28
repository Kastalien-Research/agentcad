import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { after, before, describe, it } from 'node:test';
import { check, checkRange } from '../src/core/check.ts';
import { makeRepo, recordText } from './helpers.ts';
import type { TempRepo } from './helpers.ts';

const MODULES = {
  core: { globs: ['src/core/**'], why: 'core logic', gate: true },
  cli: { globs: ['src/cli.ts', 'bin/**'], why: 'entrypoint', gate: false },
  hooks: { globs: ['hooks/**'], why: 'hook wiring', gate: true },
};

describe('check (per-module coverage)', () => {
  let t: TempRepo;
  before(() => {
    t = makeRepo(MODULES);
  });
  after(() => t.cleanup());

  it('passes when no gated module changed', () => {
    const r = check(t.repo, ['src/cli.ts', 'README.md'], []);
    assert.equal(r.ok, true);
    assert.deepEqual(r.changed, ['cli']);
    assert.deepEqual(r.gatedChanged, []);
  });

  it('fails when a gated module changed with no record added and returns the affected files', () => {
    const r = check(t.repo, ['src/core/ledger.ts', 'README.md'], []);
    assert.equal(r.ok, false);
    assert.deepEqual(r.uncovered, ['core']);
    assert.deepEqual(r.uncoveredFiles, { core: ['src/core/ledger.ts'] });
  });

  it('passes when the added record maps to the changed module or to *', () => {
    assert.equal(check(t.repo, ['src/core/ledger.ts'], [{ id: 'D-0004', modules: ['core'] }]).ok, true);
    assert.equal(check(t.repo, ['src/core/ledger.ts'], [{ id: 'D-0004', modules: ['*'] }]).ok, true);
    assert.deepEqual(check(t.repo, ['src/core/ledger.ts'], [{ id: 'D-0004', modules: ['core'] }]).decisionsAdded,
      [{ id: 'D-0004', modules: ['core'] }]);
  });

  it('a decision mapped to an unrelated module does not cover the change', () => {
    const r = check(t.repo, ['src/core/ledger.ts'], [{ id: 'D-0004', modules: ['cli'] }]);
    assert.equal(r.ok, false);
    assert.deepEqual(r.uncovered, ['core']);
  });

  it('coverage is per module: two gated modules need two mappings (or one record listing both)', () => {
    const files = ['src/core/a.ts', 'hooks/hooks.json'];
    const one = check(t.repo, files, [{ id: 'D-0004', modules: ['core'] }]);
    assert.equal(one.ok, false);
    assert.deepEqual(one.uncovered, ['hooks']);
    assert.deepEqual(one.uncoveredFiles, { hooks: ['hooks/hooks.json'] });
    assert.equal(check(t.repo, files, [{ id: 'D-0004', modules: ['core', 'hooks'] }]).ok, true);
    assert.equal(check(t.repo, files, [{ id: 'D-0004', modules: ['core'] }, { id: 'D-0005', modules: ['hooks'] }]).ok, true);
  });

  it('edits to the wiki never count as a module change', () => {
    assert.equal(check(t.repo, ['docs/wiki/core.md'], []).ok, true);
  });

  it('checkRange reads the git diff and the added records at head', () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: t.root, encoding: 'utf8' }).trim();
    git('init', '-q', '.');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'test');
    t.write('src/core/a.ts', 'export const a = 1;\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    const base = git('rev-parse', 'HEAD');
    t.write('src/core/a.ts', 'export const a = 2;\n');
    git('commit', '-q', '-am', 'change core');
    const head1 = git('rev-parse', 'HEAD');
    assert.equal(checkRange(t.repo, base, head1).ok, false);

    // A record mapped to an unrelated module does not satisfy the range check.
    t.write('decisions/D-0001.md', recordText({ id: 'D-0001', modules: ['cli'] }));
    git('add', '-A');
    git('commit', '-q', '-m', 'unrelated record');
    const head2 = git('rev-parse', 'HEAD');
    const unrelated = checkRange(t.repo, base, head2);
    assert.equal(unrelated.ok, false);
    assert.deepEqual(unrelated.uncovered, ['core']);

    t.write('decisions/D-0002.md', recordText({ id: 'D-0002', modules: ['core'] }));
    git('add', '-A');
    git('commit', '-q', '-m', 'core record');
    const head3 = git('rev-parse', 'HEAD');
    const r = checkRange(t.repo, base, head3);
    assert.equal(r.ok, true);
    assert.deepEqual(
      r.decisionsAdded.map((d) => d.id),
      ['D-0001', 'D-0002'],
    );
    // The record is read from head, not the worktree: deleting it locally changes nothing.
    t.write('decisions/D-0002.md', recordText({ id: 'D-0002', modules: ['cli'] }));
    assert.equal(checkRange(t.repo, base, head3).ok, true);
  });
});
