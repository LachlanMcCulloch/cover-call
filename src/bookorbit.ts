/** Adapter for BookOrbit v3.13.0. See README for links to the tagged contract. */
export interface Book {
  id: number;
  libraryId: number;
  title: string;
  author: string;
  hasCover: boolean;
  coverVersion: string;
}

export interface BookOrbitConfig {
  url: string;
  key: string;
  libraryIds: number[];
  pageSize: number;
}

export interface Library {
  id: number;
  name: string;
}

export class BookOrbitError extends Error {}

function errorCauses(error: unknown): Array<{ name: string; code?: string }> {
  const causes: Array<{ name: string; code?: string }> = [];
  let current = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
    const item = current as { name?: unknown; code?: unknown; cause?: unknown };
    const name = typeof item.name === 'string' ? item.name : 'Error';
    const code = typeof item.code === 'string' && /^[A-Z0-9_]+$/.test(item.code) ? item.code : undefined;
    causes.push({ name, ...(code ? { code } : {}) });
    current = item.cause;
  }
  return causes;
}

const AUDIO = new Set(['m4b', 'm4a', 'mp3', 'opus', 'flac', 'ogg']);
const STATUSES = new Set(['unread', 'want_to_read', 'reading', 'on_hold', 'rereading', 'read', 'skimmed', 'abandoned']);
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);
const MAX_RESPONSE = 16 * 1024 * 1024;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function percentage(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100);
}

function contract(condition: unknown): asserts condition {
  if (!condition) throw new BookOrbitError('BookOrbit returned an unexpected response. Check API compatibility.');
}

export function readBookOrbitConnection(env: NodeJS.ProcessEnv): Omit<BookOrbitConfig, 'libraryIds'> {
  let url: URL;
  try { url = new URL(env.BOOKORBIT_URL ?? ''); }
  catch { throw new Error('Set BOOKORBIT_URL to your BookOrbit server URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('BOOKORBIT_URL must be an HTTP(S) server URL without credentials, query or fragment.');
  }
  const key = env.BOOKORBIT_API_KEY?.trim();
  if (!key || key === 'replace-with-a-dedicated-read-only-key' || /[\r\n]/.test(key)) {
    throw new Error('Set BOOKORBIT_API_KEY to a dedicated read-only key.');
  }
  const pageSize = Number(env.BOOKORBIT_PAGE_SIZE ?? 100);
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 200) throw new Error('BOOKORBIT_PAGE_SIZE must be 1–200.');
  return { url: url.href.replace(/\/+$/, ''), key, pageSize };
}

export function readBookOrbitConfig(env: NodeJS.ProcessEnv): BookOrbitConfig {
  const connection = readBookOrbitConnection(env);
  const ids = (env.BOOKORBIT_LIBRARY_IDS ?? '').split(',').map(id => id.trim());
  if (!ids.length || ids.some(id => !/^\d+$/.test(id) || !positiveId(Number(id)))) {
    throw new Error('Set BOOKORBIT_LIBRARY_IDS to comma-separated positive library IDs.');
  }
  return { ...connection, libraryIds: [...new Set(ids.map(Number))].sort((a, b) => a - b) };
}

async function boundedBody(response: Response, maxBytes: number): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new BookOrbitError('BookOrbit response exceeded the size limit.');
      chunks.push(value);
    }
    return Buffer.concat(chunks, size);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export class BookOrbit {
  readonly config: BookOrbitConfig;
  constructor(config: BookOrbitConfig) { this.config = config; }

  private async request(path: string, body?: object): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(`${this.config.url}/api/v1/${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { 'X-Api-Key': this.config.key, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      });
    } catch (error) {
      const causes = errorCauses(error);
      console.error(JSON.stringify({
        event: 'bookorbit_request_failed',
        host: new URL(this.config.url).host,
        endpoint: `/api/v1/${path}`,
        causes,
      }));
      if (causes.some(cause => cause.code === 'ECONNREFUSED')) throw new BookOrbitError('BookOrbit refused the connection (ECONNREFUSED). Check the server URL, port and network.');
      if (causes.some(cause => cause.code === 'ENOTFOUND' || cause.code === 'EAI_AGAIN')) throw new BookOrbitError('Could not resolve the BookOrbit hostname. Check the server URL and DNS.');
      if (causes.some(cause => cause.name === 'TimeoutError' || cause.code === 'ETIMEDOUT' || cause.code === 'UND_ERR_CONNECT_TIMEOUT')) throw new BookOrbitError('The BookOrbit connection timed out. Check the server URL and network.');
      throw new BookOrbitError('Could not reach BookOrbit. Check the server URL and connection.');
    }
    if (!response.ok) {
      console.error(JSON.stringify({
        event: 'bookorbit_request_failed',
        host: new URL(this.config.url).host,
        endpoint: `/api/v1/${path}`,
        status: response.status,
      }));
      await response.body?.cancel().catch(() => {});
      if (response.status === 401) throw new BookOrbitError('BookOrbit authentication failed (HTTP 401). Check your API key.');
      if (response.status === 403) throw new BookOrbitError('BookOrbit denied access (HTTP 403). Check your API key permissions.');
      throw new BookOrbitError(`BookOrbit returned HTTP ${response.status}. Check the server URL and library access.`);
    }
    return response;
  }

  private async json(path: string, body?: object, allowEmpty = false): Promise<unknown> {
    const response = await this.request(path, body);
    try {
      const data = await boundedBody(response, MAX_RESPONSE);
      if (allowEmpty && data.length === 0) return null;
      contract(response.headers.get('content-type')?.includes('application/json'));
      return JSON.parse(data.toString('utf8'));
    } catch (error) {
      if (error instanceof BookOrbitError) throw error;
      console.error(JSON.stringify({
        event: 'bookorbit_response_read_failed',
        host: new URL(this.config.url).host,
        endpoint: `/api/v1/${path}`,
        status: response.status,
        contentType: response.headers.get('content-type')?.split(';', 1)[0] ?? 'missing',
        causes: errorCauses(error),
      }));
      throw new BookOrbitError('Could not read a complete BookOrbit response.');
    }
  }

  async libraries(): Promise<Library[]> {
    const result = await this.json('libraries');
    contract(Array.isArray(result));
    const seen = new Set<number>();
    return result.map(library => {
      contract(record(library) && positiveId(library.id) && typeof library.name === 'string'
        && library.name.trim() && !seen.has(library.id) && !library.name.includes(this.config.key));
      const id = Number(library.id);
      seen.add(id);
      return { id, name: library.name };
    });
  }

  private async eligibility(card: Record<string, unknown>, libraryId: number): Promise<Book | null> {
    contract(positiveId(card.id) && card.libraryId === libraryId);
    contract(typeof card.status === 'string' && (card.title === null || typeof card.title === 'string'));
    contract(Array.isArray(card.authors) && card.authors.every(a => typeof a === 'string'));
    contract(typeof card.hasCover === 'boolean' && typeof card.coverVersion === 'string');
    contract(percentage(card.readingProgress) && Array.isArray(card.files));
    const status = card.readStatus;
    contract(status === null || (record(status) && typeof status.status === 'string' && STATUSES.has(status.status)
      && (status.startedAt === null || typeof status.startedAt === 'string')
      && (status.finishedAt === null || typeof status.finishedAt === 'string')));
    const files = card.files;
    contract(files.every(f => record(f) && typeof f.role === 'string' && (f.format === null || typeof f.format === 'string')));
    const content = files.filter(f => (f.role === 'primary' || f.role === 'content') && f.format);
    if (card.status !== 'present' || !content.length || (card.readingProgress ?? 0) > 0) return null;
    if (status && (!['unread', 'want_to_read'].includes(status.status as string) || status.startedAt || status.finishedAt)) return null;
    // The v3.13 query includes per-file progress and audio-only playback, but
    // explicitly excludes playback on mixed-format books. Check those separately.
    if (content.some(f => AUDIO.has(f.format.toLowerCase())) && content.some(f => !AUDIO.has(f.format.toLowerCase()))) {
      const audio = await this.json(`books/${card.id}/audio-progress`, undefined, true);
      contract(audio === null || (record(audio) && percentage(audio.percentage) && audio.percentage !== null));
      if (audio && Number(audio.percentage) > 0) return null;
    }
    return { id: card.id, libraryId, title: (card.title ?? '').trim() || 'Untitled book',
      author: card.authors.join(', ') || 'Unknown author', hasCover: card.hasCover, coverVersion: card.coverVersion };
  }

  async books(): Promise<Book[]> {
    const books: Book[] = [];
    const seen = new Set<number>();
    const size = this.config.pageSize;
    for (const libraryId of this.config.libraryIds) {
      let total: number | undefined;
      for (let page = 0; ; page++) {
        const result = await this.json(`libraries/${libraryId}/books`, {
          sort: [{ field: 'addedAt', dir: 'asc' }],
          pagination: { page, size },
          collapseSeries: false,
          collapseLinked: false,
          filter: { type: 'group', join: 'AND', rules: [
            { type: 'rule', field: 'readStatus', operator: 'includesAny', value: ['unread', 'want_to_read'] },
            { type: 'rule', field: 'readProgress', operator: 'isUnread' },
            { type: 'rule', field: 'fileAvailability', operator: 'isPresent' },
          ] },
        });
        contract(record(result) && Array.isArray(result.items) && result.page === page && result.size === size
          && typeof result.total === 'number' && Number.isSafeInteger(result.total) && result.total >= 0);
        if (total === undefined) total = result.total;
        if (result.total !== total || result.items.length !== Math.min(size, Math.max(0, total - page * size))) {
          throw new BookOrbitError('BookOrbit changed during paging. Refresh again when the library is stable.');
        }
        for (const card of result.items) {
          contract(record(card) && positiveId(card.id));
          if (seen.has(card.id)) throw new BookOrbitError('BookOrbit returned duplicate records while paging. Please refresh again.');
          seen.add(card.id);
          const book = await this.eligibility(card, libraryId);
          if (book) books.push(book);
        }
        if ((page + 1) * size >= total) break;
      }
    }
    return books;
  }

  async cover(id: number): Promise<{ type: string; data: Buffer } | null> {
    try {
      const response = await this.request(`books/${id}/cover?size=display`);
      const type = response.headers.get('content-type')?.split(';')[0].trim() ?? '';
      if (!IMAGE_TYPES.has(type)) { await response.body?.cancel(); return null; }
      const data = await boundedBody(response, MAX_RESPONSE);
      return data.length ? { type, data } : null;
    } catch { return null; }
  }
}
