import type { ThoughtboxStorage } from '../persistence/types.js';
import type { ThoughtStoreForWorkspace } from './workspace.js';
import type { ThoughtStoreForProposals } from './proposals.js';

/** Only workspace creation and approved proposal merges write to the ledger. */
export type ThoughtStoreAdapter = ThoughtStoreForWorkspace & ThoughtStoreForProposals;

export function createThoughtStoreAdapter(storage: ThoughtboxStorage): ThoughtStoreAdapter {
  return {
    async createSession(sessionId: string) {
      await storage.createSession({
        id: sessionId,
        title: 'Hub workspace session',
        tags: ['hub'],
      });
    },
    getAppendPosition: sessionId => storage.getAppendPosition(sessionId),
    saveThought: (sessionId, thought) => storage.saveThought(sessionId, thought),
  };
}
