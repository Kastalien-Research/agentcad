// Independent decoder for the Markdown data in the model request. Ignore prose
// around records. Compare complete fields, multiplicity, scope and record IDs.
import assert from 'node:assert/strict';

export interface ExpectedDecision {
  id: string;
  modules: string[];
  statement: string;
  rationale: string;
  reversal: string;
}

export function verifyContext(text: string, expected: ExpectedDecision[]): void {
  const headings = [...text.matchAll(/^### \[(D-\d{4})\] /gm)];
  const actual = headings.map(({ 0: heading, 1: id, index }) => {
    const body = text.slice(index! + heading.length);
    const end = body.indexOf('\n\n---');
    assert.ok(end >= 0, 'incomplete record ' + id);
    const [statement, metadata] = body.slice(0, end).split('\n\n_Applies to: ');
    const [scope, fields] = metadata.split('_\n\n**Rationale:** ');
    const [rationale, reversal] = fields.split('\n\n**Reversal conditions:** ');
    return { id, modules: scope.replace(/ \(provisional\)$/, '').split(', '), statement,
      rationale, reversal: reversal === '_none recorded_' ? '' : reversal };
  });
  const byId = (a: ExpectedDecision, b: ExpectedDecision) => a.id.localeCompare(b.id);
  assert.deepEqual(actual.sort(byId), [...expected].sort(byId));
}

/** Reassemble transport frames from the observed tool results, ignoring client explanations. */
export function joinFrames(results: string[]): string {
  if (results.length === 1) return results[0];
  let context = '';
  let total: number | undefined;
  for (const result of results) {
    const frame = /^\[decision-wiki (\d+):(\d+)\/(\d+)\]\n/m.exec(result);
    assert.ok(frame);
    const [, start, end, size] = frame.map(Number);
    assert.equal(start, context.length);
    total ??= size;
    assert.equal(size, total);
    context += result.slice(frame.index + frame[0].length);
    assert.equal(context.length, end);
  }
  assert.equal(context.length, total);
  return context;
}
