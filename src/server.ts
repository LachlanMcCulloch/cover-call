import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { BookOrbit, BookOrbitError, readBookOrbitConnection } from './bookorbit.ts';
import { loadConfig, saveConfig, queueSource, type SavedConfig } from './config.ts';
import { Store, ActionError, ConflictError, savedSource, type Action } from './store.ts';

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
  const dataDir = env.DATA_DIR ?? 'data';
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const database = join(dataDir, 'cover-call.sqlite');
  let config = loadConfig(dataDir, env);
  let active = config ? { orbit: new BookOrbit(config), store: new Store(database, queueSource(config)) } : null;
  const originalSource = active ? null : savedSource(database);
  const settingsCode = randomBytes(16).toString('hex');
  let setupCode = active ? null : randomBytes(16).toString('hex');
  let setupBusy = false;
  let draft: { ticket: string; config: SavedConfig; editing: boolean } | null = null;
  let draftTimer: ReturnType<typeof setTimeout> | undefined;
  function clearDraft() {
    draft = null;
    clearTimeout(draftTimer);
  }
  function validSecret(submitted: unknown, expected: string | null) {
    return typeof submitted === 'string' && expected !== null && submitted.length === expected.length
      && Buffer.byteLength(submitted) === expected.length && timingSafeEqual(Buffer.from(submitted), Buffer.from(expected));
  }

  async function setup(path: string, value: Record<string, unknown>, res: ServerResponse) {
    const editing = path.startsWith('/api/settings/');
    if (editing !== !!active) return sendJSON(res, 409, { error: editing ? 'Complete setup first.' : 'Cover Call is already configured.' });
    if (setupBusy) return sendJSON(res, 409, { error: 'Connection settings are being tested or saved. Please wait.' });
    setupBusy = true;
    try {
      if (path.endsWith('/discover')) {
        if (!validSecret(value.code, editing ? settingsCode : setupCode)) return sendJSON(res, 403, { error: `Invalid ${editing ? 'settings' : 'setup'} code. Check the Cover Call logs.` });
        clearDraft();
        if (typeof value.url !== 'string' || typeof value.key !== 'string') throw new ActionError('Enter the BookOrbit server URL and API key.');
        let connection;
        try {
          const url = value.url.trim();
          const reuseKey = editing && config && !value.key && url.replace(/\/+$/, '') === config.url;
          connection = readBookOrbitConnection({ BOOKORBIT_URL: url, BOOKORBIT_API_KEY: reuseKey ? config!.key : value.key, BOOKORBIT_PAGE_SIZE: env.BOOKORBIT_PAGE_SIZE ?? (config ? String(config.pageSize) : undefined) });
        } catch { throw new ActionError('Enter a valid HTTP(S) base URL and dedicated API key.'); }
        const source = config ? queueSource(config) : originalSource;
        const previousURL = config?.url ?? originalSource;
        if (previousURL && (connection.url !== previousURL || (config && connection.key !== config.key)) && value.sameAccount !== true) {
          throw new ActionError('Confirm that this is the same BookOrbit instance and account to retain your queue.');
        }
        const candidate: SavedConfig = { ...connection, libraryIds: [], ...(source && source !== connection.url ? { queueSource: source } : {}), ...(editing ? { managed: true } : {}) };
        const libraries = await new BookOrbit(candidate).libraries();
        if (!libraries.length) throw new ActionError('This key cannot access any libraries. Check its library permissions.');
        const ticket = randomBytes(32).toString('hex');
        draft = { ticket, config: { ...candidate, libraryIds: libraries.map(library => library.id) }, editing };
        draftTimer = setTimeout(clearDraft, 10 * 60 * 1000);
        draftTimer.unref();
        return sendJSON(res, 200, { ticket, libraries });
      }
      if (!draft || draft.editing !== editing || !validSecret(value.ticket, draft.ticket)) return sendJSON(res, 403, { error: 'Setup session expired or invalid. Connect to BookOrbit again.' });
      const ids = value.libraryIds;
      if (!Array.isArray(ids) || !ids.length || !ids.every(id => draft!.config.libraryIds.includes(id))) throw new ActionError('Select at least one available library.');
      const candidate = { ...draft.config, libraryIds: [...new Set<number>(ids)].sort((a, b) => a - b) };
      const orbit = new BookOrbit(candidate);
      const available = await orbit.libraries();
      if (!candidate.libraryIds.every(id => available.some(library => library.id === id))) {
        throw new ActionError('Library access changed. Connect to BookOrbit again.');
      }
      const books = await orbit.books();
      if (refreshing) await refreshing;
      const store = active?.store ?? new Store(database, queueSource(candidate));
      try { saveConfig(dataDir, candidate, editing); }
      catch (error) { if (!editing) store.close(); throw error; }
      config = candidate;
      active = { orbit, store };
      if (setupCode) console.log(`Cover Call settings code: ${settingsCode}`);
      setupCode = null;
      clearDraft();
      store.sync(books);
      return sendJSON(res, 200, store.snapshot());
    } finally { setupBusy = false; }
  }

  const hosts = new Set((env.APP_ALLOWED_HOSTS ?? 'localhost,127.0.0.1,[::1]').split(',').map(h => h.trim().toLowerCase()));
  let refreshing: Promise<void> | null = null;
  function refresh({ orbit, store }: NonNullable<typeof active>): Promise<void> {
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
        if (path === '/api/setup/status') return sendJSON(res, 200, { configured: !!active, existingQueue: !active && !!originalSource });
        if (path === '/api/settings/current' && config) return sendJSON(res, 200, { url: config.url, libraryIds: config.libraryIds });
        if (path === '/api/state') {
          if (!active) return sendJSON(res, 409, { error: 'Complete Cover Call setup first.' });
          return sendJSON(res, 200, active.store.snapshot());
        }
        const cover = /^\/api\/cover\/([1-9]\d*)$/.exec(path);
        if (cover) {
          const id = Number(cover[1]);
          if (!active || !Number.isSafeInteger(id) || !active.store.cover(id)) return sendJSON(res, 404, { error: 'Cover unavailable.' });
          const image = await active.orbit.cover(id);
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
      if (req.method === 'POST' && (['/api/setup/discover', '/api/setup/finish', '/api/settings/discover', '/api/settings/finish'].includes(path))) {
        if (!sameOrigin(req)) return sendJSON(res, 403, { error: 'Cross-origin requests are forbidden.' });
        return await setup(path, await body(req), res);
      }
      if (req.method === 'POST' && path === '/api/settings/reset-ranking') {
        if (!sameOrigin(req)) return sendJSON(res, 403, { error: 'Cross-origin requests are forbidden.' });
        if (!active) return sendJSON(res, 409, { error: 'Complete Cover Call setup first.' });
        const value = await body(req);
        if (!validSecret(value.code, settingsCode)) return sendJSON(res, 403, { error: 'Invalid settings code. Check the Cover Call logs.' });
        if (value.confirmation !== 'RESET') throw new ActionError('Type RESET to confirm your choice.');
        if (typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision)) throw new ActionError('Missing queue revision.');
        if (setupBusy || refreshing) return sendJSON(res, 409, { error: 'Cover Call is busy. Please wait and retry.' });
        return sendJSON(res, 200, active.store.resetRanking(value.revision));
      }
      if (req.method === 'POST' && (path === '/api/refresh' || path === '/api/action')) {
        if (!sameOrigin(req)) return sendJSON(res, 403, { error: 'Cross-origin requests are forbidden.' });
        if (!active) return sendJSON(res, 409, { error: 'Complete Cover Call setup first.' });
        const value = await body(req);
        if (path === '/api/refresh') {
          if (setupBusy) return sendJSON(res, 409, { error: 'Connection settings are being tested or saved. Please wait.' });
          await refresh(active);
          return sendJSON(res, 200, active.store.snapshot());
        }
        if (typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision)) throw new ActionError('Missing queue revision.');
        return sendJSON(res, 200, active.store.action(value.revision, parseAction(value)));
      }
      return sendJSON(res, 404, { error: 'Not found.' });
    } catch (error) {
      if (error instanceof ConflictError && active) return sendJSON(res, 409, { error: error.message, state: active.store.snapshot() });
      if (error instanceof ActionError) return sendJSON(res, 400, { error: error.message });
      if (error instanceof BookOrbitError) return sendJSON(res, 502, { error: error.message });
      // Upstream errors and request headers are intentionally never logged or returned verbatim.
      console.error('Request failed.');
      if (!res.headersSent) sendJSON(res, 500, { error: 'An internal error occurred.' });
      else res.end();
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  server.once('listening', () => {
    if (setupCode) console.log(`Cover Call setup code: ${setupCode}`);
    else console.log(`Cover Call settings code: ${settingsCode}`);
  });
  server.once('close', () => { clearDraft(); active?.store.close(); });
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
