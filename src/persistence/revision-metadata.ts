import type { RevisionAnalysis, ThoughtNode, ThoughtNodeId } from './types.js';

/**
 * Project the live links onto v1 export fields. Numbers are presentation
 * data only. In particular, two archived nodes can share a thought number.
 */
export function describeRevisions(
  nodes: ThoughtNode[],
  revisionsOf: (id: ThoughtNodeId) => ThoughtNode[],
) {
  const exported: ThoughtNode[] = nodes.map(node => ({ ...node, revisionMetadata: undefined }));
  const byId = new Map(exported.map(node => [node.id, node]));
  let totalRevisions = 0;
  let totalDistance = 0;
  let mostRevisedThought: RevisionAnalysis['mostRevisedThought'] = null;

  for (const node of exported) {
    // Walk up to a known ancestor, then fill in the path from the root.
    // Loading files out of order or encountering a long chain is fine.
    const path: ThoughtNode[] = [];
    const visiting = new Set<ThoughtNodeId>();
    let current: ThoughtNode | undefined = node;
    while (current && !current.revisionMetadata) {
      if (visiting.has(current.id)) throw new Error('Circular revision detected at ' + current.id);
      visiting.add(current.id);
      path.push(current);
      current = current.revisesNode ? byId.get(current.revisesNode) : undefined;
    }

    while (path.length) {
      const item = path.pop()!;
      const parent = item.revisesNode ? byId.get(item.revisesNode) : undefined;
      const root = item.revisesNode ?? item.id;
      // Preserve chain-<session>-<number> for main history and keep any
      // intermediate components of a legacy ID, including embedded colons.
      const chain = parent?.revisionMetadata?.revisionChainId ?? 'chain-' + root.replace(/:(\d+)$/, '-$1');
      const revisesThought = parent?.data.thoughtNumber ?? item.data.revisesThought ?? null;
      const revisedBy = revisionsOf(item.id).map(n => n.data.thoughtNumber).sort((a, b) => a - b);
      item.revisionMetadata = {
        isOriginal: !item.revisesNode,
        isRevision: !!item.revisesNode,
        revisesThought: item.revisesNode ? revisesThought : null,
        revisedBy,
        revisionDepth: item.revisesNode ? (parent?.revisionMetadata?.revisionDepth ?? 0) + 1 : 0,
        revisionChainId: chain,
      };
    }

    const { isRevision, revisesThought, revisedBy } = node.revisionMetadata!;
    if (isRevision) {
      totalRevisions++;
      if (revisesThought !== null) totalDistance += Math.abs(node.data.thoughtNumber - revisesThought);
    } else if (revisedBy.length > (mostRevisedThought?.revisionCount ?? 0)) {
      mostRevisedThought = { thoughtNumber: node.data.thoughtNumber, revisionCount: revisedBy.length };
    }
  }

  const revisionAnalysis: RevisionAnalysis = {
    totalRevisions,
    mostRevisedThought,
    avgTemporalDistance: totalRevisions ? Math.round(totalDistance * 10 / totalRevisions) / 10 : 0,
    revisionDensity: nodes.length ? Math.round(totalRevisions * 1000 / nodes.length) / 10 : 0,
  };
  return { nodes: exported, revisionAnalysis };
}
