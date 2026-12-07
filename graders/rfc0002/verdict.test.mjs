import assert from 'node:assert/strict';
import test from 'node:test';
import { gateVerdicts, checkFreshRuns, releasePassed } from './verdict.mjs';

const all = Object.fromEntries(
  ['revision', 'freshRuns', ...Object.values(gateVerdicts({})).flatMap(gate => gate.checks)]
    .map(name => [name, { status: 'pass' }]),
);

test('the complete set of passing gates releases the revision', () => {
  assert.equal(releasePassed(all), true);
});
test('each required check individually prevents release when missing, failed, blocked or unrun', () => {
  for (const name of Object.keys(all)) {
    const missing = { ...all };
    delete missing[name];
    assert.equal(releasePassed(missing), false, name);
    for (const status of ['fail', 'blocked', 'unrun', 'skipped', 'PASS']) {
      assert.equal(releasePassed({ ...all, [name]: { status } }), false, name + ' ' + status);
    }
  }
});
test('a known compatibility failure is visible even with missing demonstration evidence', () => {
  assert.equal(gateVerdicts({ build: { status: 'fail' } }).A1.verdict, 'fail');
});
test('gap, partial and live evidence must use fresh workspaces and run IDs', () => {
  const runs = [
    { workspaceId: 'one', runId: 'after-post' },
    { workspaceId: 'two', runId: 'after-ack' },
  ];
  const live = { workspaceId: 'live', runId: 'playground' };
  const gap = { workspaceId: 'gap', runId: 'history-gap' };
  checkFreshRuns({ runs }, live, gap);
  for (const key of ['workspaceId', 'runId']) {
    assert.throws(() => checkFreshRuns({ runs }, { ...live, [key]: runs[0][key] }, gap));
    assert.throws(() => checkFreshRuns({ runs }, { ...live, [key]: '' }, gap));
  }
});
