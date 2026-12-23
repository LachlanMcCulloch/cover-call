import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, statSync, existsSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createApp } from '../src/server.ts';
import { createMock, MOCK_KEY } from '../fixtures/server.ts';

async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server) {
  server.closeAllConnections();
  if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
}

test('first launch validates, imports selected libraries and locks setup across restarts', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'cover-call-setup-'));
  const mock = createMock();
  const mockURL = await listen(mock);
  const env = { DATA_DIR: directory, BOOKORBIT_PAGE_SIZE: '3' };
  const log = t.mock.method(console, 'log', () => {});
  const configPath = join(directory, 'bookorbit.json');
  let server = createApp(env);
  let url = await listen(server);
  const code = String(log.mock.calls[0].arguments[0]).match(/([a-f0-9]{32})$/)![1];
  const api = async (path: string, input?: object, status = 200, headers?: Record<string, string>) => {
    const response = await fetch(url + path, input ? { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(input) } : { headers });
    const raw = await response.text();
    assert.equal(response.status, status, raw);
    assert(!raw.includes(MOCK_KEY), 'API response contains a credential');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return JSON.parse(raw);
  };
  const restart = async (configuration = env) => {
    await close(server);
    server = createApp(configuration);
    url = await listen(server);
  };
  const change = async (input: object) => {
    const response = await fetch(mockURL + '/fixture', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
    assert(response.ok);
  };
  const discover = '/api/setup/discover', finish = '/api/setup/finish', status = '/api/setup/status';
  const credentials = { code, url: mockURL, key: MOCK_KEY };
  try {
    assert.deepEqual(await api(status), { configured: false, existingQueue: false });
    await api('/api/state', undefined, 409);
    await api('/api/refresh', {}, 409);
    await api('/api/action', {}, 409);
    await api(discover, credentials, 403, { Origin: 'https://foreign.invalid' });
    await api(discover, { ...credentials, code: 'wrong' }, 403);
    await api(discover, { ...credentials, url: 'file:///etc/passwd' }, 400);
    await api(discover, { ...credentials, key: 'bad-fixture-key' }, 502);
    const unavailable = createMock();
    const unavailableURL = await listen(unavailable);
    await close(unavailable);
    await api(discover, { ...credentials, url: unavailableURL }, 502);
    assert(!existsSync(configPath));
    const result = await api(discover, credentials);
    assert.deepEqual(result.libraries, [{ id: 1, name: 'Fiction' }, { id: 2, name: 'Non-fiction' }]);
    assert(!existsSync(configPath));
    await api(finish, { ticket: 'invalid', libraryIds: [1] }, 403);
    await api(finish, { ticket: result.ticket, libraryIds: [] }, 400);
    await api(finish, { ticket: result.ticket, libraryIds: [3] }, 400);
    await change({ type: 'fail', page: 1 });
    await api(finish, { ticket: result.ticket, libraryIds: [1] }, 502);
    assert(!existsSync(configPath));
    assert.equal((await api(status)).configured, false);
    await change({ type: 'fail', page: null });
    const imported = await api(finish, { ticket: result.ticket, libraryIds: [1] });
    assert.deepEqual(imported.queue.map((book: { id: number }) => book.id), [101, 102, 103, 104, 105, 106]);
    assert.equal(statSync(configPath).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')).libraryIds, [1]);
    assert.equal((await api(status)).configured, true);
    await api(discover, credentials, 409);
    await api(finish, { ticket: result.ticket, libraryIds: [2] }, 409);
    const voted = await api('/api/action', { type: 'vote', revision: imported.revision, winner: 102 });
    await restart();
    assert.deepEqual(await api('/api/state'), voted);
    await api(discover, credentials, 409);
    assert.equal(log.mock.calls.filter(call => String(call.arguments[0]).includes('setup code:')).length, 1, 'configured instance does not emit a setup code');
    assert(!JSON.stringify(log.mock.calls.map(call => call.arguments)).includes(MOCK_KEY));
    await close(server);
    writeFileSync(configPath, 'malformed');
    assert.throws(() => createApp(env), /saved BookOrbit configuration/);
  } finally {
    await close(server);
    await close(mock);
    rmSync(directory, { recursive: true, force: true });
  }
});

test('legacy environment configuration and wizard migration preserve existing rankings', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'cover-call-legacy-'));
  const mock = createMock();
  const mockURL = await listen(mock);
  const env = { DATA_DIR: directory, BOOKORBIT_PAGE_SIZE: '3' };
  const legacy = { ...env, BOOKORBIT_URL: mockURL, BOOKORBIT_API_KEY: MOCK_KEY, BOOKORBIT_LIBRARY_IDS: '1,2' };
  const log = t.mock.method(console, 'log', () => {});
  let server = createApp(legacy);
  let url = await listen(server);
  const api = async (path: string, payload?: object, status = 200) => {
    const response = await fetch(url + path, payload ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } : {});
    assert.equal(response.status, status);
    return response.json();
  };
  try {
    assert.equal((await api('/api/setup/status')).configured, true);
    assert.equal(log.mock.calls.filter(call => String(call.arguments[0]).includes('setup code:')).length, 0);
    await api('/api/setup/discover', {}, 409);
    const initial = await api('/api/refresh', {});
    const voted = await api('/api/action', { type: 'vote', winner: 102, revision: initial.revision });
    const pinned = await api('/api/action', { type: 'move', id: 106, rank: 1, revision: voted.revision });
    const before = await api('/api/action', { type: 'skip', revision: pinned.revision });
    await close(server);
    assert.throws(() => createApp({ ...env, BOOKORBIT_URL: mockURL }), /BOOKORBIT_API_KEY/);
    assert.throws(() => createApp({ ...legacy, BOOKORBIT_URL: 'http://different.invalid' }), /different BookOrbit URL/);
    server = createApp(env);
    url = await listen(server);
    assert.deepEqual(await api('/api/setup/status'), { configured: false, existingQueue: true });
    const code = String(log.mock.calls.find(call => String(call.arguments[0]).includes('setup code:'))!.arguments[0]).match(/([a-f0-9]{32})$/)![1];
    await api('/api/setup/discover', { code, url: 'http://different.invalid', key: MOCK_KEY }, 400);
    const { ticket } = await api('/api/setup/discover', { code, url: mockURL, key: MOCK_KEY });
    const after = await api('/api/setup/finish', { ticket, libraryIds: [1, 2] });
    for (const field of ['queue', 'matchup', 'comparisons', 'canUndo', 'canRetry']) assert.deepEqual(after[field], before[field]);
    await close(server);
    server = createApp(env);
    url = await listen(server);
    assert.deepEqual(await api('/api/state'), after);
    const undone = await api('/api/action', { type: 'undo', revision: after.revision });
    assert.deepEqual(undone.matchup, pinned.matchup);
    const maintenance = (action: string, input?: Buffer) => spawnSync(process.execPath,
      ['--disable-warning=ExperimentalWarning', 'src/maintenance.ts', action], { env, input });
    const backup = maintenance('backup');
    assert.equal(backup.status, 0);
    assert(!backup.stdout.includes(Buffer.from(MOCK_KEY)));
    await close(server);
    assert.equal(maintenance('restore', backup.stdout).status, 0);
    server = createApp(env);
    url = await listen(server);
    assert.deepEqual(await api('/api/state'), undone);
  } finally {
    await close(server);
    await close(mock);
    rmSync(directory, { recursive: true, force: true });
  }
});

test('protected connection settings preserve history, support URL changes and supersede legacy environment configuration', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'cover-call-settings-'));
  const mock = createMock();
  const mockURL = await listen(mock);
  const alias = mockURL.replace('127.0.0.1', 'localhost');
  const env = { DATA_DIR: directory, BOOKORBIT_PAGE_SIZE: '3' };
  const legacy = { ...env, BOOKORBIT_URL: mockURL, BOOKORBIT_API_KEY: MOCK_KEY, BOOKORBIT_LIBRARY_IDS: '1,2' };
  const log = t.mock.method(console, 'log', () => {});
  let server = createApp(legacy);
  let url = await listen(server);
  const file = join(directory, 'bookorbit.json');
  const api = async (path: string, input?: object, status = 200, headers?: Record<string, string>) => {
    const response = await fetch(url + path, input ? { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(input) } : { headers });
    const raw = await response.text();
    assert.equal(response.status, status, raw);
    assert(!raw.includes(MOCK_KEY));
    return JSON.parse(raw);
  };
  const discover = '/api/settings/discover', finish = '/api/settings/finish';
  try {
    const code = String(log.mock.calls[0].arguments[0]).match(/Cover Call settings code: ([a-f0-9]{32})/)![1];
    const initial = await api('/api/refresh', {});
    const voted = await api('/api/action', { type: 'vote', winner: 102, revision: initial.revision });
    const before = await api('/api/action', { type: 'move', id: 106, rank: 1, revision: voted.revision });
    assert.deepEqual(await api('/api/settings/current'), { url: mockURL, libraryIds: [1, 2] });
    await api(discover, { code: 'wrong', url: mockURL, key: '' }, 403);
    await api(discover, { code, url: mockURL, key: '' }, 403, { Origin: 'https://foreign.invalid' });
    await api(discover, { code, url: alias, key: MOCK_KEY }, 400);
    await api(discover, { code, url: alias, key: '', sameAccount: true }, 400);
    const refused = createMock();
    const refusedURL = await listen(refused);
    await close(refused);
    const failure = await api(discover, { code, url: refusedURL, key: MOCK_KEY, sameAccount: true }, 502);
    assert.match(failure.error, /ECONNREFUSED/);
    await api(discover, { code, url: mockURL, key: 'invalid', sameAccount: true }, 502);
    assert(!existsSync(file));
    assert.deepEqual(await api('/api/state'), before);
    const result = await api(discover, { code, url: alias, key: MOCK_KEY, sameAccount: true });
    assert.equal(result.libraries.length, 2);
    assert(!existsSync(file));
    await api(finish, { ticket: 'invalid', libraryIds: [1, 2] }, 403);
    const saved = await api(finish, { ticket: result.ticket, libraryIds: [1, 2] });
    for (const field of ['queue', 'matchup', 'comparisons', 'canUndo']) assert.deepEqual(saved[field], before[field]);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).queueSource, mockURL);
    assert.deepEqual(await api('/api/settings/current'), { url: alias, libraryIds: [1, 2] });
    await api(finish, { ticket: result.ticket, libraryIds: [1] }, 403);
    await close(server);
    server = createApp(legacy);
    url = await listen(server);
    assert.deepEqual(await api('/api/settings/current'), { url: alias, libraryIds: [1, 2] });
    assert.deepEqual(await api('/api/state'), saved);
    const nextCode = String(log.mock.calls.at(-1)!.arguments[0]).match(/Cover Call settings code: ([a-f0-9]{32})/)![1];
    await api(discover, { code, url: alias, key: '' }, 403);
    const updated = await api(discover, { code: nextCode, url: alias, key: '' });
    const selected = await api(finish, { ticket: updated.ticket, libraryIds: [1] });
    assert.deepEqual(selected.queue.map((book: { id: number }) => book.id), saved.queue.filter((book: { id: number }) => book.id < 200).map((book: { id: number }) => book.id));
    await close(server);
    server = createApp(env);
    url = await listen(server);
    assert.deepEqual(await api('/api/state'), selected);
    assert.deepEqual(await api('/api/settings/current'), { url: alias, libraryIds: [1] });
    const backup = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/maintenance.ts', 'backup'], { env });
    assert.equal(backup.status, 0);
    await close(server);
    const restore = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/maintenance.ts', 'restore'], { env, input: backup.stdout });
    assert.equal(restore.status, 0);
    server = createApp(env);
    url = await listen(server);
    const resetCode = String(log.mock.calls.at(-1)!.arguments[0]).match(/Cover Call settings code: ([a-f0-9]{32})/)![1];
    const resetPath = '/api/settings/reset-ranking';
    const payload = { code: resetCode, confirmation: 'RESET', revision: selected.revision };
    await api(resetPath, { ...payload, code: 'wrong' }, 403);
    await api(resetPath, { ...payload, confirmation: 'reset' }, 400);
    await api(resetPath, payload, 403, { Origin: 'https://foreign.invalid' });
    await api(resetPath, { ...payload, revision: selected.revision - 1 }, 409);
    assert.deepEqual(await api('/api/state'), selected);
    const reset = await api(resetPath, payload);
    assert.equal(reset.comparisons, 0);
    assert.equal(reset.canUndo, false);
    assert(reset.queue.every((book: { pinned: boolean }) => !book.pinned));
    assert.deepEqual(await api('/api/settings/current'), { url: alias, libraryIds: [1] });
    await close(server);
    server = createApp(env);
    url = await listen(server);
    assert.deepEqual(await api('/api/state'), reset);
    assert(!JSON.stringify(log.mock.calls.map(call => call.arguments)).includes(MOCK_KEY));
  } finally {
    await close(server);
    await close(mock);
    rmSync(directory, { recursive: true, force: true });
  }
});
