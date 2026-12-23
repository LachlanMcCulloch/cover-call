import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { Accounts } from '../src/accounts.ts';
import { Store } from '../src/store.ts';
import { createApp } from '../src/server.ts';

const secret = 'a'.repeat(64);
const password = 'owner-password-test';
const readerPassword = 'reader-password-test';
const legacy = { url: 'http://bookorbit.invalid', key: 'legacy-key', libraryIds: [1], pageSize: 100 };

test('a fresh authenticated installation can start without BookOrbit settings', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'cover-call-fresh-'));
  const env = { DATA_DIR: directory, COVER_CALL_SECRET: secret };
  try {
    assert.throws(() => createApp(env), /COVER_CALL_ADMIN_PASSWORD/);
    const server = createApp({ ...env, COVER_CALL_ADMIN_PASSWORD: password });
    await new Promise<void>(resolve => server.close(() => resolve()));
    const accounts = new Accounts(join(directory, 'cover-call.sqlite'), secret);
    try {
      assert.equal(accounts.servers().length, 0);
      assert.equal(accounts.connection('owner'), undefined);
      assert.equal(accounts.session(accounts.login('admin', password, 'test')!)?.role, 'admin');
    } finally { accounts.close(); }
    const restarted = createApp(env);
    await new Promise<void>(resolve => restarted.close(() => resolve()));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('accounts, passwords, encrypted per-user keys and sessions persist and restore safely', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cover-call-accounts-'));
  const path = join(directory, 'cover-call.sqlite');
  let accounts: Accounts | undefined = new Accounts(path, secret);
  try {
    const ownerStore = new Store(path, legacy.url);
    ownerStore.sync([{ id: 1, libraryId: 1, title: 'Existing book', author: 'Author', hasCover: false, coverVersion: '1' }]);
    const oldQueue = ownerStore.snapshot();
    ownerStore.close();
    accounts.bootstrap('Admin', password, legacy);
    const ownerToken = accounts.login('ADMIN', password, 'test')!;
    assert.equal(accounts.session(ownerToken)?.role, 'admin');
    assert.equal(accounts.login('admin', 'incorrect', 'test'), null);
    assert.equal(accounts.connection('owner')?.key, legacy.key);
    accounts.createUser('Reader', readerPassword, 'user');
    const readerToken = accounts.login('reader', readerPassword, 'test')!;
    const reader = accounts.session(readerToken)!;
    assert.equal(reader.role, 'user');
    assert.equal(accounts.connection(reader.id), undefined);
    const firstServer = accounts.servers()[0];
    accounts.configureConnection(reader.id, firstServer.id, 'reader-key', [2], 100);
    const readerConnection = accounts.connection(reader.id)!;
    assert.notEqual(readerConnection.id, 'owner');
    assert.equal(readerConnection.key, 'reader-key');
    assert.equal(accounts.connection('owner')?.key, legacy.key);
    const secondServer = accounts.addServer('Second', 'https://another.invalid');
    accounts.configureConnection(reader.id, secondServer.id, 'other-key', [3], 100);
    assert.equal(accounts.connection(reader.id)?.serverId, secondServer.id);
    assert.equal(accounts.connection(reader.id, firstServer.id)?.id, readerConnection.id);
    accounts.setServerDisabled(secondServer.id, true);
    assert.equal(accounts.connection(reader.id), undefined);
    accounts.setServerDisabled(secondServer.id, false);
    assert.equal(accounts.connection(reader.id)?.serverId, secondServer.id);
    assert.throws(() => accounts!.setUserDisabled('owner', true), /owner account/);
    accounts.setUserDisabled(reader.id, true);
    assert.equal(accounts.session(readerToken), undefined);
    assert.equal(accounts.login('reader', readerPassword, 'test'), null);
    accounts.setUserDisabled(reader.id, false);
    const currentToken = accounts.login('reader', readerPassword, 'test')!;
    accounts.changePassword(reader, readerPassword, 'reader-new-password');
    assert.equal(accounts.session(currentToken), undefined);
    assert.equal(accounts.login('reader', readerPassword, 'test'), null);
    const savedToken = accounts.login('reader', 'reader-new-password', 'test')!;
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const contents = JSON.stringify(db.prepare('SELECT password FROM accounts').all()) + JSON.stringify(db.prepare('SELECT secret FROM orbit_connections').all()) + JSON.stringify(db.prepare('SELECT token FROM sessions').all());
      for (const plaintext of [password, readerPassword, legacy.key, 'reader-key', savedToken, ownerToken]) assert(!contents.includes(plaintext));
    } finally { db.close(); }
    accounts.close(); accounts = undefined;
    assert.throws(() => new Accounts(path, 'b'.repeat(64)), /original encryption key/);
    accounts = new Accounts(path, secret);
    assert.equal(accounts.session(savedToken)?.id, reader.id);
    assert.equal(accounts.connection(reader.id, firstServer.id)?.key, 'reader-key');
    const maintenance = (action: string, input?: Buffer, key = secret) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/maintenance.ts', action], { env: { ...process.env, DATA_DIR: directory, COVER_CALL_SECRET: key }, input });
    const backup = maintenance('backup');
    assert.equal(backup.status, 0, backup.stderr.toString());
    accounts.close(); accounts = undefined;
    assert.notEqual(maintenance('restore', backup.stdout, 'b'.repeat(64)).status, 0);
    const restored = maintenance('restore', backup.stdout);
    assert.equal(restored.status, 0, restored.stderr.toString());
    accounts = new Accounts(path, secret);
    assert.equal(accounts.session(savedToken), undefined);
    assert.equal(accounts.connection(reader.id, firstServer.id)?.key, 'reader-key');
    const restoredOwner = new Store(path, legacy.url);
    try { assert.deepEqual(restoredOwner.snapshot(), oldQueue); } finally { restoredOwner.close(); }
  } finally { accounts?.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('the owner migration preserves the existing setup wizard connection without environment credentials', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'cover-call-wizard-upgrade-'));
  const path = join(directory, 'cover-call.sqlite');
  try {
    const saved = { ...legacy, url: 'http://new-host.invalid', queueSource: legacy.url, managed: true };
    writeFileSync(join(directory, 'bookorbit.json'), JSON.stringify(saved), { mode: 0o600 });
    const original = new Store(path, legacy.url);
    original.sync([{ id: 7, libraryId: 1, title: 'Existing title', author: 'Author', hasCover: false, coverVersion: '1' }]);
    const previous = original.snapshot();
    original.close();
    const app = createApp({ DATA_DIR: directory, COVER_CALL_SECRET: secret, COVER_CALL_ADMIN_PASSWORD: password, BOOKORBIT_URL: legacy.url, BOOKORBIT_API_KEY: 'old-key', BOOKORBIT_LIBRARY_IDS: '2' });
    await new Promise<void>(resolve => app.close(() => resolve()));
    const accounts = new Accounts(path, secret);
    try { assert.deepEqual(accounts.connection('owner'), { ...legacy, url: saved.url, queueSource: saved.queueSource, id: 'owner', serverId: accounts.servers()[0].id }); }
    finally { accounts.close(); }
    const migrated = new Store(path, legacy.url);
    try { assert.deepEqual(migrated.snapshot(), previous); } finally { migrated.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
