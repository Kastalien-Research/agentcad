import { describe, expect, it } from 'vitest';
import type { HubStorage } from '../../hub/hub-types.js';
import type { BackendRegistry } from '../backend-registry.js';
import type { CellTransport } from '../client.js';
import { createHubReadModel } from '../read-model.js';
import { buildCommand, createTestCell } from './helpers.js';

function observer(getAgents: HubStorage['getAgents']) {
  const cell = createTestCell();
  cell.accept(
    buildCommand({ operation: 'create_workspace', actorId: 'one', payload: { name: 'A', description: 'B' } }),
  );
  cell.accept(buildCommand({ operation: 'join_workspace', actorId: 'two', payload: {} }));
  return createHubReadModel({
    hubStorage: { getAgents } as HubStorage,
    registry: { get: async () => ({ status: 'active' }) } as BackendRegistry,
    transport: { snapshot: async () => ({ state: cell.state(), revision: 2, maxSequence: 2 }) } as CellTransport,
  });
}

describe('celld workspace observers', () => {
  it('uses registered display names but keeps cell membership, role and identity authoritative', async () => {
    const registeredAt = '2026-08-06T00:00:00Z';
    const model = observer(async () => [
      {
        agentId: 'one',
        name: 'Alpha',
        registeredAt,
        role: 'contributor',
        clientInfo: 'private',
        ownerPrincipal: 'private',
      },
      { agentId: 'three', name: 'Outside', registeredAt, role: 'contributor' },
    ]);
    const snapshot = await model.workspaceSnapshot('ws-1');
    expect(snapshot?.agents).toMatchObject([
      { agentId: 'one', name: 'Alpha', role: 'coordinator' },
      { agentId: 'two', name: 'two', role: 'contributor' },
    ]);
    expect(snapshot?.agents[0]).not.toHaveProperty('clientInfo');
    expect(snapshot?.agents[0]).not.toHaveProperty('ownerPrincipal');
    expect(snapshot?.agents[0]).not.toHaveProperty('registeredAt');
  });

  it('still serves the cell if identity metadata is unavailable', async () => {
    const model = observer(async () => {
      throw new Error('registry unavailable');
    });
    expect((await model.workspaceSnapshot('ws-1'))?.agents.map((a) => a.name)).toEqual(['one', 'two']);
  });
});
