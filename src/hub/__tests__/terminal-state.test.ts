import { describe, it, expect, beforeEach } from 'vitest';
import { createHubHandler } from '../hub-handler.js';
import { createInMemoryHubStorage, createInMemoryThoughtStore } from './test-helpers.js';

describe('Filesystem diagnostics (in-memory) — terminal state errors', () => {
  let storage: ReturnType<typeof createInMemoryHubStorage>;
  let handler: ReturnType<typeof createHubHandler>;
  let aliceId: string;
  let bobId: string;
  let workspaceId: string;
  let mainSessionId: string;

  beforeEach(async () => {
    storage = createInMemoryHubStorage();
    const thoughtStore = createInMemoryThoughtStore();
    handler = createHubHandler(storage, thoughtStore);

    const regA = await handler.handle(null, 'register', { name: 'alice' }) as any;
    aliceId = regA.agentId;
    const regB = await handler.handle(null, 'register', { name: 'bob' }) as any;
    bobId = regB.agentId;

    const ws = await handler.handle(aliceId, 'create_workspace', { name: 'ws', description: '...' }) as any;
    workspaceId = ws.workspaceId;
    mainSessionId = ws.mainSessionId;
    await handler.handle(bobId, 'join_workspace', { workspaceId });

    // Add thoughts to main chain
    for (let i = 1; i <= 5; i++) {
      await thoughtStore.saveThought(mainSessionId, {
        thought: `thought ${i}`,
        thoughtNumber: i,
        totalThoughts: 5,
        nextThoughtNeeded: i < 5,
        timestamp: new Date().toISOString(),
      });
    }
  });

  // T-TERM-1: Merge already-merged proposal
  it('merge already-merged proposal throws error', async () => {
    const prob = await handler.handle(aliceId, 'create_problem', {
      workspaceId, title: 'Test', description: '...',
    }) as any;
    const prop = await handler.handle(bobId, 'create_proposal', {
      workspaceId, title: 'Fix', description: '...', sourceBranch: 'fix-branch', problemId: prob.problemId,
    }) as any;
    await handler.handle(aliceId, 'review_proposal', {
      workspaceId, proposalId: prop.proposalId, verdict: 'approve', reasoning: 'good',
    });
    await handler.handle(aliceId, 'merge_proposal', {
      workspaceId, proposalId: prop.proposalId, mergeMessage: 'merged',
    });

    await expect(
      handler.handle(aliceId, 'merge_proposal', {
        workspaceId, proposalId: prop.proposalId, mergeMessage: 'again',
      }),
    ).rejects.toThrow('Proposal already merged');
  });

  // T-TERM-2: Review already-merged proposal
  it('review already-merged proposal throws error', async () => {
    const prob = await handler.handle(aliceId, 'create_problem', {
      workspaceId, title: 'Test', description: '...',
    }) as any;
    const prop = await handler.handle(bobId, 'create_proposal', {
      workspaceId, title: 'Fix', description: '...', sourceBranch: 'fix-branch', problemId: prob.problemId,
    }) as any;
    await handler.handle(aliceId, 'review_proposal', {
      workspaceId, proposalId: prop.proposalId, verdict: 'approve', reasoning: 'good',
    });
    await handler.handle(aliceId, 'merge_proposal', {
      workspaceId, proposalId: prop.proposalId, mergeMessage: 'merged',
    });

    // Register a third agent to attempt review
    const regC = await handler.handle(null, 'register', { name: 'carol' }) as any;
    await handler.handle(regC.agentId, 'join_workspace', { workspaceId });

    await expect(
      handler.handle(regC.agentId, 'review_proposal', {
        workspaceId, proposalId: prop.proposalId, verdict: 'approve', reasoning: 'late',
      }),
    ).rejects.toThrow('Cannot review a merged proposal');
  });

  // T-TERM-3, T-TERM-4: Only store fixtures represent historical terminal rows.
  it.each([
    { status: 'resolved', message: 'Problem already resolved' },
    { status: 'closed', message: 'Problem is closed' },
  ] as const)('rejects new unsigned $status updates and protects saved $status records', async ({ status, message }) => {
    const { problemId } = await handler.handle(aliceId, 'create_problem', {
      workspaceId, title: 'Test', description: '...',
    }) as { problemId: string };
    const initial = structuredClone((await storage.getProblem(workspaceId, problemId))!);
    await expect(handler.handle(aliceId, 'update_problem', {
      workspaceId, problemId, status,
    })).rejects.toThrow('Verified completion requires a celld workspace');
    expect(await storage.getProblem(workspaceId, problemId)).toEqual(initial);

    const legacy = { ...initial, status, resolution: 'Previously saved record' };
    await storage.saveProblem(structuredClone(legacy));
    await expect(handler.handle(bobId, 'claim_problem', {
      workspaceId, problemId, branchId: 'late-attempt',
    })).rejects.toThrow(message);
    await expect(handler.handle(aliceId, 'update_problem', {
      workspaceId, problemId, status: 'open',
    })).rejects.toThrow('Verified completion requires a celld workspace');
    expect(await storage.getProblem(workspaceId, problemId)).toEqual(legacy);
  });
});
