import { backup, DatabaseSync } from 'node:sqlite';
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadConfig, queueSource } from './config.ts';
import { Accounts } from './accounts.ts';
import { OWNER_ACCOUNT } from './store.ts';

// Backup is an online SQLite snapshot. Restore requires the app to be stopped.
const directory = process.env.DATA_DIR ?? 'data';
const path = join(directory, 'cover-call.sqlite');
const temporary = join(directory, `.maintenance-${randomUUID()}.sqlite`);

try {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.argv[2] === 'backup') {
    if (!existsSync(path)) throw new Error('No queue database exists.');
    const db = new DatabaseSync(path, { readOnly: true });
    try { await backup(db, temporary); }
    finally { db.close(); }
    await pipeline(createReadStream(temporary), process.stdout);
  } else if (process.argv[2] === 'restore') {
    await pipeline(process.stdin, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
    const db = new DatabaseSync(temporary, { readOnly: true });
    let authenticated = false;
    try {
      const table = (name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
      if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Backup is invalid.');
      authenticated = table('accounts');
      if (authenticated) {
        if (!['account_config', 'orbit_servers', 'orbit_connections', 'sessions'].every(table) || !db.prepare('SELECT 1 FROM accounts WHERE id=? AND role=?').get(OWNER_ACCOUNT, 'admin')) throw new Error('Backup accounts are invalid.');
        const queueTables = ['books', 'settings', 'events'].filter(table);
        if (queueTables.length !== 0 && queueTables.length !== 3) throw new Error('Backup queue tables are invalid.');
      } else {
        if (!['books', 'settings', 'events'].every(table)) throw new Error('Backup is invalid.');
        const scoped = db.prepare("SELECT name FROM pragma_table_info('settings') WHERE name='account_id'").get();
        const source = scoped
          ? db.prepare('SELECT source FROM settings WHERE account_id=?').get(OWNER_ACCOUNT)?.source
          : db.prepare('SELECT source FROM settings WHERE singleton=1').get()?.source;
        const config = loadConfig(directory, process.env);
        if (!config || source !== queueSource(config)) throw new Error('Backup belongs to a different BookOrbit URL.');
      }
    } finally { db.close(); }
    if (authenticated) {
      const accounts = new Accounts(temporary, process.env.COVER_CALL_SECRET ?? '');
      try { accounts.db.exec('DELETE FROM sessions'); }
      finally { accounts.close(); }
    } else if (existsSync(path)) {
      const current = new DatabaseSync(path, { readOnly: true });
      try {
        if (current.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='accounts'").get() && current.prepare('SELECT 1 FROM accounts LIMIT 1').get()) throw new Error('A legacy backup cannot replace an authenticated database.');
      } finally { current.close(); }
    }
    // A stopped app has checkpointed its database; old sidecars must never accompany the restored file.
    rmSync(`${path}-wal`, { force: true });
    rmSync(`${path}-shm`, { force: true });
    renameSync(temporary, path);
    console.error('Queue restored.');
  } else {
    throw new Error('Usage: maintenance.ts backup | restore');
  }
} catch {
  console.error('Maintenance failed. Check the data directory, backup integrity, BookOrbit URL and COVER_CALL_SECRET.');
  process.exitCode = 1;
} finally {
  rmSync(temporary, { force: true });
}
