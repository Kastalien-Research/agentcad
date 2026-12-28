import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { gatedModules, isSelfPath, modulesForPath, modulesForPaths, toRepoRelative } from '../src/core/modules.ts';
import { makeRepo } from './helpers.ts';
import type { TempRepo } from './helpers.ts';

describe('modules', () => {
  let t: TempRepo;
  before(() => {
    t = makeRepo({
      core: { globs: ['src/core/**'], why: 'core', gate: true },
      cli: { globs: ['src/cli.ts', 'bin/**'], why: 'cli', gate: false },
      all: { globs: ['**/*.ts'], why: 'everything typescript', gate: false },
    });
  });
  after(() => t.cleanup());

  it('resolves absolute and cwd-relative paths to repo-relative form', () => {
    assert.equal(toRepoRelative(t.repo, join(t.root, 'src', 'core', 'a.ts')), 'src/core/a.ts');
    assert.equal(toRepoRelative(t.repo, 'src/cli.ts', t.root), 'src/cli.ts');
    assert.equal(toRepoRelative(t.repo, '/somewhere/else/file.ts'), null);
  });

  it('matches globs in config order and supports multiple modules per file', () => {
    assert.deepEqual(modulesForPath(t.repo, 'src/core/a.ts'), ['core', 'all']);
    assert.deepEqual(modulesForPath(t.repo, 'src/cli.ts'), ['cli', 'all']);
    assert.deepEqual(modulesForPath(t.repo, 'bin/tool'), ['cli']);
    assert.deepEqual(modulesForPath(t.repo, 'README.md'), []);
  });

  it('excludes the wiki, ledger, and state directories even when a glob matches', () => {
    assert.equal(isSelfPath(t.repo, 'docs/wiki/core.md'), true);
    assert.equal(isSelfPath(t.repo, 'decisions/D-0001.md'), true);
    assert.equal(isSelfPath(t.repo, '.claude/state/decision-wiki/s.json'), true);
    assert.equal(isSelfPath(t.repo, 'docs/wikipedia.md'), false);
    assert.deepEqual(modulesForPath(t.repo, 'docs/wiki/helper.ts'), []);
    assert.deepEqual(modulesForPath(t.repo, 'decisions/x.ts'), []);
  });

  it('aggregates modules over a path list and filters gated ones', () => {
    const mods = modulesForPaths(t.repo, ['bin/tool', 'src/core/a.ts', 'README.md']);
    assert.deepEqual(mods, ['core', 'cli', 'all']);
    assert.deepEqual(gatedModules(t.repo, mods), ['core']);
  });
});
