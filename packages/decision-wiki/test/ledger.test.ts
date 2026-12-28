import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { LedgerError, allocateId, contentHash, formatRecord, loadLedger, parseRecord, readIndex, writeDecision } from '../src/core/ledger.ts';
import { addRecord, makeRepo, recordText } from './helpers.ts';
import type { TempRepo } from './helpers.ts';

describe('ledger', () => {
  let t: TempRepo;
  before(() => {
    t = makeRepo();
  });
  after(() => t.cleanup());

  it('parses a record and round-trips through formatRecord', () => {
    const raw = [
      '---',
      'id: D-0003',
      'date: 2026-09-07T22:10:00Z',
      'modules: [core, cli]',
      'supersedes: D-0001',
      'provisional: true',
      'session: abc-123',
      'files: [src/core/ledger.ts, src/cli.ts]',
      '---',
      '## Statement',
      'One sentence.',
      '## Rationale',
      'Why.',
      '## Alternatives',
      'What else.',
      '## Evidence',
      '',
      '## Reversal conditions',
      'When.',
      '',
    ].join('\n');
    const rec = parseRecord(raw, 'decisions/D-0003.md');
    assert.equal(rec.id, 'D-0003');
    assert.deepEqual(rec.modules, ['core', 'cli']);
    assert.equal(rec.supersedes, 'D-0001');
    assert.equal(rec.provisional, true);
    assert.equal(rec.session, 'abc-123');
    assert.deepEqual(rec.files, ['src/core/ledger.ts', 'src/cli.ts']);
    assert.equal(rec.sections.Statement, 'One sentence.');
    assert.equal(rec.sections.Evidence, '');
    assert.equal(rec.sections['Reversal conditions'], 'When.');

    const again = parseRecord(formatRecord(rec), rec.path);
    assert.deepEqual({ ...again, raw: '' }, { ...rec, raw: '' });
  });

  it('accepts the global module "*" and rejects it mixed with names', () => {
    const ok = parseRecord(recordText({ id: 'D-0001', modules: ['*'] }), 'x');
    assert.deepEqual(ok.modules, ['*']);
    assert.throws(() => parseRecord(recordText({ id: 'D-0001', modules: ['*', 'core'] }), 'x'), LedgerError);
  });

  it('requires Statement and Rationale', () => {
    assert.throws(() => parseRecord(recordText({ id: 'D-0001', statement: '' }), 'x'), LedgerError);
    assert.throws(() => parseRecord(recordText({ id: 'D-0001', rationale: '' }), 'x'), LedgerError);
  });

  it('allocates ids as max existing plus one', () => {
    assert.equal(allocateId(loadLedger(t.repo)), 'D-0001');
    addRecord(t, { id: 'D-0002' });
    addRecord(t, { id: 'D-0007' });
    assert.equal(allocateId(loadLedger(t.repo)), 'D-0008');
  });

  it('computes the governing set from supersedes', () => {
    addRecord(t, { id: 'D-0008', supersedes: 'D-0002' });
    const ledger = loadLedger(t.repo);
    assert.equal(ledger.supersededBy.get('D-0002'), 'D-0008');
    assert.equal(ledger.supersededBy.has('D-0007'), false);
  });

  it('writeDecision appends a record, stamps the index, and validates supersedes', () => {
    const now = new Date('2026-09-07T23:00:00Z');
    const rec = writeDecision(t.repo, { statement: 'Use X', rationale: 'Because', modules: ['core'], files: ['src/core/a.ts'] }, now);
    assert.equal(rec.id, 'D-0009');
    assert.equal(rec.date, '2026-09-07T23:00:00.000Z');
    const raw = readFileSync(join(t.root, 'decisions', 'D-0009.md'), 'utf8');
    assert.equal(readIndex(t.repo)['D-0009'], contentHash(raw));
    assert.deepEqual(parseRecord(raw, 'D-0009.md').files, ['src/core/a.ts']);

    assert.throws(() => writeDecision(t.repo, { statement: 's', rationale: 'r', modules: ['core'], supersedes: 'D-9999' }, now), LedgerError);
    assert.throws(() => writeDecision(t.repo, { statement: 's', rationale: 'r', modules: ['core'], supersedes: 'D-0002' }, now), LedgerError);
    assert.throws(() => writeDecision(t.repo, { statement: 's', rationale: 'r', modules: ['nope'] }, now), LedgerError);
    assert.throws(() => writeDecision(t.repo, { statement: 's', rationale: 'r', modules: [] }, now), LedgerError);
  });
});
