import { describe, expect, it } from 'vitest';
import { resultPage, type HubPage } from '../result-page.js';
import { query } from '../domain/queries.js';
import { buildCommand, createTestCell } from './helpers.js';

describe('record-safe Hub reads', () => {
  it.each([
    ['read_channel', 'messages', 'id'],
    ['list_problems', 'problems', 'id'],
    ['list_impacts', 'impacts', 'impactId'],
    ['read_workspace_events', 'events', 'sequence'],
  ])('pages %s with a complete last record, preserving order through giant rows', (op, collection, key) => {
    const all = Array.from({ length: 35 }, (_, i) => ({
      [key]: key === 'sequence' ? i + 1 : 'row-' + i,
      body: i === 16 ? '🌳"\\\n'.repeat(20_000) : 'part'.repeat(503),
    }));
    let rows = all;
    let args: HubPage = {};
    const found: unknown[] = [];
    let parts = '';
    for (let limit = 0; limit < 100; limit++) {
      const result = { [collection]: rows, count: rows.length, coordination: { backend: 'celld', revision: 61 } };
      const page = JSON.parse(JSON.stringify(resultPage(op, args, result)));
      expect(JSON.stringify(page).length).toBeLessThan(24_000);
      if (page.fragment) {
        expect(page.fragment.offset).toBe(parts.length);
        expect(page.fragment.json.isWellFormed()).toBe(true);
        parts += page.fragment.json;
        if (!page.next?.fragment) {
          found.push(JSON.parse(parts));
          parts = '';
        }
      } else {
        expect(page[collection]).toHaveLength(page.count);
        found.push(...page[collection]);
      }
      if (!page.next) break;
      args = page.next;
      rows = all.slice(found.length);
    }
    expect(found).toEqual(all);
  });

  it('refuses to splice fragments after a concurrent update or disappearance', () => {
    const huge = { id: 'task', output: 'X'.repeat(30_000) };
    const first = resultPage('list_problems', {}, { problems: [huge] });
    for (const problems of [[], [{ id: 'task', output: 'changed' }]]) {
      expect(() => resultPage('list_problems', first.next as HubPage, { problems }))
        .toThrow(/REVISION_CONFLICT/);
    }
  });

  it('locates the cursor even when the previous impact is no longer pending', () => {
    const cell = createTestCell();
    const run = (operation: string, actorId: string, payload: Record<string, any>) =>
      cell.accept(buildCommand({ operation, actorId, payload, context: { teamRunId: 'example' } })).result;
    run('create_workspace', 'a', { name: 'Shop', description: 'checkout' });
    run('join_workspace', 'b', {});
    const { id: problemId } = run('create_problem', 'b', { title: 'Read', description: 'contract' }).problem as { id: string };
    run('declare_work_intent', 'b', { problemId, contractRefs: ['pricing'], leaseUntil: '2099-01-01T00:00:00Z' });
    const [first, second] = [0, 1].map(i => (run('record_work_change', 'a',
      { kind: 'contract', summary: 'price ' + i, contractRefs: ['pricing'], severity: 'advisory' }).impactIds as string[])[0]!);
    run('acknowledge_impact', 'b', { impactId: first, disposition: 'accepted' });
    const pending = query(cell.state(), 'list_impacts', 'b', { after: first, status: 'pending', sourceAgentId: 'a' });
    expect(pending).toMatchObject({ ok: true, result: { count: 1, impacts: [{ impactId: second }] } });
    expect(query(cell.state(), 'list_impacts', 'b', { impactId: first, targetAgentId: 'a' }))
      .toMatchObject({ ok: true, result: { count: 0 } });
    expect(query(cell.state(), 'list_impacts', 'b', { after: 'unknown' })).toMatchObject({ ok: false });
  });
});
