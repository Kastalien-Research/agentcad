import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, onTestFinished } from 'vitest';
import { pollImpacts, pollSchema } from '../../http/impact-events.js';
import type { BackendRegistry, WorkspaceRoute } from '../backend-registry.js';
import { createCelldClient } from '../client.js';
import { apply } from '../domain/reducer.js';
import { createRoutedHubHandler } from '../routed-handler.js';
import type { CellSqlStorage, CellState } from '../worker/runtime-types.js';
import { JOURNAL_STATE } from '../worker/journal.js';
import { WorkspaceCell } from '../worker/workspace-cell.js';

// Use the production facade, HTTP envelopes, SQL, reducer, journal, receipts,
// MCP cursor code and response validators. Only celld's runtime is substituted.
// The sibling Docker tier also runs the deployed bundle and real MCP clients.
async function team() {
  const db = new DatabaseSync(':memory:');
  onTestFinished(() => db.close());
  const sql = {
    exec(statement, ...binds) {
      const rows = db.prepare(statement).all(...binds);
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error('Expected one row');
          return rows[0];
        },
      };
    },
  } as CellSqlStorage;
  const state: CellState = {
    storage: {
      sql,
      async get() { throw new Error('unexpected get'); },
      async put() { throw new Error('unexpected put'); },
      transactionSync(fn) {
        db.exec('BEGIN');
        try {
          const value = fn();
          db.exec('COMMIT');
          return value;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
    },
  };
  const workspaceId = 'ws-sql';
  const route: WorkspaceRoute = { workspaceId, backend: 'celld', status: 'active', commandId: 'create', createdAt: '' };
  const registry: BackendRegistry = {
    get: async id => id === workspaceId ? route : undefined,
    findOrBeginProvisioning: async () => route,
    findByCommandId: async () => route,
    list: async () => [route],
    markActive: async () => {},
  };
  const transport = createCelldClient({
    endpoints: ['http://local'], timeoutMs: 1000,
    // A fresh worker per request ensures no read relies on a warm isolate.
    fetchImpl: (url, init) => new WorkspaceCell(state).fetch(new Request(url, init)),
  });
  const router = createRoutedHubHandler({
    registry, transport, inner: { async handle() { throw new Error('unexpected fallback'); } },
  });
  const call = (actor: string, operation: string, args: Record<string, unknown> = {}, id?: string) =>
    router.handle(actor, operation, {
      workspaceId, ...args, ...(id ? { command: { id, teamRunId: 'demo' } } : {}),
    }) as Promise<Record<string, any>>;
  const poll = (agentId: string, cursor?: string, options = {}) => pollImpacts({ registry, transport },
    pollSchema.parse({ name: 'impact_detected', arguments: { agentId, workspaceId }, cursor, ...options }));
  await call('writer', 'create_workspace', { backend: 'celld', name: 'Test', description: 'sql' }, 'create');
  for (const actor of ['reader', 'control']) {
    await call(actor, 'join_workspace', {}, 'join-' + actor);
    await call(actor, 'create_problem', { title: 'Read price', description: actor }, actor);
    await call(actor, 'declare_work_intent', {
      problemId: 'prob:' + actor, contractRefs: [actor], leaseUntil: '2099-01-01T00:00:00Z',
    }, 'intent-' + actor);
  }
  const publish = (id: string, contractRefs = ['reader']) => call('writer', 'record_work_change', {
    kind: 'price', summary: 'sensitive contents', severity: 'blocking', contractRefs,
  }, id);
  const msg = (id: string) => call('writer', 'post_message', {
    problemId: 'prob:reader', content: 'unrelated text',
  }, id);
  const snapshot = () => transport.snapshot(workspaceId);
  return { db, call, poll, publish, msg, snapshot, transport, workspaceId };
}

describe('journal notifications', () => {
  it('advances over irrelevant records, keeps the next match, and replays against an independent journal', async () => {
    const { call, poll, msg, publish, snapshot, workspaceId, transport } = await team();
    const early = await publish('before');
    const bootstrap = await poll('reader');
    expect(bootstrap.events).toEqual([]);
    const silent = await poll('control');
    await msg('chat-1');
    await publish('other', ['control']);
    const empty = await poll('reader', bootstrap.cursor);
    expect(empty.events).toEqual([]);
    expect(empty.cursor).not.toBe(bootstrap.cursor);
    const [a] = (await publish('a')).impactIds;
    await msg('chat-2');
    const [b] = (await publish('b')).impactIds;
    const duplicate = await publish('a');
    expect(duplicate.coordination.replayed).toBe(true);
    await msg('chat-3');
    const before = await snapshot();
    const first = await poll('reader', empty.cursor, { maxEvents: 1 });
    expect(first).toMatchObject({ hasMore: true, truncated: false });
    expect(first.events.map(e => e.data)).toEqual([{ impactId: a }]);
    expect(await poll('reader', empty.cursor, { maxEvents: 1 })).toEqual(first);
    const last = await poll('reader', first.cursor, { maxEvents: 1 });
    expect(last).toMatchObject({ hasMore: false, truncated: false });
    expect(last.events.map(e => e.data)).toEqual([{ impactId: b }]);
    expect(last.cursor).toBe((await poll('reader')).cursor);
    expect((await poll('reader', last.cursor)).events).toEqual([]);
    expect((await poll('control', silent.cursor)).events).toHaveLength(1);
    const log = (await transport.events(workspaceId, 0, 100)).events;
    const oracle = log.filter(e => e.type === 'impact_detected' && e.sequence > early.coordination.lastEventSequence &&
      (e.data.impact as any).targetAgentId === 'reader');
    expect([...first.events, ...last.events]).toEqual(oracle.map(e => ({
      eventId: e.eventId, name: e.type, timestamp: e.occurredAt, data: { impactId: (e.data.impact as any).impactId },
    })));
    const change = await call('reader', 'read_workspace_events', { changeId: 'chg:b' });
    expect(change.events).toEqual(log.filter(e => e.type === 'work_change_recorded' && e.commandId === 'b'));
    expect(log.reduce((s, e) => apply(s, e), null as ReturnType<typeof apply> | null)).toEqual(before.state);
    expect(await snapshot()).toEqual(before);
    const lean = await transport.query(workspaceId, 'poll_notifications', 'reader', { after: 0, limit: 1 });
    expect(JSON.stringify(lean)).not.toMatch(/sensitive|unrelated|matchingReasons/);
    expect((await call('reader', 'list_impacts', { status: 'pending', targetAgentId: 'reader' })).count).toBe(3);
  });

  it('rejects a missing member, crossed scope, invalid position or malformed selector', async () => {
    const { call, poll } = await team();
    const { cursor } = await poll('reader');
    await expect(poll('control', cursor)).rejects.toMatchObject({ code: -32602 });
    await expect(poll('reader', cursor + '00000')).rejects.toMatchObject({ code: -32602 });
    await expect(poll('reader', 'wrong')).rejects.toMatchObject({ code: -32602 });
    await expect(poll('absent')).rejects.toMatchObject({ code: -32024 });
    await expect(poll('constructor')).rejects.toMatchObject({ code: -32024 });
    await expect(call('absent', 'read_workspace_events', { changeId: 'chg:a' })).rejects.toThrow(/NOT_WORKSPACE_MEMBER/);
    for (const agentId of ['*', '', ' ', undefined]) {
      expect(pollSchema.safeParse({ name: 'impact_detected', arguments: { workspaceId: 'ws', agentId } }).success).toBe(false);
    }
  });

  it('reports an age gap and allows reconciliation without acknowledging the impact', async () => {
    const { db, call, poll, publish } = await team();
    const { cursor } = await poll('reader');
    const [id] = (await publish('gap')).impactIds;
    db.exec("UPDATE events SET occurred_at = '2000-01-01T00:00:00Z' WHERE type='impact_detected'");
    const gap = await poll('reader', cursor, { maxAgeMs: 1000 });
    expect(gap).toMatchObject({ truncated: true, events: [], hasMore: false });
    expect(gap.cursor).toEqual((await poll('reader')).cursor);
    expect(await call('reader', 'list_impacts', { impactId: id })).toMatchObject({
      impacts: [{ impactId: id, status: 'pending' }],
    });
  });

  it('never converts a hole or damaged row into successful silence', async () => {
    const { db, poll, publish, msg } = await team();
    const { cursor } = await poll('reader');
    await msg('between');
    await publish('after');
    db.exec("UPDATE events SET event_id='different:123' WHERE type='impact_detected'");
    await expect(poll('reader', cursor)).rejects.toMatchObject({ code: -32603 });
    db.exec("DELETE FROM events WHERE command_id='between'");
    await expect(poll('reader', cursor)).rejects.toThrow(/Incomplete workspace journal/);
  });
});

describe('channel history', () => {
  it.each([true, false])('pages, resumes and reconstructs the public snapshot (legacy inline %s)', async inline => {
    const { db, call, snapshot, poll, publish, transport, workspaceId } = await team();
    const { state } = await snapshot();
    if (inline) {
      db.prepare("UPDATE cell_meta SET key='state', value=? WHERE key=?").run(JSON.stringify(state), JOURNAL_STATE);
    }
    const key = inline ? 'state' : JOURNAL_STATE;
    const aggregate = () => db.prepare('SELECT value FROM cell_meta WHERE key=?').get(key)!.value;
    const storedBefore = aggregate();
    const cursor = await poll('reader');
    const problemId = 'prob:reader';
    const read = (args = {}) => call('reader', 'read_channel', { problemId, ...args });
    const write = (i: number) => call('writer', 'post_message', {
      problemId, content: ('order ' + i).padEnd(2000, '.'),
    }, 'line-' + i);
    for (let i = 0; i < 48; i++) await write(i);
    const first = await read({ limit: 30 });
    expect(first.messages[0].id).toBe('msg:line-18');
    expect(first.total).toBe(48);
    expect(first.next).toBeDefined();
    // Continuing a tail read while the author adds more lines must not
    // slide the window past records the reader hasn't received yet.
    for (let i = 48; i < 88; i++) await write(i);
    if (!inline) expect(aggregate()).toBe(storedBefore);
    const messages = [...first.messages];
    let next = first.next;
    while (next) {
      const page = await read({ limit: 30, ...next });
      messages.push(...page.messages);
      next = page.next;
      expect(messages.length).toBeLessThanOrEqual(70);
    }
    expect(messages.map(m => m.id)).toEqual(Array.from({ length: 70 }, (_, i) => 'msg:line-' + (18 + i)));
    expect((await read({ messageId: 'msg:line-25' })).messages).toEqual([messages[7]]);
    expect((await read({ since: messages.at(-1).timestamp })).messages).toEqual([]);
    expect((await read({ limit: 1 })).messages).toEqual(messages.slice(-1));
    await expect(read({ limit: -1 })).rejects.toThrow(/VALIDATION_FAILED/);
    await expect(read({ after: 'missing' })).rejects.toThrow(/VALIDATION_FAILED/);
    await expect(read({ problemId: 'prob:control', after: 'msg:line-25' })).rejects.toThrow(/VALIDATION_FAILED/);
    await expect(call('nobody', 'read_channel', { problemId })).rejects.toThrow(/NOT_WORKSPACE_MEMBER/);
    const digest = await call('reader', 'workspace_digest');
    expect(digest.recentMessages.map((m: any) => m.id)).toEqual(messages.slice(-3).map(m => m.id));
    const [impactId] = (await publish('post-history')).impactIds;
    expect((await poll('reader', cursor.cursor)).events.map(e => e.data)).toEqual([{ impactId }]);
    const snap = await snapshot();
    expect((snap.state as any).channels[problemId].slice(18)).toEqual(messages);
    const compact = await transport.snapshot(workspaceId, { omitChannels: true });
    expect((compact.state as any).channels).toEqual({});
    const log = [];
    let more = true;
    while (more) {
      const page = await transport.events(workspaceId, log.length, 1000);
      log.push(...page.events);
      more = page.more === true;
    }
    expect(log.length).toBe(snap.maxSequence);
    expect(log.reduce((s, e) => apply(s, e), null as ReturnType<typeof apply> | null)).toEqual(snap.state);
    const headers = await call('reader', 'read_workspace_events', { headersOnly: true });
    expect(Object.keys(headers.events[0]).sort()).toEqual(['eventId', 'sequence', 'type']);
    expect(headers.next.after).toEqual(headers.count);
    expect(aggregate()).toBeDefined();
  });

  it('retains a small receipt and lossless readbacks for writes larger than Code Mode can return', async () => {
    const { call } = await team();
    const problemId = 'prob:reader';
    const content = '📘 "chapter"\n'.repeat(8000);
    const send = () => call('reader', 'post_message', { problemId, content }, 'big');
    const receipt = await send();
    expect(receipt.resultTooLarge).toBe(true);
    expect(receipt.readWorkspaceEvents.after).toBe(receipt.coordination.firstEventSequence - 1);
    expect((await send()).coordination.replayed).toBe(true);
    const args = receipt.readWorkspaceEvents;
    let page = await call('reader', 'read_workspace_events', args);
    let text = '';
    while (page.fragment) {
      expect(page.fragment.offset).toBe(text.length);
      expect(JSON.stringify(page).length).toBeLessThan(24_000);
      text += page.fragment.json;
      if (!page.next?.fragment) break;
      page = await call('reader', 'read_workspace_events', { ...args, ...page.next });
    }
    expect(JSON.parse(text).data.message.content).toBe(content);
    const headers = await call('reader', 'read_workspace_events', { ...args, headersOnly: true });
    expect(headers.events).toHaveLength(1);
    expect(headers.events[0].type).toBe('message_posted');
    expect(JSON.stringify(headers)).not.toContain('chapter');
  });

  it('rolls back on a failed receipt insert and safely retries the exact same action', async () => {
    const { db, msg, snapshot } = await team();
    const before = await snapshot();
    db.exec("CREATE TRIGGER stop BEFORE INSERT ON command_receipts BEGIN SELECT RAISE(ABORT, 'injected'); END");
    await expect(msg('retry')).rejects.toThrow(/injected/);
    expect(await snapshot()).toEqual(before);
    db.exec('DROP TRIGGER stop');
    await msg('retry');
    expect((await msg('retry')).coordination.replayed).toBe(true);
    const after = await snapshot();
    expect((after.state as any).channels['prob:reader']).toHaveLength(1);
    expect(after.revision).toBe(before.revision + 1);
    expect(after.maxSequence).toBe(before.maxSequence + 1);
  });
});
