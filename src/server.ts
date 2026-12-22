import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BookOrbit, BookOrbitError, readBookOrbitConfig } from './bookorbit.ts';
import { Store, ActionError, ConflictError, type Action } from './store.ts';

const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);

function sendJSON(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

function hostName(host: string): string | null {
  try {
    if (!host || /[\s/@?#\\]/.test(host)) return null;
    return new URL(`http://${host}`).hostname.toLowerCase();
  } catch { return null; }
}

function sameOrigin(req: IncomingMessage): boolean {
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = req.headers.origin;
  if (!origin) return true; // CLI and older clients; browser cross-origin JSON requires a preflight.
  try {
    const url = new URL(origin);
    return ['http:', 'https:'].includes(url.protocol) && url.host.toLowerCase() === req.headers.host?.toLowerCase();
  } catch { return false; }
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw new ActionError('Expected a JSON request.');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8192) throw new ActionError('Request is too large.');
    chunks.push(chunk);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch { /* invalid JSON */ }
  throw new ActionError('Invalid JSON request.');
}

function parseAction(value: Record<string, unknown>): Action {
  const id = (key: string) => {
    const number = value[key];
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) throw new ActionError('Invalid book or rank.');
    return number;
  };
  switch (value.type) {
    case 'vote': return { type: 'vote', winner: id('winner') };
    case 'skip': return { type: 'skip' };
    case 'undo': return { type: 'undo' };
    case 'move': return { type: 'move', id: id('id'), rank: id('rank') };
    case 'release': return { type: 'release', id: id('id') };
    case 'retry': return { type: 'retry' };
    default: throw new ActionError('Unknown queue action.');
  }
}

export function createApp(env: NodeJS.ProcessEnv = process.env) {
  const config = readBookOrbitConfig(env);
  const orbit = new BookOrbit(config);
  const dataDir = env.DATA_DIR ?? 'data';
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const store = new Store(join(dataDir, 'cover-call.sqlite'), config.url);
  const hosts = new Set((env.APP_ALLOWED_HOSTS ?? 'localhost,127.0.0.1,[::1]').split(',').map(h => h.trim().toLowerCase()));
  let refreshing: Promise<void> | null = null;
  function refresh(): Promise<void> {
    if (!refreshing) {
      refreshing = (async () => {
        try { store.sync(await orbit.books()); }
        catch (error) {
          const reason = error instanceof BookOrbitError ? error.message : 'Unexpected refresh error.';
          console.error(JSON.stringify({
            event: 'bookorbit_refresh_failed',
            host: new URL(orbit.config.url).host,
            reason,
          }));
          store.failedRefresh(error instanceof BookOrbitError ? error.message : 'Could not complete the refresh.');
        }
      })().finally(() => { refreshing = null; });
    }
    return refreshing;
  }

  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    try {
      if (!hosts.has(hostName(req.headers.host ?? '') ?? '')) return sendJSON(res, 403, { error: 'This host is not allowed.' });
      if (!req.url?.startsWith('/') || req.url.startsWith('//')) return sendJSON(res, 400, { error: 'Invalid request.' });
      const path = new URL(req.url, 'http://local').pathname;
      if (req.method === 'GET') {
        if (path === '/health') return sendJSON(res, 200, { ok: true });
        if (path === '/api/state') return sendJSON(res, 200, store.snapshot());
        const cover = /^\/api\/cover\/([1-9]\d*)$/.exec(path);
        if (cover) {
          const id = Number(cover[1]);
          if (!Number.isSafeInteger(id) || !store.cover(id)) return sendJSON(res, 404, { error: 'Cover unavailable.' });
          const image = await orbit.cover(id);
          if (!image) return sendJSON(res, 404, { error: 'Cover unavailable.' });
          res.writeHead(200, { 'Content-Type': image.type, 'Cache-Control': 'private, max-age=3600', 'Content-Length': image.data.length });
          res.end(image.data);
          return;
        }
        const asset = assets.get(path);
        if (asset) {
          const [file, type] = asset;
          const data = readFileSync(join(publicDir, file));
          res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
          res.end(data);
          return;
        }
      }
      if (req.method === 'POST' && (path === '/api/refresh' || path === '/api/action')) {
        if (!sameOrigin(req)) return sendJSON(res, 403, { error: 'Cross-origin requests are forbidden.' });
        const value = await body(req);
        if (path === '/api/refresh') {
          await refresh();
          return sendJSON(res, 200, store.snapshot());
        }
        if (typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision)) throw new ActionError('Missing queue revision.');
        return sendJSON(res, 200, store.action(value.revision, parseAction(value)));
      }
      return sendJSON(res, 404, { error: 'Not found.' });
    } catch (error) {
      if (error instanceof ConflictError) return sendJSON(res, 409, { error: error.message, state: store.snapshot() });
      if (error instanceof ActionError) return sendJSON(res, 400, { error: error.message });
      // Upstream errors and request headers are intentionally never logged or returned verbatim.
      console.error('Request failed.');
      if (!res.headersSent) sendJSON(res, 500, { error: 'An internal error occurred.' });
      else res.end();
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  server.once('close', () => store.close());
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const server = createApp();
    const host = process.env.LISTEN_HOST ?? process.env.BIND_ADDRESS ?? '127.0.0.1';
    const port = Number(process.env.PORT ?? 8787);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535.');
    server.listen(port, host, () => console.log(`Cover Call listening on ${host}:${port}`));
    server.on('error', () => { console.error('Could not listen on the configured address.'); process.exitCode = 1; });
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => { server.close(); server.closeIdleConnections(); });
    }
  } catch (error) {
    console.error(error instanceof Error && /^(Set BOOKORBIT|BOOKORBIT_|This database|PORT)/.test(error.message) ? error.message : 'Cover Call could not start. Check the configuration and data directory.');
    process.exitCode = 1;
  }
}
