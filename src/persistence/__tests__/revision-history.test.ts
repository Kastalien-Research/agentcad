import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileSystemStorage, InMemoryStorage } from '../index.js';
import type { ThoughtData, ThoughtNode, SessionManifest } from '../types.js';
import { ThoughtHandler } from '../../thought-handler.js';
import { SessionHandlers } from '../../sessions/handlers.js';
import { ThoughtQuery } from '../../sessions/thought-query.js';

function entry(n: number, parent?: number): ThoughtData {
  return {
    thought: 'main ' + n,
    thoughtType: 'finding',
    thoughtNumber: n,
    totalThoughts: n,
    nextThoughtNeeded: true,
    timestamp: new Date(n * 1000).toISOString(),
    ...(parent && { isRevision: true, revisesThought: parent }),
  };
}

const roots: string[] = [];
afterEach(async () => {
  for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true });
});

async function open(basePath: string) {
  const store = new FileSystemStorage({ basePath, partitionGranularity: 'none' });
  await store.setProject('test');
  return store;
}

async function temporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), 'unicomplex-history-'));
  roots.push(root);
  return root;
}

describe.each(['memory', 'disk'])('%s revision index', (backend) => {
  it('uses direct links for history and the original root for nested revision metadata', async () => {
    const store = backend === 'disk' ? await open(await temporaryRoot()) : new InMemoryStorage();
    const { id } = await store.createSession({ title: 'history' });
    await store.saveThought(id, entry(1));
    await store.saveThought(id, entry(4, 1));
    await store.saveThought(id, entry(2, 1));
    await store.saveThought(id, entry(5, 2));

    const exported = vi.spyOn(store, 'toLinkedExport');
    const query = new ThoughtQuery(store);
    const history = await query.query({ sessionId: id, revisionsOf: 1 });
    expect(history.thoughts.map(t => t.thoughtNumber)).toEqual([1, 2, 4]);
    await expect(query.query({ sessionId: id, revisionsOf: 3 })).rejects.toThrow(/Thought 3 not found/);
    expect(exported).not.toHaveBeenCalled();

    const { nodes, revisionAnalysis } = await store.toLinkedExport(id);
    expect(nodes.map(n => n.revisionMetadata?.revisedBy)).toEqual([[2, 4], [5], [], []]);
    expect(nodes.map(n => n.revisionMetadata?.revisionDepth)).toEqual([0, 1, 1, 2]);
    expect(new Set(nodes.map(n => n.revisionMetadata?.revisionChainId))).toEqual(new Set(['chain-' + id + '-1']));
    expect(revisionAnalysis).toMatchObject({
      totalRevisions: 3, avgTemporalDistance: 2.3, revisionDensity: 75,
      mostRevisedThought: { thoughtNumber: 1, revisionCount: 2 },
    });
  });

  it('rejects retired writes at the storage boundary without replacing a node', async () => {
    const store = backend === 'disk' ? await open(await temporaryRoot()) : new InMemoryStorage();
    const { id } = await store.createSession({ title: 'linear' });
    await store.saveThought(id, entry(1));
    const oldInput = { ...entry(1), thought: 'replacement', branchId: 'side', branchFromThought: 1 };
    await expect(store.saveThought(id, oldInput)).rejects.toThrow(/branch.*retired/i);
    await expect(store.saveThought(id, { ...entry(1), thought: 'replacement' })).rejects.toThrow(/already exists/);
    await expect(store.saveThought(id, entry(2, 2))).rejects.toThrow(/Thought 2 not found/);
    expect(await store.getAllThoughts(id)).toEqual([entry(1)]);
  });
});

it('appends after the last write even when an earlier number was filled in later', async () => {
  const root = await temporaryRoot();
  const writer = await open(root);
  const { id } = await writer.createSession({ title: 'out of order' });
  const reader = await open(root);
  for (const n of [1, 4, 2]) await writer.saveThought(id, entry(n));

  const reopened = await open(root);
  const handler = new ThoughtHandler(true, reopened);
  const sessions = new SessionHandlers({ storage: reopened, thoughtHandler: handler });
  const { lastThought, restoration } = await sessions.handleResume({ sessionId: id });
  expect(lastThought?.thoughtNumber).toBe(2);
  expect(restoration).toMatchObject({ currentThoughtNumber: 2, nextThoughtNumber: 5 });
  const result = await handler.processThought({ thought: 'automatic', nextThoughtNeeded: true });
  expect(result.isError).toBeFalsy();

  for (const store of [writer, reader, reopened, await open(root)]) {
    const { nodes } = await store.toLinkedExport(id);
    const sequence = [1, 4, 2, 5].map(n => id + ':' + n);
    for (const [i, key] of sequence.entries()) {
      expect(nodes.find(node => node.id === key)).toMatchObject({
        prev: sequence[i - 1] ?? null,
        next: sequence.slice(i + 1, i + 2),
      });
    }
  }
});

it('keeps archived nodes and revisions separate when appending, exporting and reopening', async () => {
  const root = await temporaryRoot();
  const initial = await open(root);
  const { id } = await initial.createSession({ title: 'pre-retirement archive' });
  await initial.saveThought(id, entry(1));

  // Reproduce the v1 disk layout directly. The archive already has S2 and S3
  // when the writer appends those same numbers to the main history.
  const dir = join(root, 'projects/test/sessions', id);
  const manifestPath = join(dir, 'manifest.json');
  const manifest: SessionManifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const branchId = 'old:idea';
  const archived = join(dir, 'branches', branchId);
  await mkdir(archived, { recursive: true });
  const files = ['002.json', '003.json'];
  const oldId = id + ':' + branchId + ':2';
  const bytes: string[] = [];
  for (const [i, filename] of files.entries()) {
    const node: ThoughtNode = {
      id: id + ':' + branchId + ':' + (2 + i),
      data: { ...entry(2 + i, i ? 2 : undefined), branchId, branchFromThought: 1, thought: 'archived ' + i },
      prev: id + ':1', next: [], revisesNode: i ? oldId : null, branchId, branchOrigin: id + ':1',
    };
    bytes.push(JSON.stringify(node));
    await writeFile(join(archived, filename), bytes[i]);
  }
  manifest.branchFiles[branchId] = files;
  await writeFile(manifestPath, JSON.stringify(manifest));

  const writer = await open(root);
  const handler = new ThoughtHandler(true, writer);
  const sessions = new SessionHandlers({ storage: writer, thoughtHandler: handler });
  const { restoration } = await sessions.handleResume({ sessionId: id });
  expect(restoration).toMatchObject({ branchCount: 1, nextThoughtNumber: 2 });
  for (const data of [entry(2), entry(3, 2)]) {
    const result = await handler.processThought({ ...data, thoughtNumber: undefined });
    expect(result.isError).toBeFalsy();
  }

  const saved = await sessions.handleGet({ sessionId: id });
  expect(saved.branches[branchId].map(t => t.thought)).toEqual(['archived 0', 'archived 1']);
  for (const format of ['json', 'markdown', 'cipher'] as const) {
    const { content } = await sessions.handleExport({ sessionId: id, format });
    expect(content).toContain('archived 0');
    expect(content).toContain('archived 1');
  }

  for (const store of [writer, await open(root)]) {
    const history = await new ThoughtQuery(store).query({ sessionId: id, revisionsOf: 2 });
    expect(history.thoughts.map(t => t.thought)).toEqual(['main 2', 'main 3']);
    const { nodes, revisionAnalysis } = await store.toLinkedExport(id);
    const meta = (nodeId: string) => nodes.find(n => n.id === nodeId)!.revisionMetadata!;
    expect(meta(oldId)).toMatchObject({ revisedBy: [3], isOriginal: true });
    expect(meta(id + ':' + branchId + ':3')).toMatchObject({ revisesThought: 2, revisionDepth: 1 });
    expect(meta(oldId).revisionChainId).not.toBe(meta(id + ':2').revisionChainId);
    expect(meta(id + ':2').revisedBy).toEqual([3]);
    expect(revisionAnalysis?.totalRevisions).toBe(2);
    expect((await store.getSession(id))?.branchCount).toBe(1);
    expect(await store.getAllThoughts(id)).toHaveLength(5);
  }

  expect(JSON.parse(await readFile(manifestPath, 'utf8')).branchFiles).toEqual(manifest.branchFiles);
  for (const [i, file] of files.entries()) {
    expect(await readFile(join(archived, file), 'utf8')).toBe(bytes[i]);
  }
});

it('refreshes revision links for an already open reader and refuses competing writes at the same number', async () => {
  const root = await temporaryRoot();
  const first = await open(root);
  const { id } = await first.createSession({ title: 'overlap' });
  await first.saveThought(id, entry(1));
  const second = await open(root);
  const reader = await open(root);
  const query = () => reader.getRevisionHistory(id, 1);
  expect(await query()).toHaveLength(1);

  const contenders = await Promise.allSettled([
    first.saveThought(id, { ...entry(2, 1), thought: 'first' }),
    second.saveThought(id, { ...entry(2, 1), thought: 'second' }),
  ]);
  expect(contenders.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  const winner = contenders[0].status === 'fulfilled' ? 'first' : 'second';
  for (const store of [first, second, reader, await open(root)]) {
    const history = await store.getRevisionHistory(id, 1);
    expect(history.map(n => n.data.thought)).toEqual(['main 1', winner]);
  }
});

it('keeps independent writes, session metadata and runs in the same manifest', async () => {
  const root = await temporaryRoot();
  const one = await open(root);
  const { id } = await one.createSession({ title: 'concurrent writes' });
  await one.saveThought(id, entry(1));
  const other = await open(root);
  await Promise.all([
    one.saveThought(id, entry(2, 1)),
    other.saveThought(id, entry(3, 1)),
    one.createRun({ sessionId: id }),
    other.updateSession(id, { tags: ['checked'] }),
    one.createRun({ sessionId: id }),
  ]);
  await one.endRunsForSession(id);

  const fresh = await open(root);
  const { session, nodes } = await fresh.toLinkedExport(id);
  expect(session).toMatchObject({ thoughtCount: 3, tags: ['checked'] });
  expect(nodes.map(n => n.data.thoughtNumber)).toEqual([1, 2, 3]);
  expect(nodes[0].revisionMetadata?.revisedBy).toEqual([2, 3]);
  const runs = await fresh.listRunsForSession(id);
  expect(runs).toHaveLength(2);
  expect(runs.every(run => run.endedAt)).toBe(true);
});
