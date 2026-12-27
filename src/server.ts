import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { BookOrbit, BookOrbitError, readBookOrbitConnection } from './bookorbit.ts';
import { loadConfig, saveConfig, queueSource, type SavedConfig } from './config.ts';
import { Accounts, sessionCookie, type Connection } from './accounts.ts';
import { Store, ActionError, ConflictError, OWNER_ACCOUNT, savedSource, type Action } from './store.ts';

const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const appVersion: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/account', ['account.html', 'text/html; charset=utf-8']],
  ['/account.js', ['account.js', 'text/javascript; charset=utf-8']],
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
    case 'skip_one':
    case 'remove':
    case 'restore': return { type: value.type, id: id('id') };
    case 'refine':
    case 'pause': return { type: value.type };
    case 'retry': return { type: 'retry' };
    default: throw new ActionError('Unknown queue action.');
  }
}

function textField(value: Record<string, unknown>, key: string): string {
  if (typeof value[key] !== 'string') throw new ActionError(`Missing ${key}.`);
  return value[key];
}

function existingDatabase(path: string) {
  if (!existsSync(path)) return { accounts: false, initialized: false, queue: false };
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const table = (name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
    const accounts = table('accounts');
    return { accounts, initialized: accounts && Boolean(db.prepare('SELECT 1 FROM accounts LIMIT 1').get()), queue: table('settings') };
  } finally { db.close(); }
}

export function createApp(env: NodeJS.ProcessEnv = process.env) {
  const dataDir = env.DATA_DIR ?? 'data';
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const dbPath = join(dataDir, 'cover-call.sqlite');
  const existing = existingDatabase(dbPath);
  const enabled = existing.accounts || Boolean(env.COVER_CALL_ADMIN_PASSWORD || env.COVER_CALL_SECRET);
  if (enabled && !existing.initialized && !env.COVER_CALL_ADMIN_PASSWORD) throw new Error('Set COVER_CALL_ADMIN_PASSWORD to create the initial administrator.');
  let legacy = existing.initialized ? null : loadConfig(dataDir, env);
  if (enabled && existing.queue && !existing.initialized && !legacy) throw new Error('Set BOOKORBIT_URL, BOOKORBIT_API_KEY and BOOKORBIT_LIBRARY_IDS to retain the existing queue.');
  const accounts = enabled ? new Accounts(dbPath, env.COVER_CALL_SECRET ?? '') : undefined;
  const stores = new Map<string, Store>();
  try {
    if (legacy) stores.set(OWNER_ACCOUNT, new Store(dbPath, queueSource(legacy)));
    if (accounts && !accounts.hasAccounts()) {
      accounts.bootstrap(env.COVER_CALL_ADMIN_USERNAME ?? 'admin', env.COVER_CALL_ADMIN_PASSWORD!, legacy ?? undefined);
    }
  } catch (error) {
    accounts?.close();
    for (const store of stores.values()) store.close();
    throw error;
  }
  const hosts = new Set((env.APP_ALLOWED_HOSTS ?? 'localhost,127.0.0.1,[::1]').split(',').map(h => h.trim().toLowerCase()));
  const refreshing = new Map<string, Promise<void>>();
  function storeFor(connection: Connection) {
    let store = stores.get(connection.id);
    if (!store) {
      store = new Store(dbPath, queueSource(connection), connection.id);
      stores.set(connection.id, store);
    }
    return store;
  }
  function refresh(store: Store, orbit: BookOrbit): Promise<void> {
    const pending = refreshing.get(store.accountId);
    if (pending) return pending;
    const work = (async () => {
      try { store.sync(await orbit.books()); }
      catch (error) {
        const reason = error instanceof BookOrbitError ? error.message : 'Unexpected refresh error.';
        console.error(JSON.stringify({ event: 'bookorbit_refresh_failed', host: new URL(orbit.config.url).host, reason }));
        store.failedRefresh(error instanceof BookOrbitError ? error.message : 'Could not complete the refresh.');
      }
    })().finally(() => { refreshing.delete(store.accountId); });
    refreshing.set(store.accountId, work);
    return work;
  }
  const snapshot = (store: Store) => {
    const state = store.snapshot();
    if (!accounts) return state;
    return { ...state, scope: store.accountId, queue: state.queue.map(book => ({ ...book, cover: book.cover ? `${book.cover}&scope=${encodeURIComponent(store.accountId)}` : null })) };
  };
  const secure = env.COVER_CALL_SECURE_COOKIE === 'true';

  const originalSource = !accounts && !legacy && existing.queue ? savedSource(dbPath) : null;
  const settingsCode = randomBytes(16).toString('hex');
  let setupCode = accounts || legacy ? null : randomBytes(16).toString('hex');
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
    if (editing !== !!legacy) return sendJSON(res, 409, { error: editing ? 'Complete setup first.' : 'Cover Call is already configured.' });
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
          const reuseKey = editing && legacy && !value.key && url.replace(/\/+$/, '') === legacy.url;
          connection = readBookOrbitConnection({ BOOKORBIT_URL: url, BOOKORBIT_API_KEY: reuseKey ? legacy!.key : value.key, BOOKORBIT_PAGE_SIZE: env.BOOKORBIT_PAGE_SIZE ?? (legacy ? String(legacy.pageSize) : undefined) });
        } catch { throw new ActionError('Enter a valid HTTP(S) base URL and dedicated API key.'); }
        const source = legacy ? queueSource(legacy) : originalSource;
        const previousURL = legacy?.url ?? originalSource;
        if (previousURL && (connection.url !== previousURL || (legacy && connection.key !== legacy.key)) && value.sameAccount !== true) {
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
      const pending = refreshing.get(OWNER_ACCOUNT);
      if (pending) await pending;
      const store = stores.get(OWNER_ACCOUNT) ?? new Store(dbPath, queueSource(candidate));
      try { saveConfig(dataDir, candidate, editing); }
      catch (error) { if (!editing) store.close(); throw error; }
      legacy = candidate;
      stores.set(OWNER_ACCOUNT, store);
      if (setupCode) console.log(`Cover Call settings code: ${settingsCode}`);
      setupCode = null;
      clearDraft();
      store.sync(books);
      return sendJSON(res, 200, store.snapshot());
    } finally { setupBusy = false; }
  }


  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    let queueStore: Store | undefined;
    try {
      if (!hosts.has(hostName(req.headers.host ?? '') ?? '')) return sendJSON(res, 403, { error: 'This host is not allowed.' });
      if (!req.url?.startsWith('/') || req.url.startsWith('//')) return sendJSON(res, 400, { error: 'Invalid request.' });
      const url = new URL(req.url, 'http://local');
      const path = url.pathname;
      if (req.method === 'GET') {
        if (path === '/health') return sendJSON(res, 200, { ok: true });
        const asset = assets.get(path);
        if (asset) {
          const [file, type] = asset;
          const data = readFileSync(join(publicDir, file));
          res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
          res.end(file.endsWith('.html') ? data.toString('utf8').replace('{{version}}', appVersion) : data);
          return;
        }
      }
      if (req.method === 'POST' && !sameOrigin(req)) return sendJSON(res, 403, { error: 'Cross-origin requests are forbidden.' });
      const value = req.method === 'POST' && path.startsWith('/api/') ? await body(req) : {};
      const token = req.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith('cover_call_session='))?.slice('cover_call_session='.length) ?? '';
      const account = accounts?.session(token);
      if (path === '/api/session' && req.method === 'GET') {
        const connection = account && accounts?.connection(account.id);
        return sendJSON(res, 200, { enabled, account: account ?? null, connected: Boolean(connection), scope: connection?.id ?? null });
      }
      if (accounts) {
        if (path === '/api/login' && req.method === 'POST') {
          const session = accounts.login(textField(value, 'username'), textField(value, 'password'), req.socket.remoteAddress ?? 'unknown');
          if (!session) return sendJSON(res, 401, { error: 'Incorrect username or password.' });
          if (token) accounts.logout(token);
          res.setHeader('Set-Cookie', sessionCookie(session, secure));
          return sendJSON(res, 200, { ok: true });
        }
        if (!account) return sendJSON(res, 401, { error: 'Sign in to Cover Call.' });
        if (path === '/api/logout' && req.method === 'POST') {
          accounts.logout(token);
          res.setHeader('Set-Cookie', sessionCookie('', secure, true));
          return sendJSON(res, 200, { ok: true });
        }
        if (path === '/api/account' && req.method === 'GET') {
          const connection = accounts.connection(account.id);
          return sendJSON(res, 200, { account, servers: accounts.servers(), connections: accounts.savedConnections(account.id), activeServer: connection?.serverId ?? null });
        }
        if (path === '/api/account/password' && req.method === 'POST') {
          accounts.changePassword(account, textField(value, 'current'), textField(value, 'password'));
          res.setHeader('Set-Cookie', sessionCookie('', secure, true));
          return sendJSON(res, 200, { ok: true });
        }
        if (path.startsWith('/api/admin/')) {
          if (account.role !== 'admin') return sendJSON(res, 403, { error: 'Administrator access required.' });
          if (path === '/api/admin/users' && req.method === 'GET') return sendJSON(res, 200, { users: accounts.users() });
          if (path === '/api/admin/servers' && req.method === 'GET') return sendJSON(res, 200, { servers: accounts.servers(true) });
          if (req.method === 'POST') {
            if (path === '/api/admin/users') accounts.createUser(textField(value, 'username'), textField(value, 'password'), value.role);
            else if (path === '/api/admin/servers') accounts.addServer(textField(value, 'name'), textField(value, 'url'));
            else if (path === '/api/admin/server-status' || path === '/api/admin/user-status') {
              const id = textField(value, 'id');
              if (typeof value.disabled !== 'boolean') throw new ActionError('Missing account or server status.');
              if (id === account.id) throw new ActionError('You cannot disable your own account.');
              if (path.endsWith('user-status')) accounts.setUserDisabled(id, value.disabled);
              else accounts.setServerDisabled(id, value.disabled);
            } else if (path === '/api/admin/password') {
              const id = textField(value, 'id');
              if (id === account.id) throw new ActionError('Use your account password settings.');
              accounts.resetPassword(id, textField(value, 'password'));
            } else return sendJSON(res, 404, { error: 'Not found.' });
            return sendJSON(res, 200, { ok: true });
          }
        }
        if (req.method === 'POST' && (path === '/api/account/libraries' || path === '/api/account/connection')) {
          const serverId = textField(value, 'serverId');
          const selected = accounts.server(serverId);
          if (!selected) throw new ActionError('Choose an available BookOrbit server.');
          const previous = accounts.connection(account.id, serverId);
          const key = textField(value, 'key').trim() || previous?.key;
          if (!key || /[\r\n]/.test(key)) throw new ActionError('Enter your BookOrbit API key.');
          const orbit = new BookOrbit({ url: selected.url, key, libraryIds: [], pageSize: previous?.pageSize ?? 100 });
          const libraries = await orbit.libraries();
          if (!accounts.session(token) || !accounts.server(serverId)) return sendJSON(res, 403, { error: 'Your account or server access changed.' });
          if (path.endsWith('/libraries')) return sendJSON(res, 200, { libraries });
          if (!Array.isArray(value.libraryIds) || !value.libraryIds.length || !value.libraryIds.every(id => typeof id === 'number' && libraries.some(library => library.id === id))) throw new ActionError('Select at least one available library.');
          const current = accounts.connection(account.id, serverId);
          if (current && refreshing.has(current.id)) return sendJSON(res, 409, { error: 'Wait until the current refresh finishes and try again.' });
          accounts.configureConnection(account.id, serverId, key, [...new Set(value.libraryIds as number[])], orbit.config.pageSize);
          return sendJSON(res, 200, { ok: true });
        }
      }
      if (!accounts) {
        if (req.method === 'GET' && path === '/api/setup/status') return sendJSON(res, 200, { configured: !!legacy, existingQueue: !legacy && !!originalSource });
        if (req.method === 'GET' && path === '/api/settings/current' && legacy) return sendJSON(res, 200, { url: legacy.url, libraryIds: legacy.libraryIds });
        if (req.method === 'POST' && ['/api/setup/discover', '/api/setup/finish', '/api/settings/discover', '/api/settings/finish'].includes(path)) return await setup(path, value, res);
      }
      const connection = accounts && account ? accounts.connection(account.id) : legacy ? { ...legacy, id: OWNER_ACCOUNT, serverId: OWNER_ACCOUNT } : undefined;
      if (!connection) return sendJSON(res, path.startsWith('/api/cover/') ? 404 : 409, { error: accounts ? 'Connect your BookOrbit account first.' : 'Complete Cover Call setup first.' });
      const store = queueStore = storeFor(connection);
      const orbit = new BookOrbit(connection);
      if (req.method === 'GET') {
        if (path === '/api/state') return sendJSON(res, 200, snapshot(store));
        const cover = /^\/api\/cover\/([1-9]\d*)$/.exec(path);
        if (cover) {
          const id = Number(cover[1]);
          if (!Number.isSafeInteger(id) || !store.cover(id) || (accounts && url.searchParams.get('scope') !== connection.id)) return sendJSON(res, 404, { error: 'Cover unavailable.' });
          const image = await orbit.cover(id);
          if (accounts && (!accounts.session(token) || accounts.connection(account!.id)?.id !== connection.id)) return sendJSON(res, 403, { error: 'Your account or server access changed.' });
          if (!image) return sendJSON(res, 404, { error: 'Cover unavailable.' });
          res.writeHead(200, { 'Content-Type': image.type, 'Cache-Control': accounts ? 'no-store' : 'private, max-age=3600', 'Content-Length': image.data.length });
          res.end(image.data);
          return;
        }
      }
      if (req.method === 'POST' && path === '/api/settings/reset-ranking') {
        if (accounts && account) {
          if (value.scope !== connection.id) return sendJSON(res, 409, { error: 'Your connection changed. Reload Cover Call.' });
          accounts.verifyPassword(account, textField(value, 'password'));
        } else if (!validSecret(value.code, settingsCode)) return sendJSON(res, 403, { error: 'Invalid settings code. Check the Cover Call logs.' });
        if (value.confirmation !== 'RESET') throw new ActionError('Type RESET to confirm your choice.');
        if (typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision)) throw new ActionError('Missing queue revision.');
        if (setupBusy || refreshing.has(connection.id)) return sendJSON(res, 409, { error: 'Cover Call is busy. Please wait and retry.' });
        store.resetRanking(value.revision);
        return sendJSON(res, 200, snapshot(store));
      }
      if (req.method === 'POST' && (path === '/api/refresh' || path === '/api/action')) {
        const latest = accounts ? accounts.connection(account!.id) : connection;
        if (!latest || (accounts && (value.scope !== connection.id || latest.id !== connection.id || !accounts.session(token)))) return sendJSON(res, 409, { error: 'Your account or connection changed. Reload Cover Call.' });
        if (path === '/api/refresh') {
          if (setupBusy) return sendJSON(res, 409, { error: 'Connection settings are being tested or saved. Please wait.' });
          await refresh(store, new BookOrbit(latest));
          if (accounts && (!accounts.session(token) || accounts.connection(account!.id)?.id !== connection.id)) return sendJSON(res, 409, { error: 'Your account or connection changed. Reload Cover Call.' });
          return sendJSON(res, 200, snapshot(store));
        }
        if (typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision)) throw new ActionError('Missing queue revision.');
        store.action(value.revision, parseAction(value));
        return sendJSON(res, 200, snapshot(store));
      }
      return sendJSON(res, 404, { error: 'Not found.' });
    } catch (error) {
      if (error instanceof ConflictError && queueStore) return sendJSON(res, 409, { error: error.message, state: snapshot(queueStore) });
      if (error instanceof BookOrbitError) return sendJSON(res, accounts ? 400 : 502, { error: error.message });
      if (error instanceof ActionError) return sendJSON(res, 400, { error: error.message });
      // Upstream errors and request headers are intentionally never logged or returned verbatim.
      console.error('Request failed.');
      if (!res.headersSent) sendJSON(res, 500, { error: 'An internal error occurred.' });
      else res.end();
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  server.once('listening', () => {
    if (!accounts) console.log(`Cover Call ${setupCode ? 'setup' : 'settings'} code: ${setupCode ?? settingsCode}`);
  });
  server.once('close', () => { clearDraft(); for (const store of stores.values()) store.close(); accounts?.close(); });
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
    console.error(error instanceof Error && /^(Set (BOOKORBIT|COVER_CALL)|BOOKORBIT_|This database|Could not read saved BookOrbit|PORT)/.test(error.message) ? error.message : 'Cover Call could not start. Check the configuration and data directory.');
    process.exitCode = 1;
  }
}
