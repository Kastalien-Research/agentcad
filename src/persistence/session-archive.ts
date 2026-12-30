import type { Session, ThoughtData } from './types.js';

/** Keep v1 archives readable without maintaining a live branch store. */
export function splitHistory(entries: ThoughtData[]) {
  const thoughts: ThoughtData[] = [];
  const branches: Record<string, ThoughtData[]> = Object.create(null);
  for (const entry of entries) {
    if (entry.branchId) (branches[entry.branchId] ??= []).push(entry);
    else thoughts.push(entry);
  }
  return { thoughts, branches };
}

export function formatSession(session: Session, entries: ThoughtData[], format: 'json' | 'markdown') {
  const { thoughts, branches } = splitHistory(entries);
  if (format === 'json') return JSON.stringify({ session, thoughts, branches }, null, 2);

  // Markdown format
  const lines: string[] = [
    `# ${session.title}`,
    '',
    session.description ? `> ${session.description}` : '',
    '',
    `**Tags:** ${session.tags.length > 0 ? session.tags.join(', ') : 'none'}`,
    `**Created:** ${session.createdAt.toISOString()}`,
    `**Updated:** ${session.updatedAt.toISOString()}`,
    '',
    '---',
    '',
    '## Reasoning Chain',
    '',
  ];

  for (const thought of thoughts) {
    lines.push(`### Thought ${thought.thoughtNumber}/${thought.totalThoughts}`);
    if (thought.isRevision) {
      lines.push(`*Revision of thought ${thought.revisesThought}*`);
    }
    lines.push('');
    lines.push(thought.thought);
    lines.push('');
  }

  // Add branches
  if (Object.keys(branches).length > 0) {
    lines.push('---');
    lines.push('');
    lines.push('## Branches');
    lines.push('');

    for (const [branchId, branchThoughts] of Object.entries(branches)) {
      lines.push(`### Branch: ${branchId}`);
      lines.push('');

      for (const thought of branchThoughts) {
        lines.push(`#### Thought ${thought.thoughtNumber}/${thought.totalThoughts}`);
        lines.push('');
        lines.push(thought.thought);
        lines.push('');
      }
    }
  }

  return lines.join('\n');
}
