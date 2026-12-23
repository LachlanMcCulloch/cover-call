import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readBookOrbitConfig, type BookOrbitConfig } from './bookorbit.ts';

/** Read the original environment configuration or the setup wizard's saved connection. */
export function loadLegacyConfig(directory: string, env: NodeJS.ProcessEnv): BookOrbitConfig | undefined {
  if (env.BOOKORBIT_URL || env.BOOKORBIT_API_KEY || env.BOOKORBIT_LIBRARY_IDS) return readBookOrbitConfig(env);
  let raw: string;
  try { raw = readFileSync(join(directory, 'bookorbit.json'), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  try {
    const saved = JSON.parse(raw);
    if (typeof saved.url !== 'string' || typeof saved.key !== 'string' || !Array.isArray(saved.libraryIds)
      || !saved.libraryIds.every((id: unknown) => typeof id === 'number') || typeof saved.pageSize !== 'number') throw new Error();
    return readBookOrbitConfig({ BOOKORBIT_URL: saved.url, BOOKORBIT_API_KEY: saved.key,
      BOOKORBIT_LIBRARY_IDS: saved.libraryIds.join(','), BOOKORBIT_PAGE_SIZE: env.BOOKORBIT_PAGE_SIZE ?? String(saved.pageSize) });
  } catch { throw new Error('Could not read saved BookOrbit configuration.'); }
}
