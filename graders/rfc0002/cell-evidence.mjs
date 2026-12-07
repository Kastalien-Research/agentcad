import assert from 'node:assert/strict';
import { nonempty as present } from './evidence.mjs';

export function cellResponse(entry, workspaceId, resource) {
  assert.equal(entry.source, 'verifier', `${resource} requires an independent cell read`);
  assert.equal(entry.request.method, 'GET');
  const url = new URL(entry.request.url);
  assert.ok(['http:', 'https:'].includes(url.protocol), 'expected a direct cell HTTP read');
  assert.equal(url.pathname, `/v1/workspaces/${encodeURIComponent(workspaceId)}/${resource}`);
  assert.equal(entry.response.status, 200);
  return entry.response.body;
}

// Page the captured cell endpoint independently of the adapter. maxSequence
// comes from the final atomic cell snapshot; it also detects a missing tail.
export function capturedJournal(entries, workspaceId, finalSnapshot) {
  const rows = [];
  const eventIds = new Set();
  for (const entry of entries.filter(entry => entry.kind === 'cell-events')) {
    assert.ok(entry.seq > finalSnapshot.seq, 'enumerate the journal after final readback');
    const url = new URL(entry.request.url);
    assert.equal(Number(url.searchParams.get('after') ?? 0), rows.length, 'journal page boundary');
    assert.equal(url.origin, finalSnapshot.origin, 'journal and final snapshot must come from the same cell');
    const body = cellResponse(entry, workspaceId, 'events');
    assert.ok(Array.isArray(body.events));
    assert.equal(body.count, body.events.length);
    for (const row of body.events) {
      assert.equal(row.workspaceId, workspaceId);
      assert.equal(row.sequence, rows.length + 1, 'cell journal must be contiguous from creation');
      present(row.eventId, 'cell event ID');
      present(row.commandId, 'cell command ID');
      present(row.actor?.agentId, 'cell actor');
      assert.ok(!eventIds.has(row.eventId), 'cell event ID reused');
      eventIds.add(row.eventId);
      rows.push(row);
    }
  }
  assert.equal(rows.length, finalSnapshot.body.maxSequence, 'cell journal stopped before the final head');
  return rows;
}
