import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { loadContextLedger, readIndex } from '../src/core/ledger.ts';
import { CLI, makeRepo, seed } from './helpers.ts';

const args = [CLI, 'decide', '--module', 'core', '--statement', 'New choice', '--rationale', 'Complete reason.',
  '--reversal', 'Full reversal.', '--supersedes', 'D-0001'];

// Split a real CLI file write in the child only. Read the public names from the
// parent at exactly the point a writer using exclusive create would expose a prefix.
const pause = `
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  const original = fs.writeFileSync;
  fs.writeFileSync = (file, body, ...options) => {
    const kind = typeof body === 'string' && (body.startsWith('---\\nid: D-0002') ? 'decision'
      : body.includes('"D-0002":') ? 'index' : body.includes('New choice') ? 'page' : '');
    if (kind !== process.env.PAUSE) return original(file, body, ...options);
    const at = Math.floor(body.length/2);
    original(file, body.slice(0, at), ...options);
    original('paused', kind);
    const until = Date.now() + 8000;
    while (!fs.existsSync('release')) {
      if (Date.now() > until) throw Error('missing test release');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
    fs.appendFileSync(file, body.slice(at));
  };
  syncBuiltinESMExports();
`;

for (const kind of ['decision', 'index', 'page', 'interrupted']) {
  test('readers never observe a partial publication at ' + kind, async t => {
    const f = makeRepo();
    t.after(() => f.cleanup());
    seed(f, [{ id: 'D-0001' }]);
    const cwd = f.root;
    const first = join(cwd, 'decisions/D-0001.md');
    const successor = join(cwd, 'decisions/D-0002.md');
    const original = readFileSync(first);
    const page = join(cwd, 'docs/wiki/core.md');
    const before = readFileSync(page);
    const preloader = join(cwd, 'pause.mjs');
    writeFileSync(preloader, pause);
    const child = spawn(process.execPath, ['--import', preloader, ...args], {
      cwd, env: { PATH: process.env.PATH, PAUSE: kind === 'interrupted' ? 'decision' : kind },
    });
    const done = once(child, 'close');
    let errors = '';
    child.stderr.on('data', data => { errors += data; });
    try {
      const until = Date.now() + 6000;
      while (!existsSync(join(cwd, 'paused')) && child.exitCode === null && Date.now() < until) await delay(10);
      assert.ok(existsSync(join(cwd, 'paused')), errors || 'the writer never reached the expected write');
      const committed = kind === 'index' || kind === 'page';
      assert.deepEqual(readFileSync(first), original);
      assert.equal(existsSync(successor), committed);
      const snapshot = loadContextLedger(f.repo);
      assert.equal(snapshot.records.length, committed ? 2 : 1);
      assert.equal(Object.keys(readIndex(f.repo)).length, kind === 'page' ? 2 : 1);
      assert.deepEqual(readFileSync(page), before);
      if (committed) assert.equal(snapshot.byId.get('D-0002')!.sections['Reversal conditions'], 'Full reversal.');
    } finally {
      if (kind === 'interrupted') child.kill('SIGKILL');
      else writeFileSync(join(cwd, 'release'), '');
      await done;
    }
    if (kind === 'interrupted') {
      assert.equal(child.signalCode, 'SIGKILL');
      assert.equal(existsSync(successor), false);
      const retry = spawnSync(process.execPath, args, { cwd, encoding: 'utf8' });
      assert.equal(retry.status, 0, retry.stderr);
    } else assert.equal(child.exitCode, 0, errors);
    assert.deepEqual(readFileSync(first), original);
    assert.equal(loadContextLedger(f.repo).supersededBy.get('D-0001'), 'D-0002');
    assert.deepEqual(Object.keys(readIndex(f.repo)), ['D-0001', 'D-0002']);
    assert.match(readFileSync(page, 'utf8'), /Full reversal\./);
  });
}

test('missing indexed decisions and unreadable indexes cannot silently allow another append', t => {
  const f = makeRepo();
  t.after(() => f.cleanup());
  seed(f, [{ id: 'D-0001' }, { id: 'D-0002' }]);
  unlinkSync(join(f.root, 'decisions/D-0002.md'));
  for (const expected of [/Missing decision D-0002/, /Unreadable Decision Wiki index/]) {
    const out = spawnSync(process.execPath, args, { cwd: f.root, encoding: 'utf8' });
    assert.equal(out.status, 1);
    assert.match(out.stderr, expected);
    assert.deepEqual(readdirSync(f.repo.decisionsDir).filter(name => name.endsWith('.md')), ['D-0001.md']);
    f.write('decisions/.index.json', '{');
  }
});
