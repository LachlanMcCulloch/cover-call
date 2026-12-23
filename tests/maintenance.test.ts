import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../src/store.ts';

const book = (id: number) => ({ id, libraryId: 1, title: `Book ${id}`, author: 'Author', hasCover: false, coverVersion: '1' });

test('online SQLite backup and stopped-app restore preserve the complete queue', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cover-call-backup-'));
  const path = join(dir, 'cover-call.sqlite');
  const url = 'http://fixture.invalid';
  const env = { ...process.env, DATA_DIR: dir, BOOKORBIT_URL: url, BOOKORBIT_API_KEY: 'fixture-test', BOOKORBIT_LIBRARY_IDS: '1' };
  const maintenance = (action: string, input?: Buffer) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/maintenance.ts', action], { env, input });
  let store: Store | null = new Store(path, url);
  let reader: Store | null = new Store(path, url, 'reader');
  try {
    store.sync([book(1), book(2), book(3)]);
    store.action(store.snapshot().revision, { type: 'vote', winner: 2 });
    const original = store.snapshot();
    reader.sync([book(2), book(4)]);
    const originalReader = reader.snapshot();
    const backup = maintenance('backup');
    assert.equal(backup.status, 0, backup.stderr.toString());
    assert(backup.stdout.subarray(0, 15).toString() === 'SQLite format 3');
    store.sync([book(1), book(2), book(3), book(4)]);
    reader.sync([book(2)]);
    reader.close(); reader = null;
    store.close(); store = null;
    assert.notEqual(maintenance('restore', Buffer.from('invalid database')).status, 0);
    store = new Store(path, url);
    assert.equal(store.snapshot().queue.length, 4);
    store.close(); store = null;
    const restored = maintenance('restore', backup.stdout);
    assert.equal(restored.status, 0, restored.stderr.toString());
    store = new Store(path, url);
    assert.deepEqual(store.snapshot(), original);
    reader = new Store(path, url, 'reader');
    assert.deepEqual(reader.snapshot(), originalReader);
  } finally { reader?.close(); store?.close(); rmSync(dir, { recursive: true, force: true }); }
});
