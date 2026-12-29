import { describe, expect, it } from 'vitest';
import { buildCommand, createTestCell } from '../src/celld/__tests__/helpers.ts';
import { apply } from '../src/celld/domain/reducer.ts';
import { appendPage, handoffSteps, mapAgents, newActivity, observe, project } from './public/model.mjs';
import { drawMap, layout } from './public/map.mjs';
import { sidebar } from './public/panels.mjs';
import { board, searchResults, timeline } from './public/views.mjs';
import { example } from './public/example.mjs';

const snapshot = {
  workspace: { id: 'ws-1', name: 'Observer' },
  agents: [
    { agentId: 'a', name: 'Alpha' },
    { agentId: 'b', name: 'Beta' },
  ],
  problems: [],
  channels: [],
};

function handoff() {
  const cell = createTestCell();
  const journal = [];
  function send(operation, actorId, payload) {
    const command = buildCommand({ operation, actorId, payload, context: { teamRunId: 'run' } });
    const { result, events } = cell.accept(command);
    for (const event of events)
      journal.push({
        ...event,
        sequence: journal.length + 1,
        eventId: 'ev-' + journal.length,
        workspaceId: 'ws-1',
        actor: { agentId: actorId },
        occurredAt: command.issuedAt,
      });
    return result;
  }
  send('create_workspace', 'a', { name: 'Observer', description: 'Test' });
  send('join_workspace', 'b', {});
  const problemId = send('create_problem', 'a', { title: 'Adapter', description: 'API' }).problem.id;
  send('claim_problem', 'b', { problemId });
  send('declare_work_intent', 'b', { problemId, contractRefs: ['method'], leaseUntil: '2099-01-01T00:00:00Z' });
  const { impactIds } = send('record_work_change', 'a', {
    kind: 'schema',
    summary: 'New ID',
    severity: 'blocking',
    contractRefs: ['method'],
  });
  send('post_message', 'b', { problemId, content: 'Updated' });
  send('acknowledge_impact', 'b', { impactId: impactIds[0], disposition: 'accepted', note: 'Accepted' });
  send('update_problem', 'b', {
    problemId,
    status: 'resolved',
    resolution: 'Done',
    output: { checked: true },
    intentGeneration: 1,
  });
  return { journal, problemId, impactId: impactIds[0], send };
}

describe('workspace visualization', () => {
  it('shows a later impact on a resolved task without marking it in progress again', () => {
    const { journal, problemId, send } = handoff();
    const { impactIds } = send('record_work_change', 'a', {
      kind: 'contract',
      summary: 'Another change',
      severity: 'advisory',
      contractRefs: ['method'],
    });
    const model = project(snapshot, journal);
    expect(model.tasks.get(problemId).status).toEqual('resolved');
    expect(model.agents.get('b').tasks).toHaveLength(0);
    expect(model.agents.get('b').incoming).toHaveLength(1);
    expect(drawMap(model, 'overview')).toContain('Resolved · Adapter');
    const detail = sidebar(model, { journal, stack: [{ kind: 'impact', id: impactIds[0] }] });
    expect(detail).toContain('Affected task · Resolved');
    expect(detail).toContain('Matched scope · Beta');
    expect(detail).toContain('Contract · method');
  });

  it('distinguishes shared display names and animates all recipients of a single change', () => {
    const { snapshot, journal } = example();
    snapshot.agents[0].name = snapshot.agents[1].name = 'Codex';
    const rows = journal.slice(0, 23);
    const also = structuredClone(rows.at(-1));
    also.eventId = 'extra';
    also.sequence++;
    Object.assign(also.data.impact, { impactId: 'other', targetAgentId: 'Checkout', targetProblemId: 'task-2' });
    const before = project(snapshot, rows.slice(0, 21));
    const after = project(snapshot, [...rows, also]);
    expect(after.roster.slice(0, 2).map((a) => a.name)).toEqual(['Codex · 01', 'Codex · 02']);
    const pulse = newActivity(before.events, after.events);
    expect(newActivity(after.events, after.events)).toEqual([]);
    const map = drawMap(after, 'overview', [], pulse);
    expect(map.match(/keyPoints="0;1"/g)).toHaveLength(1);
    expect(map.match(/keyPoints="1;0"/g)).toHaveLength(2);
  });

  it('matches the real cell reducer at every step, without leaking later members, outcomes or acknowledgments', () => {
    const { journal, problemId, impactId } = handoff();
    const saved = structuredClone(journal);
    let state = null;
    for (const row of journal) {
      state = apply(state, row);
      const model = project(snapshot, journal.slice(0, row.sequence));
      expect(model.roster.map((a) => a.id)).toEqual(Object.keys(state.members));
      expect([...model.impacts.values()]).toEqual(Object.values(state.impacts));
      expect([...model.intents.values()]).toEqual(Object.values(state.intents));
      expect([...model.changes.values()]).toEqual(Object.values(state.changes));
      const task = model.tasks.get(problemId);
      if (state.problems[problemId]) {
        const { messages, impacts, blockers, ...record } = task;
        expect(record).toEqual(state.problems[problemId]);
        expect(messages).toEqual(state.channels[problemId]);
        expect(impacts).toEqual(Object.values(state.impacts));
        expect(blockers).toEqual([]);
      }
      const last = model.events.at(-1);
      if (row.type === 'impact_detected')
        expect(last).toMatchObject({ agentId: 'a', otherId: 'b', taskId: problemId });
      if (row.type === 'message_posted') expect(model.agents.get('b').incoming[0].impactId).toBe(impactId);
      if (row.type === 'impact_acknowledged') {
        expect(last).toMatchObject({ agentId: 'b', otherId: 'a', taskId: problemId });
        expect(model.agents.get('b').incoming).toHaveLength(0);
      }
    }
    const end = project(snapshot, journal);
    expect(end.current).toHaveLength(0);
    expect(handoffSteps(end.events, end.impacts.get(impactId)).map((e) => e.type)).toEqual([
      'work_change_recorded',
      'impact_detected',
      'message_posted',
      'impact_acknowledged',
    ]);
    expect(journal).toEqual(saved);
  });

  it('appends only contiguous journal pages for the selected workspace', () => {
    const { journal } = handoff();
    const rows = [];
    appendPage(rows, journal.slice(0, 2), 'ws-1');
    for (const invalid of [[], journal.slice(1), journal.slice(3), [{ ...journal[2], workspaceId: 'foreign' }]]) {
      expect(() => appendPage(rows, invalid, 'ws-1')).toThrow();
      expect(rows).toHaveLength(2);
    }
    appendPage(rows, journal.slice(2), 'ws-1');
    expect(rows).toEqual(journal);
  });

  it('ignores global or cross-workspace hints, deduplicates replays and uses the saved task status', () => {
    const { journal, problemId } = handoff();
    const hints = new Map();
    const hint = {
      source: 'hub',
      workspaceId: 'ws-1',
      type: 'impact_detected',
      data: { eventId: 'ws-1:7', ...journal[6].data },
      timestamp: journal[6].occurredAt,
    };
    for (const workspaceId of ['*', 'ws-2']) expect(observe(hints, { ...hint, workspaceId }, 'ws-1')).toBe(false);
    expect(observe(hints, hint, 'ws-1')).toBe(true);
    expect(observe(hints, hint, 'ws-1')).toBe(false);
    const s = {
      ...snapshot,
      agents: snapshot.agents.map((a) => ({ ...a, joinedAt: journal[1].occurredAt })),
      problems: [
        { ...journal[2].data.problem, assignedTo: 'b', status: 'resolved', updatedAt: journal.at(-1).occurredAt },
      ],
      channels: [{ problemId, messages: [journal[7].data.message] }],
    };
    const model = project(s, null, hints.values());
    expect(model.events.find((e) => e.type === 'task_snapshot').agentId).toBeUndefined();
    expect(model.events.find((e) => e.type === 'impact_detected').key).toBe(hint.data.eventId);
    expect(model.impacts.size).toBe(1);
    expect(model.agents.get('b').tasks).toHaveLength(0);
    expect(model.agents.get('b').incoming).toHaveLength(1);
    expect(model.events.filter((e) => e.type === 'message_posted')).toHaveLength(1);
    expect(model.events.some((e) => e.type === 'problem_claimed')).toBe(false);
  });

  it('retains filesystem dependencies, reviews and consensus, and escapes Hub-supplied markup in all views', () => {
    const text = '"><img src=x onerror=bad()>';
    const when = '2026-08-06T00:00:00Z';
    const task = {
      id: text,
      title: text,
      description: text,
      status: 'in-progress',
      createdAt: when,
      updatedAt: when,
      createdBy: text,
      assignedTo: text,
      dependsOn: ['wait'],
    };
    const model = project({
      ...snapshot,
      agents: [{ agentId: text, name: text + 'x', joinedAt: when }],
      problems: [task, { ...task, id: 'wait', status: 'open', assignedTo: undefined, dependsOn: [] }],
      channels: [{ problemId: text, messages: [{ id: text, agentId: text, timestamp: when, content: text }] }],
      proposals: [
        {
          id: 'p',
          createdAt: when,
          createdBy: text,
          title: text,
          reviews: [{ id: 'r', createdAt: when, reviewerId: text, reasoning: text }],
        },
      ],
      consensus: [{ id: 'c', createdAt: when, name: text }],
    });
    expect(model.tasks.get(text).blockers).toEqual(['wait']);
    expect(model.events.map((e) => e.type)).toEqual(
      expect.arrayContaining(['proposal_created', 'proposal_reviewed', 'consensus_marked']),
    );
    const ui = { window: 12, stack: [], filter: 'all', limit: 45 };
    const views = [
      drawMap(model, 'work'),
      board(model),
      timeline(model, ui),
      searchResults(model, 'img'),
      sidebar(model, ui),
      sidebar(model, { ...ui, stack: [{ kind: 'task', id: text }] }),
    ];
    for (const html of views) {
      expect(html).toContain('&lt;img');
      expect(html).not.toContain('<img src=x');
    }
  });

  it('keeps focused people visible and has a distinct desk for every member, including one-person teams', () => {
    const { snapshot, journal } = example();
    const model = project(snapshot, journal);
    expect(mapAgents(model, 'all', [])).toHaveLength(5);
    expect(mapAgents({ ...model, current: [model.roster[0]] }, 'work', [model.roster[2].id])).toHaveLength(2);
    for (const portrait of [true, false])
      for (let n = 0; n <= 52; n++) {
        const { points, centre, width, height } = layout(n, portrait);
        expect(points).toHaveLength(n);
        expect(new Set([...points, centre].map((p) => p.join(','))).size).toBe(n + 1);
        expect(points.every(([x, y]) => x > 0 && y > 0 && x < width && y < height)).toBe(true);
      }
  });
});
