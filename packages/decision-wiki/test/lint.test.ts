import assert from 'node:assert/strict';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { lint } from '../src/core/lint.ts';
import { generate } from '../src/core/render.ts';
import { addRecord, makeRepo, recordText, seed } from './helpers.ts';
import type { TempRepo } from './helpers.ts';

function rules(t: TempRepo, strict = false): string[] {
  return lint(t.repo, strict).findings.map((f) => `${f.severity}:${f.rule}`);
}

function withRepo(fn: (t: TempRepo) => void, modules?: Record<string, unknown>): void {
  const t = makeRepo(modules);
  try {
    seed(t, [
      { id: 'D-0001', modules: ['core'] },
      { id: 'D-0002', modules: ['cli'] },
    ]);
    fn(t);
  } finally {
    t.cleanup();
  }
}

function setPreamble(t: TempRepo, module: string, preamble: string): void {
  const p = join(t.root, 'docs', 'wiki', `${module}.md`);
  writeFileSync(p, readFileSync(p, 'utf8').replace(/_No curated preamble yet[^\n]*\n/, preamble));
}

describe('lint', () => {
  it('passes on a freshly generated repo', () =>
    withRepo((t) => {
      const r = lint(t.repo, true);
      assert.deepEqual(r.findings, []);
      assert.equal(r.failed, false);
    }));

  it('error: generated block hash mismatch', () =>
    withRepo((t) => {
      const p = join(t.root, 'docs', 'wiki', 'core.md');
      writeFileSync(p, readFileSync(p, 'utf8').replace('## Decisions', '## Decisions (edited by hand)'));
      assert.deepEqual(rules(t), ['error:block-hash']);
      assert.equal(lint(t.repo).failed, true);
    }));

  it('error: [[module]] link to a module not in config', () =>
    withRepo((t) => {
      setPreamble(t, 'core', 'See [[ghost]] for details.\n');
      assert.deepEqual(rules(t), ['error:link-unknown']);
    }));

  it('error: [D-NNNN] citation to an unknown id', () =>
    withRepo((t) => {
      setPreamble(t, 'core', 'Chosen in [D-0099].\n');
      assert.deepEqual(rules(t), ['error:cite-unknown']);
    }));

  it('error: ledger record content hash differs from index', () =>
    withRepo((t) => {
      const p = join(t.root, 'decisions', 'D-0001.md');
      writeFileSync(p, readFileSync(p, 'utf8').replace('Because.', 'Because it was edited.'));
      assert.deepEqual(rules(t), ['error:ledger-index']);
      // generate does not launder the edit: the index keeps the original hash
      generate(t.repo);
      assert.deepEqual(rules(t), ['error:ledger-index']);
    }));

  it('error: record missing from index', () =>
    withRepo((t) => {
      addRecord(t, { id: 'D-0003', modules: ['core'] });
      assert.deepEqual(rules(t), ['error:ledger-index']);
    }));

  it('error: supersedes target unknown', () =>
    withRepo((t) => {
      addRecord(t, { id: 'D-0003', modules: ['core'], supersedes: 'D-0042' });
      generate(t.repo);
      const r = rules(t);
      assert.ok(r.includes('error:supersedes-unknown'), r.join(','));
      // the rendered page also cites the missing id, which is reported on its own
      assert.ok(r.includes('error:cite-unknown'), r.join(','));
    }));

  it('orphaned page fails lint until the file is removed', () =>
    withRepo((t) => {
      t.write('docs/wiki/legacy.md', '---\nmodule: legacy\n---\nold page\n');
      const r = lint(t.repo);
      const orphan = r.findings.find((f) => f.rule === 'page-orphan');
      assert.ok(orphan, r.findings.map((f) => f.rule).join(','));
      assert.equal(lint(t.repo).failed, true);
      unlinkSync(join(t.root, 'docs', 'wiki', 'legacy.md'));
      assert.equal(lint(t.repo).failed, false);
    }));

  it('reports all concurrent defects, including warnings', () =>
    withRepo((t) => {
      setPreamble(t, 'core', 'See [[ghost]] and [D-0099]. <!-- BEGIN GENERATED: x -->\nWe decided this.\n');
      addRecord(t, { id: 'D-0003', modules: ['removed-module'], supersedes: 'D-0042' });
      unlinkSync(join(t.root, 'docs', 'wiki', 'cli.md'));
      const p = join(t.root, 'decisions', 'D-0001.md');
      writeFileSync(p, readFileSync(p, 'utf8').replace('Because.', 'Edited.'));
      const findings = lint(t.repo).findings;
      const seen = new Set(findings.map((f) => f.rule));
      for (const rule of ['link-unknown', 'cite-unknown', 'marker-in-preamble', 'supersedes-unknown', 'unmapped-decision', 'page-missing', 'ledger-index', 'uncited-assertion']) {
        assert.ok(seen.has(rule), `expected ${rule} in ${[...seen].join(',')}`);
      }
    }));

  it('error: module in config with no page', () =>
    withRepo((t) => {
      unlinkSync(join(t.root, 'docs', 'wiki', 'cli.md'));
      assert.deepEqual(rules(t), ['error:page-missing']);
    }));

  it('error: marker text inside the preamble', () =>
    withRepo((t) => {
      setPreamble(t, 'core', 'Do not write <!-- BEGIN GENERATED: anything --> in prose.\n');
      assert.deepEqual(rules(t), ['error:marker-in-preamble']);
    }));

  it('error: unparsable ledger record', () =>
    withRepo((t) => {
      t.write('decisions/D-0003.md', recordText({ id: 'D-0003' }).replace('id: D-0003', 'id: bogus'));
      assert.ok(rules(t).includes('error:ledger-parse'));
    }));

  it('warning (error under --strict): decision mapped to no module', () =>
    withRepo((t) => {
      addRecord(t, { id: 'D-0003', modules: ['removed-module'] });
      generate(t.repo);
      assert.deepEqual(rules(t), ['warning:unmapped-decision']);
      assert.equal(lint(t.repo, false).failed, false);
      assert.equal(lint(t.repo, true).failed, true);
    }));

  it('warning (error under --strict): gated module with zero decisions', () => {
    const t = makeRepo({ core: { globs: ['src/**'], why: 'c', gate: true } });
    try {
      generate(t.repo);
      assert.deepEqual(rules(t), ['warning:gated-empty']);
      assert.equal(lint(t.repo, false).failed, false);
      assert.equal(lint(t.repo, true).failed, true);
    } finally {
      t.cleanup();
    }
  });

  it('warning only: uncited assertion in the preamble stays a warning under --strict', () =>
    withRepo((t) => {
      setPreamble(t, 'core', 'We decided to keep it simple.\nAlways cite: this one does [D-0001].\nNever skip lint.\nMust be fast.\n');
      const r = lint(t.repo, true);
      assert.deepEqual(
        r.findings.map((f) => f.rule),
        ['uncited-assertion', 'uncited-assertion', 'uncited-assertion'],
      );
      assert.equal(r.failed, false);
    }));
});
