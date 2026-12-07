import assert from 'node:assert/strict';
import {test} from 'node:test';
import {checkConfig, checkBundle} from './oracle/verify-worker.mjs';

test('rejects a different journal implementation at either side of the candidate build', () => {
  const reference = Buffer.from('return storedJournal;');
  const different = Buffer.from('return reportedJournal;');
  for (const side of ['Committed candidate', 'Built candidate']) {
    assert.throws(() => checkBundle(reference, different, side), new RegExp(side + ' deployed worker bytes differ'));
    checkBundle(reference, Buffer.from(reference), side);
  }
});

test('requires approved deployment entry and metadata before invoking the bundler', () => {
  const approved = {main:'src/celld/worker/workspace-cell.ts', name:'team-hub-workspace-cells'};
  assert.throws(() => checkConfig(approved, {...approved,main:'src/celld/other.ts'}), /Deployment config differs/);
  assert.throws(() => checkConfig(approved, {...approved,name:'other-worker'}), /Deployment config differs/);
  checkConfig(approved, {...approved});
});
