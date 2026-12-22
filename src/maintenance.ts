import { backup, DatabaseSync } from 'node:sqlite';
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadConfig, queueSource } from './config.ts';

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
    try {
      const valid = db.prepare('PRAGMA integrity_check').get()?.integrity_check === 'ok';
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('books','settings','events')").all();
      const source = db.prepare('SELECT source FROM settings WHERE singleton=1').get()?.source;
      const config = loadConfig(directory, process.env);
      if (!valid || tables.length !== 3 || !config || source !== queueSource(config)) throw new Error('Backup is invalid or belongs to a different BookOrbit URL.');
    } finally { db.close(); }
    // A stopped app has checkpointed its database; old sidecars must never accompany the restored file.
    rmSync(`${path}-wal`, { force: true });
    rmSync(`${path}-shm`, { force: true });
    renameSync(temporary, path);
    console.error('Queue restored.');
  } else {
    throw new Error('Usage: maintenance.ts backup | restore');
  }
} catch {
  console.error('Maintenance failed. Check the data directory, backup integrity and BookOrbit URL.');
  process.exitCode = 1;
} finally {
  rmSync(temporary, { force: true });
}
