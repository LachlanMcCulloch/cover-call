import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readBookOrbitConfig, type BookOrbitConfig } from './bookorbit.ts';

function configPath(directory: string) { return join(directory, 'bookorbit.json'); }

/** Explicit environment configuration retains its previous precedence. */
export function loadConfig(directory: string, env: NodeJS.ProcessEnv): BookOrbitConfig | null {
  if (env.BOOKORBIT_URL || env.BOOKORBIT_API_KEY || env.BOOKORBIT_LIBRARY_IDS) return readBookOrbitConfig(env);
  let raw: string;
  try { raw = readFileSync(configPath(directory), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const saved = JSON.parse(raw);
    if (typeof saved.url !== 'string' || typeof saved.key !== 'string' || !Array.isArray(saved.libraryIds)
      || !saved.libraryIds.every((id: unknown) => typeof id === 'number') || typeof saved.pageSize !== 'number') throw new Error();
    return readBookOrbitConfig({
      BOOKORBIT_URL: saved.url, BOOKORBIT_API_KEY: saved.key,
      BOOKORBIT_LIBRARY_IDS: saved.libraryIds.join(','), BOOKORBIT_PAGE_SIZE: env.BOOKORBIT_PAGE_SIZE ?? String(saved.pageSize),
    });
  } catch { throw new Error('Could not read saved BookOrbit configuration.'); }
}

/** Publish a complete, owner-readable file atomically; never overwrite an existing configuration. */
export function saveConfig(directory: string, config: BookOrbitConfig) {
  const temporary = join(directory, `.bookorbit-${randomUUID()}.tmp`);
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(config));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    linkSync(temporary, configPath(directory));
  } finally { rmSync(temporary, { force: true }); }
}
