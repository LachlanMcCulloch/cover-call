import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readBookOrbitConfig, type BookOrbitConfig } from './bookorbit.ts';

function configPath(directory: string) { return join(directory, 'bookorbit.json'); }

export interface SavedConfig extends BookOrbitConfig {
  // Queue identity remains stable when an administrator confirms a URL change.
  queueSource?: string;
  managed?: true;
}

export function queueSource(config: SavedConfig) { return config.queueSource ?? config.url; }

/** Legacy environment configuration applies until settings are explicitly saved in the app. */
export function loadConfig(directory: string, env: NodeJS.ProcessEnv): SavedConfig | null {
  const environmentConfigured = !!(env.BOOKORBIT_URL || env.BOOKORBIT_API_KEY || env.BOOKORBIT_LIBRARY_IDS);
  let raw: string;
  try { raw = readFileSync(configPath(directory), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return environmentConfigured ? readBookOrbitConfig(env) : null;
    throw error;
  }
  try {
    const saved = JSON.parse(raw);
    if (environmentConfigured && saved?.managed !== true) return readBookOrbitConfig(env);
    if (typeof saved.url !== 'string' || typeof saved.key !== 'string' || !Array.isArray(saved.libraryIds)
      || !saved.libraryIds.every((id: unknown) => typeof id === 'number') || typeof saved.pageSize !== 'number') throw new Error();
    if (saved.queueSource !== undefined && (typeof saved.queueSource !== 'string' || !saved.queueSource)) throw new Error();
    return {
      ...readBookOrbitConfig({
        BOOKORBIT_URL: saved.url, BOOKORBIT_API_KEY: saved.key,
        BOOKORBIT_LIBRARY_IDS: saved.libraryIds.join(','), BOOKORBIT_PAGE_SIZE: env.BOOKORBIT_PAGE_SIZE ?? String(saved.pageSize),
      }),
      ...(saved.queueSource ? { queueSource: saved.queueSource } : {}),
      ...(saved.managed === true ? { managed: true } : {}),
    };
  } catch { throw new Error('Could not read saved BookOrbit configuration.'); }
}

/** Publish a complete, owner-readable file atomically. */
export function saveConfig(directory: string, config: SavedConfig, replace = false) {
  const temporary = join(directory, `.bookorbit-${randomUUID()}.tmp`);
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(config));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    if (replace) renameSync(temporary, configPath(directory));
    else linkSync(temporary, configPath(directory));
  } finally { rmSync(temporary, { force: true }); }
}
