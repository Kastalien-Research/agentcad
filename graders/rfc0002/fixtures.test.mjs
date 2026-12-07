import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { readCellJournal } from './fixtures.mjs';

const workspaceId = 'ws-oracle';
const rows = Array.from({ length: 37 }, (_, index) => ({
  eventId: 'opaque-event-' + index, workspaceId, sequence: index + 1,
}));

async function oracle(t, makePage) {
  const requests = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    requests.push(url.pathname + url.search);
    response.setHeader('Content-Type', 'application/json');
    const path = '/v1/workspaces/' + workspaceId + '/';
    if (url.pathname === path + 'snapshot') {
      response.end(JSON.stringify({ workspaceId, maxSequence: rows.length, state: { workspace: { id: workspaceId } } }));
    } else if (url.pathname === path + 'events') {
      const after = Number(url.searchParams.get('after'));
      const limit = Number(url.searchParams.get('limit'));
      response.end(JSON.stringify(makePage(after, limit)));
    } else {
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const ctx = { cellUrls: ['http://127.0.0.1:' + server.address().port], record() {} };
  return { read: () => readCellJournal(ctx, workspaceId), requests };
}

function page(events) {
  return { events, count: events.length };
}

test('independent oracle reads every page in committed order', async t => {
  const source = await oracle(t, (after, limit) => page(rows.slice(after, after + limit)));
  assert.deepEqual(await source.read(), rows);
  assert.deepEqual(source.requests, [
    '/v1/workspaces/ws-oracle/snapshot',
    '/v1/workspaces/ws-oracle/events?after=0&limit=32',
    '/v1/workspaces/ws-oracle/events?after=32&limit=5',
  ]);
});

test('independent oracle rejects silent truncation before the committed head', async t => {
  const source = await oracle(t, (after, limit) => page(after === 0 ? rows.slice(0, limit) : []));
  await assert.rejects(source.read(), /incomplete or oversized page/);
});

test('independent oracle rejects a plausible event from another workspace', async t => {
  const source = await oracle(t, () => page([{ ...rows[0], workspaceId: 'other' }]));
  await assert.rejects(source.read(), /another workspace/);
});
