/**
 * Loopback-only observer. No general-purpose proxy, Hub credentials in the
 * browser, registrations, joins or writes. The Hub can be upgraded separately.
 */
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

const types = {
  html: 'text/html; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  svg: 'image/svg+xml',
  woff2: 'font/woff2',
  txt: 'text/plain; charset=utf-8',
};

function json(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function localRequest(req) {
  const port = req.socket.localPort;
  const host = req.headers.host;
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false;
  // Links from the README and chat may open the shell as a new document.
  // No embedding, cross-site subresources or cross-site API requests.
  if (
    req.method === 'GET' &&
    req.headers['sec-fetch-mode'] === 'navigate' &&
    req.headers['sec-fetch-dest'] === 'document' &&
    req.url.split('?')[0] === '/'
  )
    return true;
  return (
    (!req.headers.origin || req.headers.origin === `http://${host}`) &&
    (!req.headers['sec-fetch-site'] || ['same-origin', 'none'].includes(req.headers['sec-fetch-site']))
  );
}

export function createFrontend({ hubUrl = 'http://127.0.0.1:1731', workspaceId, agentId } = {}) {
  const hub = new URL(hubUrl);
  if (
    !['http:', 'https:'].includes(hub.protocol) ||
    hub.username ||
    hub.password ||
    hub.pathname !== '/' ||
    hub.search ||
    hub.hash
  )
    throw new Error('Expected a Hub origin, e.g. http://127.0.0.1:1731');
  if (agentId && !workspaceId) throw new Error('Set UNICOMPLEX_WORKSPACE_ID to scope the journal reader.');

  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    if (!localRequest(req)) return json(res, 403, { error: 'Local requests only' });
    if (req.method !== 'GET') return json(res, 405, { error: 'Read only' });

    const controller = new AbortController();
    res.on('close', () => controller.abort());
    const timeout = setTimeout(() => controller.abort(), 15_000);
    const request = (path, init) =>
      fetch(new URL(path, hub), {
        signal: controller.signal,
        redirect: 'error',
        ...init,
      });

    try {
      const { pathname, searchParams } = new URL(req.url, 'http://localhost');
      const file = pathname === '/' ? '/index.html' : pathname;
      if (/^\/[\w-]+\.(html|mjs|css|svg|woff2|txt)$/.test(file)) {
        const bytes = await readFile(new URL('./public' + file, import.meta.url));
        res.writeHead(200, { 'Content-Type': types[file.split('.').pop()] });
        return res.end(bytes);
      }
      if (pathname === '/api/workspaces') {
        const response = await request('/hub/workspaces');
        if (!response.ok) throw new Error('Hub unavailable');
        const { workspaces } = await response.json();
        return json(res, 200, {
          preferred: workspaceId,
          workspaces: workspaces.map(({ id, name, updatedAt, backend, unreachable }) => ({
            id,
            name,
            updatedAt,
            backend,
            unreachable,
            journal: Boolean(agentId && id === workspaceId && backend === 'celld'),
          })),
        });
      }
      const route = /^\/api\/workspaces\/([a-zA-Z0-9_-]+)\/(snapshot|events|journal)$/.exec(pathname);
      if (!route) return json(res, 404, { error: 'Not found' });
      const [, id, view] = route;
      let response;
      if (view === 'journal') {
        if (!agentId || id !== workspaceId) return json(res, 403, { error: 'No configured journal reader' });
        const after = Number(searchParams.get('after') ?? 0);
        if (!Number.isSafeInteger(after) || after < 0) return json(res, 400, { error: 'Invalid sequence' });
        // A single membership-checked query. Never pass through a caller's
        // agent ID, URL, operation, headers or body.
        response = await request('/hub/api', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ operation: 'read_workspace_events', agentId, workspaceId, after, limit: 100 }),
        });
      } else if (view === 'events') {
        response = await request(`/events?source=hub&workspace_id=${id}`);
      } else {
        response = await request(`/hub/workspaces/${id}/snapshot`);
      }
      const stream = view === 'events';
      const mime = stream ? 'text/event-stream' : 'application/json';
      if (!response.ok || !response.headers.get('content-type')?.startsWith(mime)) {
        controller.abort();
        return json(res, response.status === 404 ? 404 : 502, { error: 'Hub read failed' });
      }
      if (stream) {
        clearTimeout(timeout);
        // A silent connection that missed two Hub keepalives must reconnect.
        res.setTimeout(65_000, () => controller.abort());
      }
      res.writeHead(200, { 'Content-Type': mime });
      await pipeline(response.body, res, { signal: controller.signal });
    } catch (error) {
      if (res.headersSent || res.destroyed) return res.destroy();
      if (error.code === 'ENOENT') return json(res, 404, { error: 'Not found' });
      json(res, 502, { error: 'Could not reach the Unicomplex Hub' });
    } finally {
      clearTimeout(timeout);
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {
    UNICOMPLEX_HUB_URL: hubUrl,
    UNICOMPLEX_WORKSPACE_ID: workspaceId,
    UNICOMPLEX_AGENT_ID: agentId,
    UNICOMPLEX_FRONTEND_PORT: port = '1732',
  } = process.env;
  const server = createFrontend({ hubUrl, workspaceId, agentId });
  server.listen(Number(port), '127.0.0.1', () => {
    console.log(`Unicomplex · http://127.0.0.1:${server.address().port}`);
  });
}
