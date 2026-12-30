import { describe, it, expect } from 'vitest';
import { createThoughtStoreAdapter } from '../thought-store-adapter.js';
import { InMemoryStorage } from '../../persistence/storage.js';

describe('ThoughtStore adapter', () => {
  it('creates a tagged session at the workspace ID', async () => {
    const storage = new InMemoryStorage();
    await createThoughtStoreAdapter(storage).createSession('session-1');
    expect(await storage.getSession('session-1')).toMatchObject({
      id: 'session-1', title: 'Hub workspace session', tags: ['hub'],
    });
  });

  it('uses the same main numbering for client and Hub writes', async () => {
    const storage = new InMemoryStorage();
    const hub = createThoughtStoreAdapter(storage);
    await hub.createSession('session-1');
    const thought = {
      thought: 'evidence', thoughtNumber: 5, totalThoughts: 5,
      thoughtType: 'finding' as const, nextThoughtNeeded: true, timestamp: new Date().toISOString(),
    };
    await storage.saveThought('session-1', thought);
    const { nextThoughtNumber } = await hub.getAppendPosition('session-1');
    expect(nextThoughtNumber).toBe(6);
    await hub.saveThought('session-1', { ...thought, thought: 'merged', thoughtNumber: nextThoughtNumber });
    expect((await storage.getThoughts('session-1')).map(t => t.thought)).toEqual(['evidence', 'merged']);
  });
});
