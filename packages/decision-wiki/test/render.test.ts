import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { contentHash, loadLedger } from '../src/core/ledger.ts';
import { lint } from '../src/core/lint.ts';
import { generate, parsePage, renderInjection, renderModulePage } from '../src/core/render.ts';
import { verifyContext } from '../grading/context.ts';
import { addRecord, makeRepo } from './helpers.ts';
import type { TempRepo } from './helpers.ts';

const NOW = new Date('2026-09-07T22:00:00Z');

describe('render', () => {
  let t: TempRepo;
  before(() => {
    t = makeRepo();
    addRecord(t, { id: 'D-0001', modules: ['core'], statement: 'Old way' });
    addRecord(t, { id: 'D-0002', modules: ['core', 'cli'], statement: 'Shared choice' });
    addRecord(t, { id: 'D-0003', modules: ['core'], supersedes: 'D-0001', statement: 'New way' });
    addRecord(t, { id: 'D-0004', modules: ['*'], statement: 'Global rule' });
  });
  after(() => t.cleanup());

  it('renders governing decisions, history, edges, and global blocks with matching hashes', () => {
    const ledger = loadLedger(t.repo);
    const { text } = renderModulePage(t.repo, ledger, 'core', null, NOW);
    const page = parsePage(text);
    assert.equal(page.frontmatter.module, 'core');
    assert.deepEqual(page.frontmatter.globs, ['src/core/**']);
    assert.equal(page.frontmatter.gate, true);
    const decisions = page.blocks.get('decisions') ?? '';
    const headings = (block: string) => [...block.matchAll(/^### \[(D-\d{4})\] (.+)$/gm)].map(([, id, statement]) => [id, statement]);
    assert.deepEqual(headings(decisions), [['D-0002', 'Shared choice'], ['D-0003', 'New way']]);
    const history = decisions.split('\n### History\n')[1];
    assert.deepEqual([...history.matchAll(/\[(D-\d{4})\]/g)].map(m => m[1]), ['D-0001', 'D-0003']);
    const edges = [...page.blocks.get('edges')!.matchAll(/\[(D-\d{4})\].*?\[\[(.*?)\]\]/g)].map(([, id, mod]) => [id, mod]);
    assert.deepEqual(edges, [['D-0002', 'cli']]);
    assert.deepEqual(headings(page.blocks.get('global')!), [['D-0004', 'Global rule']]);
    const hashes = page.frontmatter.generated_hashes as Record<string, string>;
    for (const name of ['decisions', 'edges', 'global']) {
      assert.equal(hashes[name], contentHash(page.blocks.get(name) ?? ''), `hash for ${name}`);
    }
  });

  it('generate is idempotent and preserves a curated preamble', () => {
    const first = generate(t.repo, NOW);
    assert.deepEqual(first.sort(), ['decisions/.index.json', 'docs/wiki/cli.md', 'docs/wiki/core.md', 'docs/wiki/index.md']);
    const snapshot = () =>
      Object.fromEntries(readdirSync(join(t.root, 'docs', 'wiki')).map((n) => [n, readFileSync(join(t.root, 'docs', 'wiki', n), 'utf8')]));
    const before = snapshot();
    const second = generate(t.repo, new Date('2030-01-01T00:00:00Z'));
    assert.deepEqual(second, []);
    assert.deepEqual(snapshot(), before);

    const corePath = join(t.root, 'docs', 'wiki', 'core.md');
    const edited = readFileSync(corePath, 'utf8').replace(/_No curated preamble yet[^\n]*\n/, 'Core exists because [D-0003]; see [[cli]].\n');
    writeFileSync(corePath, edited);
    assert.deepEqual(generate(t.repo, NOW), []);
    addRecord(t, { id: 'D-0005', modules: ['core'], statement: 'Another' });
    assert.deepEqual(generate(t.repo, new Date('2026-09-08T00:00:00Z')), ['docs/wiki/core.md', 'docs/wiki/index.md', 'decisions/.index.json']);
    const after = readFileSync(corePath, 'utf8');
    const page = parsePage(after);
    assert.equal(page.preamble, parsePage(edited).preamble);
    assert.equal(page.frontmatter.generated_at, '2026-09-08T00:00:00.000Z');
    assert.equal(lint(t.repo, true).failed, false);
  });

  it('generate preserves prose between and after generated blocks, and foreign frontmatter keys (H5)', () => {
    const corePath = join(t.root, 'docs', 'wiki', 'core.md');
    const original = readFileSync(corePath, 'utf8');
    const withProse = original
      .replace('---\nmodule: core', '---\nowner: platform-team\nmodule: core')
      .replace('<!-- END GENERATED: decisions -->\n', '<!-- END GENERATED: decisions -->\n\nBetween-block commentary on [D-0003].\n')
      .concat('\nTrailing notes after the last block; see [[cli]].\n');
    writeFileSync(corePath, withProse);
    assert.deepEqual(generate(t.repo, NOW), [], 'prose alone does not trigger a rewrite');
    assert.equal(readFileSync(corePath, 'utf8'), withProse);
    assert.deepEqual(lint(t.repo, true).findings, [], 'prose outside blocks is not a lint finding');

    addRecord(t, { id: 'D-0006', modules: ['core'], statement: 'Yet another' });
    generate(t.repo, new Date('2026-09-09T00:00:00Z'));
    const after = readFileSync(corePath, 'utf8');
    assert.equal(parsePage(after).frontmatter.owner, 'platform-team');
    const stripBlocks = (s: string) => s.replace(/<!-- BEGIN GENERATED: ([a-z]+) -->\n[\s\S]*?\n<!-- END GENERATED: \1 -->/g, '<BLOCK>').replace(/^generated_hashes:\n(?: {2}.*\n)+/m, '').replace(/^generated_at: .*\n/m, '');
    assert.equal(stripBlocks(after), stripBlocks(withProse), 'every byte outside blocks and owned frontmatter keys is unchanged');
    assert.deepEqual(lint(t.repo, true).findings, []);
  });

  it('generate appends a missing block at the end of the page (H5)', () => {
    const corePath = join(t.root, 'docs', 'wiki', 'core.md');
    const text = readFileSync(corePath, 'utf8');
    const without = text.replace(/\n<!-- BEGIN GENERATED: global -->\n[\s\S]*?\n<!-- END GENERATED: global -->\n/, '\n');
    writeFileSync(corePath, without);
    assert.deepEqual(generate(t.repo, NOW), ['docs/wiki/core.md']);
    const after = readFileSync(corePath, 'utf8');
    assert.deepEqual(parsePage(after).blockOrder, ['decisions', 'edges', 'global']);
    assert.ok(after.startsWith(without.trimEnd()));
    assert.deepEqual(lint(t.repo, true).findings, []);
  });

  it('index page has one row per module and counts', () => {
    const index = readFileSync(join(t.root, 'docs', 'wiki', 'index.md'), 'utf8');
    const rows = parsePage(index).blocks.get('index')!.split('\n').filter(l => l.startsWith('| [['))
      .map(row => row.split('|').slice(1, -1).map(v => v.trim()));
    assert.deepEqual(rows, [
      ['[[core]]', 'yes', '4', '`src/core/**`', 'core logic'],
      ['[[cli]]', 'no', '1', '`src/cli.ts`, `bin/**`', 'entrypoint'],
    ]);
  });

  it('keeps the curated preamble but derives governing decisions from the ledger', () => {
    const context = renderInjection(t.repo, loadLedger(t.repo), ['core'], NOW);
    const preamble = parsePage(readFileSync(join(t.root, 'docs/wiki/core.md'), 'utf8')).preamble.trim();
    assert.ok(context.includes(preamble));
    const ids = ['D-0002', 'D-0003', 'D-0004', 'D-0005', 'D-0006'];
    const source = loadLedger(t.repo);
    verifyContext(context, ids.map(id => {
      const r = source.byId.get(id)!;
      return { id, modules: r.modules, statement: r.sections.Statement, rationale: r.sections.Rationale, reversal: r.sections['Reversal conditions'] };
    }));
  });

  it('includes the complete text of every applicable record even with legacy budgets, stale pages and multiple modules', () => {
    const r = makeRepo({ ...t.repo.config.modules, other: { globs: ['other/**'] } },
      { budgets: { injectionBytes: 512, pageWholesaleBytes: 256 } });
    try {
      addRecord(r, { id: 'D-0001', statement: 'obsolete rule' });
      addRecord(r, { id: 'D-0002', modules: ['*'], statement: 'obsolete global' });
      addRecord(r, { id: 'D-0003', modules: ['other'], statement: 'unrelated rule' });
      generate(r.repo, NOW);
      const statement = 'Keep the first line.\nKeep the second line too.';
      const rationale = '理由 💬\n'.repeat(12000) + 'rationale tail';
      const reversal = 'When A changes,\n\n  * reconsider B\n  * re-check C';
      addRecord(r, { id: 'D-0004', modules: ['core', 'cli'], supersedes: 'D-0001', statement, rationale, reversal });
      addRecord(r, { id: 'D-0005', modules: ['*'], supersedes: 'D-0002', statement: 'New global', rationale: 'Global reason', reversal: 'Global reversal' });
      addRecord(r, { id: 'D-0006', modules: ['cli'], statement: 'Last module', rationale: 'Last reason', reversal: 'Last reversal' });
      const context = renderInjection(r.repo, loadLedger(r.repo), ['core', 'cli'], NOW);
      verifyContext(context, [
        { id: 'D-0004', modules: ['core', 'cli'], statement, rationale, reversal },
        { id: 'D-0005', modules: ['*'], statement: 'New global', rationale: 'Global reason', reversal: 'Global reversal' },
        { id: 'D-0006', modules: ['cli'], statement: 'Last module', rationale: 'Last reason', reversal: 'Last reversal' },
      ]);
    } finally {
      r.cleanup();
    }
  });
});
