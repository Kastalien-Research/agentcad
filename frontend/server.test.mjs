import { createServer, get } from 'node:http';
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { createFrontend } from './server.mjs';

const servers = [];
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  servers.push(server);
  return 'http://127.0.0.1:' + server.address().port;
}
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise((resolve) => {
          server.close(resolve);
          server.closeAllConnections();
        }),
    ),
  );
});

async function fixture(options) {
  const reads = [];
  let disconnect;
  const closed = new Promise((resolve) => {
    disconnect = resolve;
  });
  const hubUrl = await listen(
    createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      reads.push([req.method, req.url, body && JSON.parse(body)]);
      if (req.url.startsWith('/events?')) {
        res.on('close', disconnect);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': connected\n\ndata: {"source":"hub"}\n\n');
        return;
      }
      if (req.url.includes('redirect')) return res.writeHead(307, { Location: '/mcp' }).end();
      if (req.url.includes('missing')) return res.writeHead(404).end();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/hub/workspaces')
        return res.end(
          JSON.stringify({
            workspaces: [
              { id: 'a', name: 'Demo', backend: 'celld' },
              { id: 'b', name: 'Second', backend: 'celld' },
            ],
          }),
        );
      if (req.url === '/hub/api') return res.end('{"events":[]}');
      return res.end('{"workspace":{"id":"a"}}');
    }),
  );
  const base = await listen(createFrontend({ hubUrl, ...options }));
  return { base, reads, closed };
}

describe('read-only frontend', () => {
  it('accepts deep links from other sites only as top-level page navigations', async () => {
    const { base, reads } = await fixture();
    const navigate = (path, headers = {}) =>
      new Promise((resolve, reject) => {
        get(
          base + path,
          {
            headers: {
              'sec-fetch-site': 'cross-site',
              'sec-fetch-mode': 'navigate',
              'sec-fetch-dest': 'document',
              ...headers,
            },
          },
          (response) => {
            response.resume();
            resolve(response.statusCode);
          },
        ).on('error', reject);
      });
    expect(await navigate('/?workspace=example&event=23')).toBe(200);
    expect(await navigate('/', { host: 'not-local.example' })).toBe(403);
    expect(await navigate('/', { 'sec-fetch-dest': 'iframe' })).toBe(403);
    expect(await navigate('/api/workspaces')).toBe(403);
    expect(reads).toHaveLength(0);
  });

  it('serves local browser assets, scopes the journal to the configured workspace and never forwards arbitrary queries', async () => {
    const { base, reads } = await fixture({ workspaceId: 'a', agentId: 'private-reader' });
    const page = await fetch(base);
    expect(page.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(await page.text()).toContain('/app.mjs');
    for (const asset of ['app.mjs', 'style.css', 'dm-sans.woff2', 'mark.svg']) {
      expect((await fetch(base + '/' + asset)).ok).toBe(true);
    }
    const { workspaces } = await (await fetch(base + '/api/workspaces')).json();
    expect(workspaces.map((w) => w.journal)).toEqual([true, false]);
    expect(JSON.stringify(workspaces)).not.toContain('private-reader');
    expect((await fetch(base + '/api/workspaces/a/snapshot?workspaceId=b')).ok).toBe(true);
    expect((await fetch(base + '/api/workspaces/a/journal?after=15&operation=claim_problem&agentId=x')).ok).toBe(
      true,
    );
    expect(reads).toEqual([
      ['GET', '/hub/workspaces', ''],
      ['GET', '/hub/workspaces/a/snapshot', ''],
      [
        'POST',
        '/hub/api',
        { agentId: 'private-reader', workspaceId: 'a', operation: 'read_workspace_events', after: 15, limit: 100 },
      ],
    ]);
    expect((await fetch(base + '/api/workspaces/b/journal')).status).toBe(403);
    expect((await fetch(base + '/api/workspaces/a/journal?after=-9')).status).toBe(400);
    expect(reads).toHaveLength(3);
  });

  it('refuses cross-site traffic, writes, redirects, non-public assets and unconfigured membership', async () => {
    const { base, reads } = await fixture();
    expect((await fetch(base + '/api/workspaces/a/journal')).status).toBe(403);
    expect((await fetch(base + '/api/workspaces', { headers: { origin: 'https://outside.example' } })).status).toBe(
      403,
    );
    expect((await fetch(base + '/api/workspaces', { method: 'POST' })).status).toBe(405);
    for (const path of ['/hub/api', '/mcp', '/server.mjs', '/api/workspaces/%2e%2e%2fapi/snapshot', '/.env']) {
      expect((await fetch(base + path)).status).toBe(404);
    }
    expect(reads).toHaveLength(0);
    expect((await fetch(base + '/api/workspaces/redirect/snapshot')).status).toBe(502);
    expect((await fetch(base + '/api/workspaces/missing/snapshot')).status).toBe(404);
    expect(reads).toHaveLength(2);
    expect(() => createFrontend({ agentId: 'a' })).toThrow();
    expect(() => createFrontend({ hubUrl: 'http://localhost/mcp' })).toThrow();
  });

  it('streams workspace events without buffering and releases the upstream when the tab disconnects', async () => {
    const { base, reads, closed } = await fixture();
    const controller = new AbortController();
    const response = await fetch(base + '/api/workspaces/a/events?source=thought', { signal: controller.signal });
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    const { value } = await response.body.getReader().read();
    expect(new TextDecoder().decode(value)).toContain(': connected');
    expect(reads).toEqual([['GET', '/events?source=hub&workspace_id=a', '']]);
    controller.abort();
    await closed;
  });
});
