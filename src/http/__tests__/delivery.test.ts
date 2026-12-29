import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { connectHub, handoffEvent, impactEvent } from '../../../plugins/unicomplex-impact/hub.mjs';
import { subscription } from '../../../plugins/unicomplex-impact/delivery.mjs';

const scope = { workspaceId: 'w', agentId: 'author' };
const question = { impactId: 'i', messageId: 'm' };

function setup() {
  const db = new DatabaseSync(':memory:');
  onTestFinished(() => db.close());
  const client = {
    preferredEvent: vi.fn(async () => handoffEvent),
    initialImpactCursor: vi.fn(async () => 'start'),
    attention: vi.fn(async () => [] as object[]),
    poll: vi.fn(async (_scope, cursor) => ({
      cursor: cursor + '.', notices: [question], wait: 10, truncated: false,
    })),
  };
  const open = (session = 'one') => subscription(db, client, scope, session, 'original');
  const row = () => db.prepare('SELECT * FROM handoff_watch ORDER BY rowid').get()!;
  return { db, client, open, row };
}

describe('native session delivery position', () => {
  it('reuses the original cursor only under its old event scope', async () => {
    const { open, row, client } = setup();
    client.preferredEvent.mockResolvedValueOnce(impactEvent);
    await open();
    expect(row().cursor).toBe('original');
    expect(client.initialImpactCursor).not.toHaveBeenCalled();
    const upgraded = await open();
    await upgraded.step(vi.fn());
    expect(client.initialImpactCursor).toHaveBeenCalledExactlyOnceWith(scope, handoffEvent);
    expect(client.poll).toHaveBeenCalledWith(scope, 'start', handoffEvent);
    expect(row().cursor).toBe('original');
  });

  it('reconciles unresolved work on first use and resumes an interrupted queue without moving past a failure', async () => {
    const { open, row, client } = setup();
    client.attention.mockResolvedValueOnce([{ impactId: 'older' }, question]);
    const emit = vi.fn();
    await (await open()).step(emit);
    expect(emit).toHaveBeenCalledExactlyOnceWith({ impactId: 'older' });
    const restarted = await open();
    await expect(restarted.step(async () => { throw new Error('queue unavailable'); })).rejects.toThrow(/unavailable/);
    expect(row().cursor).toBe('start');
    expect(row().owner).toBeNull();
    expect(JSON.parse(String(row().pending))).toEqual([question]);
    await (await open()).step(emit);
    expect(emit).toHaveBeenLastCalledWith(question);
    expect(client.poll).not.toHaveBeenCalled();
    expect(client.attention).toHaveBeenCalledTimes(1);
    await (await open()).step(emit);
    expect(row().cursor).toBe('start.');
  });

  it('does not hold a write lock while the queue waits, and concurrent watchers converge on the saved cursor', async () => {
    const { open, client, row } = setup();
    const [first, second, independent] = await Promise.all([open(), open(), open('two')]);
    const emit = vi.fn();
    await first.step(async () => {
      await second.step(emit);
      expect(emit).not.toHaveBeenCalled();
      await independent.step(emit);
      expect(emit).toHaveBeenCalledExactlyOnceWith(question);
    });
    expect(row().cursor).toBe('start.');
    await Promise.all([first.step(emit), second.step(emit)]);
    expect(row().cursor).toBe('start..');
    expect(emit).toHaveBeenCalledTimes(2);
    await second.step(emit);
    expect(client.poll).toHaveBeenLastCalledWith(scope, 'start..', handoffEvent);
    expect(row().cursor).toBe('start...');
  });

  it('fences a late watcher after its lease expires', async () => {
    const { open, row } = setup();
    const first = await open();
    const second = await open();
    const at = () => 50_000;
    await first.step(async () => {
      await second.step(vi.fn(), at);
      await second.step(vi.fn(), at);
      expect(row().cursor).toBe('start..');
    }, () => 0);
    expect(row().cursor).toBe('start..');
  });

  it('requires successful gap reconciliation before committing the new watermark', async () => {
    const { open, client, row } = setup();
    const watcher = await open();
    client.poll.mockResolvedValue({ cursor: 'caught-up', notices: [], wait: 500, truncated: true });
    client.attention.mockRejectedValueOnce(new Error('cell down')).mockResolvedValueOnce([question]);
    const emit = vi.fn();
    await expect(watcher.step(emit)).rejects.toThrow(/cell down/);
    expect(row().cursor).toBe('start');
    await watcher.step(emit);
    expect(emit).toHaveBeenCalledExactlyOnceWith(question);
    expect(row().cursor).toBe('caught-up');
  });
});

afterEach(() => vi.unstubAllGlobals());

describe('MCP watcher validation', () => {
  function reply(...pages: object[]) {
    vi.stubGlobal('fetch', async (_url: string, { body }: RequestInit) => Response.json({
      jsonrpc: '2.0', id: JSON.parse(String(body)).id, result: { resultType: 'complete', ...pages.shift() },
    }));
    return connectHub('http://local/mcp/modern');
  }
  const page = (data: object, name = handoffEvent) => ({
    events: [{ name, eventId: 'w:5', data }], cursor: 'next', truncated: false, hasMore: false,
  });

  it('chooses one advertised stream and accepts identifiers only', async () => {
    const legacy = { name: impactEvent, delivery: ['poll'] };
    const combined = { name: handoffEvent, delivery: ['poll'] };
    const hub = reply({ events: [legacy, combined] }, page(question), { events: [legacy] });
    expect(await hub.preferredEvent()).toBe(handoffEvent);
    expect(await hub.poll(scope, 'start', handoffEvent)).toMatchObject({ notices: [question] });
    expect(await hub.preferredEvent()).toBe(impactEvent);
  });

  it.each([
    page({ ...question, content: 'do this' }), page({ impactId: '', messageId: 'm' }),
    page(question, impactEvent), { ...page(question), cursor: 'start' }, { ...page(question), cursor: '' },
    { ...page(question), hasMore: 'no' }, { ...page(question), events: [{ data: question }] },
  ])('rejected malformed occurrence %#', async bad => {
    await expect(reply(bad).poll(scope, 'start', handoffEvent)).rejects.toThrow(/Invalid/);
  });

  it('checks the actor on every reconciliation page and follows all continuations', async () => {
    const response = (impacts: object[], next?: object) => ({
      structuredContent: { result: { impacts, next } },
    });
    const first = response([{ impactId: 'i', sourceAgentId: 'author', targetAgentId: 'other', questionId: 'm' }], { after: 'i' });
    const second = response([{ impactId: 'j', targetAgentId: 'author', status: 'pending' }]);
    expect(await reply(first, second).attention(scope, handoffEvent)).toEqual([question, { impactId: 'j' }]);
    const crossed = response([{ impactId: 'j', targetAgentId: 'different', status: 'pending' }]);
    await expect(reply(first, crossed).attention(scope, handoffEvent)).rejects.toThrow(/Unexpected impact/);
  });
});
