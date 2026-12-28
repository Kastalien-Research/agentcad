import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { contentHash, loadContextLedger, readIndex, writeDecision } from '../src/core/ledger.ts';
import { generate, parsePage } from '../src/core/render.ts';
import { CLI, makeRepo, seed } from './helpers.ts';

const decision = { modules: ['core'], statement: 'New decision', rationale: 'Evidence. '.repeat(14000).trim(),
  reversal: 'Revisit if evidence changes.', supersedes: 'D-0001' };

test('one competing supersession wins while independent CLI appends survive', async t => {
  const f = makeRepo();
  t.after(f.cleanup);
  seed(f, [{ id: 'D-0001' }]);
  const predecessor = fs.readFileSync(join(f.repo.decisionsDir, 'D-0001.md'));
  f.write('why', decision.rationale);
  const invoke = (label: string, replace: boolean) => promisify(execFile)(process.execPath, [
    CLI, 'decide', '--module', 'core', '--statement', label, '--rationale', '@why',
    '--reversal', decision.reversal, ...(replace ? ['--supersedes', 'D-0001'] : []),
  ], { cwd: f.root, timeout: 15000 });
  const results = await Promise.allSettled([invoke('a', true), invoke('b', true), invoke('c', false), invoke('d', false)]);
  assert.equal(results.slice(0, 2).filter(r => r.status === 'fulfilled').length, 1);
  for (const r of results.slice(0, 2)) if (r.status === 'rejected') assert.match(r.reason.stderr, /already superseded/);
  assert(results.slice(2).every(r => r.status === 'fulfilled'));
  const ledger = loadContextLedger(f.repo);
  const winner = ledger.byId.get(ledger.supersededBy.get('D-0001')!)!;
  assert.equal(winner.sections.Statement, results[0].status === 'fulfilled' ? 'a' : 'b');
  assert.equal(winner.sections.Rationale, decision.rationale);
  assert.equal(winner.sections['Reversal conditions'], decision.reversal);
  assert.deepEqual(fs.readFileSync(join(f.repo.decisionsDir, 'D-0001.md')), predecessor);
  assert.equal(ledger.records.length, 4);
  assert.deepEqual(readIndex(f.repo), Object.fromEntries(ledger.records.map(r => [r.id, contentHash(r.raw)])));
  assert.deepEqual(generate(f.repo), [], 'the final pages already reflect every successful append');
});

test('a reader at the halfway point of each write sees only complete published files', t => {
  const f = makeRepo();
  t.after(f.cleanup);
  seed(f, [{ id: 'D-0001' }]);
  const read = (rel: string) => fs.readFileSync(join(f.root, rel), 'utf8');
  const before = read('decisions/D-0001.md');
  const original = fs.writeFileSync;
  const checks = new Set<string>();
  // Split the actual writes. Taking observations here makes the partial write
  // deterministic even on a fast disk, without any timing assumptions.
  const stub = t.mock.method(fs, 'writeFileSync', (target: fs.PathOrFileDescriptor, body: string,
    options?: fs.WriteFileOptions) => {
    if (!body) return original(target, body, options);
    const half = Math.floor(body.length / 2);
    original(target, body.slice(0, half), options);
    const ledger = loadContextLedger(f.repo);
    assert.equal(read('decisions/D-0001.md'), before);
    const saved = ledger.byId.get('D-0002');
    if (body.startsWith('---\nid:')) {
      checks.add('decision');
      assert.equal(saved, undefined);
    } else {
      assert.equal(saved?.sections.Rationale, decision.rationale);
      assert.equal(saved?.sections['Reversal conditions'], decision.reversal);
      checks.add(body.startsWith('{') ? 'hashes' : 'page');
    }
    const hashes = JSON.parse(read('decisions/.index.json'));
    assert.equal(hashes['D-0001'], contentHash(before));
    assert(parsePage(read('docs/wiki/core.md')).blocks.has('global'));
    assert(parsePage(read('docs/wiki/index.md')).blocks.has('index'));
    original(target, body.slice(half), { flag: 'a' });
  });
  syncBuiltinESMExports();
  try {
    writeDecision(f.repo, decision, new Date());
    generate(f.repo);
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(checks, new Set(['decision', 'hashes', 'page']));
  assert.deepEqual(generate(f.repo), []);
});

test('the next writer can claim a ledger after abrupt process exit', t => {
  const f = makeRepo();
  t.after(f.cleanup);
  seed(f, [{ id: 'D-0001' }]);
  const core = new URL('../index.ts', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { loadRepoAt, withLedgerWrite } from ${JSON.stringify(core)};
    withLedgerWrite(loadRepoAt(process.cwd()), () => process.exit(23))`], { cwd: f.root, timeout: 10000 });
  assert.equal(child.status, 23);
  assert.equal(writeDecision(f.repo, decision, new Date()).id, 'D-0002');
  assert.deepEqual(fs.readdirSync(f.repo.decisionsDir).sort(), ['.index.json', 'D-0001.md', 'D-0002.md']);
});

test('a damaged index or missing predecessor cannot be silently replaced', t => {
  const f = makeRepo();
  t.after(f.cleanup);
  seed(f, [{ id: 'D-0001' }]);
  const file = join(f.repo.decisionsDir, '.index.json');
  const old = fs.readFileSync(file);
  f.write('decisions/.index.json', '{');
  assert.throws(() => writeDecision(f.repo, decision, new Date()), /decision index/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{');
  fs.writeFileSync(file, old);
  fs.unlinkSync(join(f.repo.decisionsDir, 'D-0001.md'));
  assert.throws(() => writeDecision(f.repo, { ...decision, supersedes: undefined }, new Date()), /Missing decision/);
  assert.deepEqual(fs.readFileSync(file), old);
});
