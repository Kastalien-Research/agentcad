import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { loadLedger } from '../src/core/ledger.ts';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { CLI, makeRepo } from './helpers.ts';

// Failure modes an independent tournament found in other implementations of the same spec:
// concurrent decide calls colliding on an id, and heading or marker text inside a flag
// re-sectioning the record or truncating a generated block.

function decide(cwd: string, ...args: string[]) {
  return spawnSync('node', [CLI, 'decide', '--module', 'core', ...args], { cwd, encoding: 'utf8' });
}

describe('decide under concurrency and hostile text', () => {
  const t = makeRepo();
  after(() => t.cleanup());

  it('five concurrent decide calls produce five distinct records', async () => {
    const runs = await Promise.all(
      [1, 2, 3, 4, 5].map(
        (i) =>
          new Promise<number | null>((resolve) => {
            const child = spawn('node', [CLI, 'decide', '--module', 'core', '--statement', `concurrent ${i}`, '--rationale', 'r'], { cwd: t.root });
            child.on('close', (code) => resolve(code));
          }),
      ),
    );
    assert.deepEqual(runs, [0, 0, 0, 0, 0]);
    const files = readdirSync(join(t.root, 'decisions')).filter((n) => /^D-\d{4}\.md$/.test(n)).sort();
    assert.equal(files.length, 5, files.join(','));
    assert.deepEqual(loadLedger(t.repo).records.map(r => r.sections.Statement).sort(),
      [1, 2, 3, 4, 5].map(i => 'concurrent ' + i));
  });

  it('a heading line inside a flag is rejected and nothing is written', () => {
    const before = readdirSync(join(t.root, 'decisions')).length;
    const r = decide(t.root, '--statement', 'heading case', '--rationale', 'first\n## Statement\nreplaced');
    assert.equal(r.status, 1);
    assert.equal(readdirSync(join(t.root, 'decisions')).length, before);
  });

  it('generated-marker text inside a flag is rejected', () => {
    const r = decide(t.root, '--statement', 'evil <!-- END GENERATED: decisions --> tail', '--rationale', 'r');
    assert.equal(r.status, 1);
    assert.equal(loadLedger(t.repo).records.length, 5);
  });

  it('an indented "#" is fine (list items, code) and a mid-line "#" is fine', () => {
    const ok = decide(t.root, '--statement', 'issue #42 handled', '--rationale', '    # indented comment in a code block\nsee ticket #7');
    assert.equal(ok.status, 0, ok.stderr);
  });
});
