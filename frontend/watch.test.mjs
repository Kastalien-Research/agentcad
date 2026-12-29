import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { example } from './public/example.mjs';
import { watch } from './public/watch.mjs';

const { snapshot, journal } = example();
const workspace = { id: snapshot.workspace.id };
const snapshotAt = (maxSequence) => ({
  ...snapshot,
  problems: [],
  channels: [],
  coordination: { maxSequence },
});
const ok = (data) => ({ ok: true, json: async () => data });

let stop;
const streams = [];
const data = vi.fn();
const status = vi.fn();
const read = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('document', new EventTarget());
  vi.stubGlobal('fetch', read);
  vi.stubGlobal(
    'EventSource',
    class {
      static CLOSED = 2;
      close = vi.fn();
      constructor(url) {
        this.url = url;
        streams.push(this);
      }
      push(row) {
        this.onmessage({
          data: JSON.stringify({
            source: 'hub',
            type: row.type,
            workspaceId: row.workspaceId,
            data: { ...row.data, sequence: row.sequence, eventId: row.eventId },
            timestamp: row.occurredAt,
          }),
        });
      }
    },
  );
});

afterEach(() => {
  stop?.();
  streams.length = 0;
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('workspace subscription', () => {
  it('coalesces bursts, only reads to the snapshot head, and catches up after a disconnect', async () => {
    let head = 22;
    read.mockImplementation(async (url) => {
      if (url.endsWith('/snapshot')) return ok(snapshotAt(head));
      const after = Number(url.split('after=')[1]);
      // Force more than one page, including records beyond the current snapshot.
      return ok({ events: journal.slice(after, after + 15) });
    });
    stop = watch({ ...workspace, journal: true }, data, status);
    const [stream] = streams;
    stream.onopen();
    await vi.advanceTimersByTimeAsync(200);
    const last = () => data.mock.lastCall;
    expect(last()[2]).toHaveLength(22);
    expect(last()[0].impacts.size).toBe(0);
    expect(status).toHaveBeenLastCalledWith('Live', 'Event journal');
    const count = read.mock.calls.length;
    head = 23;
    stream.push(journal[22]);
    stream.push(journal[22]);
    stream.push(journal[21]);
    await vi.advanceTimersByTimeAsync(200);
    expect(read.mock.calls.slice(count).map(([url]) => url)).toEqual([
      '/api/workspaces/example/snapshot',
      '/api/workspaces/example/journal?after=22',
    ]);
    expect(last()[0].agents.get('Adapter').incoming).toHaveLength(1);
    stream.onerror();
    head = 26;
    stream.onopen();
    await vi.advanceTimersByTimeAsync(200);
    expect(last()[0].agents.get('Adapter').incoming).toHaveLength(0);
    expect(last()[2]).toHaveLength(26);
    expect(last()[2].at(-1).type).toBe('impact_acknowledged');
  });

  it('does not carry unconfirmed pending handoffs over a gap in a snapshot-only stream', async () => {
    read.mockResolvedValue(ok(snapshotAt(21)));
    stop = watch(workspace, data, status);
    const [stream] = streams;
    stream.onopen();
    await vi.advanceTimersByTimeAsync(200);
    read.mockResolvedValue(ok(snapshotAt(23)));
    stream.push(journal[21]);
    stream.push(journal[22]);
    await vi.advanceTimersByTimeAsync(200);
    const model = () => data.mock.lastCall[0];
    expect(model().impacts.size).toBe(1);
    expect(model().events.at(-1).key).toBe(journal[22].eventId);
    expect(model().agents.get('Adapter').incoming).toHaveLength(1);
    stream.onerror();
    stream.onopen();
    await vi.advanceTimersByTimeAsync(200);
    expect(model().impacts.size).toBe(0);
    expect(model().agents.get('Adapter').incoming).toHaveLength(0);
    expect(status).toHaveBeenLastCalledWith('Live', 'Snapshot history');
  });

  it('ignores redelivered impact detections that already predate a snapshot-only session', async () => {
    read.mockResolvedValue(ok(snapshotAt(26)));
    stop = watch(workspace, data, status);
    const [stream] = streams;
    stream.onopen();
    // An old receipt arrives before the initial snapshot and again after it.
    stream.push(journal[22]);
    await vi.advanceTimersByTimeAsync(200);
    stream.push(journal[21]);
    stream.push(journal[22]);
    await vi.advanceTimersByTimeAsync(200);
    for (const [model] of data.mock.calls) {
      expect(model.impacts.size).toBe(0);
      expect(model.agents.get('Adapter').incoming).toHaveLength(0);
    }
    expect(data).toHaveBeenCalledOnce();
  });

  it('rejects discontinuous history and tries the journal again at a quiet interval', async () => {
    read
      .mockResolvedValueOnce(ok(snapshotAt(2)))
      .mockResolvedValueOnce(ok({ events: [journal[1]] }))
      .mockResolvedValueOnce(ok(snapshotAt(2)))
      .mockResolvedValueOnce(ok({ events: journal }));
    stop = watch({ ...workspace, journal: true }, data, status);
    await vi.advanceTimersByTimeAsync(1);
    expect(data.mock.lastCall.slice(2)).toEqual([null, 'Journal unavailable']);
    await vi.advanceTimersByTimeAsync(30_200);
    expect(data.mock.lastCall.slice(2)).toEqual([journal.slice(0, 2), 'Event journal']);
  });

  it('aborts outstanding reads and cancels retries on workspace change', async () => {
    let complete;
    read.mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    stop = watch(workspace, data, status);
    const [stream] = streams;
    const { signal } = read.mock.calls[0][1];
    stream.readyState = EventSource.CLOSED;
    stream.onerror();
    stop();
    complete(ok(snapshotAt(2)));
    await vi.advanceTimersByTimeAsync(61_000);
    expect(streams).toHaveLength(1);
    expect(stream.close).toHaveBeenCalledOnce();
    expect(signal.aborted).toBe(true);
    expect(data).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledOnce();
  });
});
