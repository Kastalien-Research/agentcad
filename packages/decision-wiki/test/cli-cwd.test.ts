import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { loadLedger } from '../src/core/ledger.ts';
import { existsSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CLI, makeRepo } from './helpers.ts';

// The skills invoke the CLI with -C "${CLAUDE_PROJECT_DIR}" so a record lands in the project even
// when the shell's cwd is somewhere else (observed once in a headless session: a decide call ran
// with cwd in a different repo and appended to that repo's ledger).
describe('-C <dir> global option', () => {
  const t = makeRepo();
  const elsewhere = mkdtempSync(join(tmpdir(), 'decision-wiki-elsewhere-'));
  after(() => t.cleanup());

  it('decide -C <repo> from another cwd writes into <repo>', () => {
    const r = spawnSync('node', [CLI, '-C', t.root, 'decide', '--statement', 'via -C', '--rationale', 'r', '--module', 'core'], {
      cwd: elsewhere,
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(join(t.root, 'decisions', 'D-0001.md')), 'record missing in target repo');
    assert.ok(!existsSync(join(elsewhere, 'decisions')), 'record leaked into the shell cwd');
    assert.equal(loadLedger(t.repo).byId.get('D-0001')!.sections.Statement, 'via -C');
  });

  it('lint and generate honour -C', () => {
    const g = spawnSync('node', [CLI, '-C', t.root, 'generate'], { cwd: elsewhere, encoding: 'utf8' });
    assert.equal(g.status, 0, g.stderr);
    const l = spawnSync('node', [CLI, '-C', t.root, 'lint'], { cwd: elsewhere, encoding: 'utf8' });
    assert.equal(l.status, 0, l.stdout + l.stderr);
  });

  it('-C without a directory or with a bad one is a usage error', () => {
    const none = spawnSync('node', [CLI, '-C'], { cwd: elsewhere, encoding: 'utf8' });
    assert.equal(none.status, 2);
    const bad = spawnSync('node', [CLI, '-C', join(elsewhere, 'nope'), 'lint'], { cwd: elsewhere, encoding: 'utf8' });
    assert.equal(bad.status, 2);
  });
});
