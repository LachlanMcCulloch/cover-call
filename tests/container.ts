/** Local Compose smoke test. Uses a uniquely named project and mock library only. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { MOCK_KEY } from '../fixtures/server.ts';

const project = `cover-call-test-${randomUUID().slice(0, 8)}`;
const cwd = new URL('../', import.meta.url);
const work = mkdtempSync(join(tmpdir(), 'cover-call-compose-'));
const override = join(work, 'compose.test.yaml');
const socket = createServer();
await new Promise<void>((resolve, reject) => socket.listen(0, '127.0.0.1', resolve).once('error', reject));
const address = socket.address();
assert(address && typeof address !== 'string');
const port = address.port;
await new Promise<void>(resolve => socket.close(() => resolve()));
const base = `http://127.0.0.1:${port}`;
const context = process.env.DOCKER_CONTEXT ?? 'orbstack';
const image = process.env.COVER_CALL_TEST_IMAGE ?? 'cover-call-cover-call:latest';
const args = ['--context', context, 'compose', '-p', project, '--env-file', '.env.example', '-f', 'compose.yaml', '-f', override];
const env: NodeJS.ProcessEnv = { ...process.env, BOOKORBIT_URL: '', BOOKORBIT_API_KEY: '', BOOKORBIT_LIBRARY_IDS: '', PORT: String(port), BIND_ADDRESS: '127.0.0.1', APP_ALLOWED_HOSTS: '127.0.0.1,localhost', COVER_CALL_ADMIN_USERNAME: 'admin', COVER_CALL_ADMIN_PASSWORD: '', COVER_CALL_SECRET: '', COVER_CALL_SECURE_COOKIE: 'false' };
writeFileSync(override, `services:
  cover-call:
    image: ${image}
    pull_policy: never
    environment:
      BOOKORBIT_PAGE_SIZE: 3
    depends_on:
      - mock
  mock:
    image: ${image}
    pull_policy: never
    volumes:
      - ./fixtures:/fixture:ro
    command: [node, --input-type=module, -e, "import {createMock} from '/fixture/server.ts'; createMock().listen(8790, '0.0.0.0')"]
`);
function compose(...command: string[]) {
  const result = spawnSync('docker', [...args, ...command], { cwd, env, encoding: 'utf8', timeout: 60000 });
  if (result.status !== 0) throw new Error(`Compose ${command.join(' ')} failed: ${result.error?.message || result.stderr || result.signal || 'unknown error'}`);
  return result.stdout;
}
async function api(path: string, body?: object) {
  const response = await fetch(`${base}${path}`, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  assert(response.ok, `App ${path} returned ${response.status}`);
  return await response.json() as any;
}
async function waitHealthy() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${base}/health`)).ok) return; } catch { /* Starting up. */ }
    await delay(250);
  }
  throw new Error('Container did not become healthy');
}
try {
  compose('up', '-d', '--no-build');
  await waitHealthy();
  const html = await fetch(`${base}/`);
  assert(html.ok && (await html.text()).includes('id="matchup-hint"'));
  const css = await fetch(`${base}/style.css`);
  assert(css.ok && (await css.text()).includes('.matchup.voting .book-choice.chosen'));
  const client = await fetch(`${base}/app.js`);
  assert(client.ok && (await client.text()).includes('/api/action'));
  const account = await fetch(`${base}/account`);
  assert(account.ok && (await account.text()).includes('id="login-form"'));
  const accountClient = await fetch(`${base}/account.js`);
  assert(accountClient.ok && (await accountClient.text()).includes('/api/login'));
  assert.deepEqual(await api('/api/setup/status'), { configured: false, existingQueue: false });
  const code = compose('logs', '--no-color', 'cover-call').match(/Cover Call setup code: ([a-f0-9]{32})/)?.[1];
  assert(code, 'Setup code appears in container logs');
  const discovery = await api('/api/setup/discover', { code, url: 'http://mock:8790', key: MOCK_KEY });
  assert.deepEqual(discovery.libraries, [{ id: 1, name: 'Fiction' }, { id: 2, name: 'Non-fiction' }]);
  const initial = await api('/api/setup/finish', { ticket: discovery.ticket, libraryIds: [1, 2] });
  assert.equal(initial.stale, false, initial.refreshError);
  assert.equal(initial.queue.length, 10);
  assert.deepEqual(initial.matchup, [101, 102]);
  const cover = await fetch(`${base}${initial.queue[0].cover}`);
  assert.equal(cover.status, 200);
  assert.equal(cover.headers.get('content-type'), 'image/jpeg');
  await cover.arrayBuffer();
  const voted = await api('/api/action', { type: 'vote', winner: 102, revision: initial.revision });
  const pinned = await api('/api/action', { type: 'move', id: 106, rank: 1, revision: voted.revision });
  const skipped = await api('/api/action', { type: 'skip', revision: pinned.revision });
  assert.equal(skipped.queue[0].id, 106);
  assert.equal(skipped.queue[0].pinned, true);
  compose('up', '-d', '--force-recreate', '--no-deps', '--no-build', 'cover-call');
  await waitHealthy();
  assert.equal((await api('/api/setup/status')).configured, true);
  assert.deepEqual(await api('/api/state'), skipped);
  const restored = await api('/api/refresh', {});
  assert.deepEqual(restored.queue, skipped.queue);
  assert.deepEqual(restored.matchup, skipped.matchup);
  assert.equal(restored.comparisons, skipped.comparisons);
  console.log(`PASS ${context}: Compose setup, import, cover proxy, vote, manual pin, skip and named-volume configuration and queue persistence across container recreation`);
  env.COVER_CALL_ADMIN_PASSWORD = 'fixture-container-password';
  env.COVER_CALL_SECRET = 'd'.repeat(64);
  compose('up', '-d', '--force-recreate', '--no-deps', '--no-build', 'cover-call');
  await waitHealthy();
  assert.equal((await fetch(`${base}/api/state`)).status, 401);
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: env.COVER_CALL_ADMIN_PASSWORD }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const migrated = await (await fetch(`${base}/api/state`, { headers: { Cookie: cookie } })).json() as any;
  assert.equal(migrated.scope, 'owner');
  assert.deepEqual(migrated.queue.map((book: any) => book.id), restored.queue.map((book: any) => book.id));
  assert.equal(migrated.comparisons, restored.comparisons);
  env.COVER_CALL_ADMIN_PASSWORD = '';
  compose('up', '-d', '--force-recreate', '--no-deps', '--no-build', 'cover-call');
  await waitHealthy();
  assert.equal((await fetch(`${base}/api/state`)).status, 401);
  assert.deepEqual(await (await fetch(`${base}/api/state`, { headers: { Cookie: cookie } })).json(), migrated);
  console.log(`PASS ${context}: authenticated upgrade, migrated owner queue and persistent sessions after removing the bootstrap password`);
} catch (error) {
  console.error(`OrbStack smoke test failed: ${error instanceof Error ? error.message : String(error)}`);
  throw error;
} finally {
  try { compose('down', '--volumes', '--remove-orphans'); }
  finally { rmSync(work, { recursive: true, force: true }); }
}
