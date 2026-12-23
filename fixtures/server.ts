import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

interface FixtureBook {
  id: number; libraryId: number; title: string; author: string; cover: boolean; formats: string[];
  readStatus?: string; status?: string; progress?: number; secondaryProgress?: number; audioProgress?: number;
}
const dir = fileURLToPath(new URL('.', import.meta.url));
export const MOCK_KEY = 'fixture-key-cover-call-not-real';
export const MOCK_READER_KEY = 'fixture-reader-key-not-real';
const original = JSON.parse(readFileSync(join(dir, 'library.json'), 'utf8')) as FixtureBook[];
const audio = new Set(['m4b', 'm4a', 'mp3', 'opus', 'flac', 'ogg']);
function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}
async function body(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function createMock() {
  let library = structuredClone(original);
  let failPage: number | null = null;
  let failLibrary = 1;
  let malformedPage: number | null = null;
  const calls: { method: string | undefined; path: string; page?: number }[] = [];
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://mock');
    const path = url.pathname;
    try {
      // Test-only controls, on the mock's loopback listener. Never present in the app image.
      if (path === '/fixture' && req.method === 'POST') {
        const change = await body(req);
        switch (change.type) {
          case 'reset': library = structuredClone(original); failPage = malformedPage = null; calls.length = 0; break;
          case 'add': if (!library.some(b => b.id === 114)) library.push({ id: 114, libraryId: 1, title: 'After the Rain', author: 'Ada Wells', cover: false, formats: ['epub'] }); break;
          case 'finish': {
            const book = library.find(b => b.id === change.id);
            if (!book) return json(res, 404, { error: 'No fixture book' });
            book.readStatus = 'read'; book.progress = 100; break;
          }
          case 'unstart': {
            const book = library.find(b => b.id === change.id);
            if (!book) return json(res, 404, { error: 'No fixture book' });
            delete book.readStatus; delete book.progress; break;
          }
          case 'fail': failPage = change.page; failLibrary = change.library ?? 1; break;
          case 'malformed': malformedPage = change.page; break;
          default: return json(res, 400, { error: 'Unknown fixture action' });
        }
        return json(res, 200, { ok: true });
      }
      if (path === '/fixture' && req.method === 'GET') return json(res, 200, { calls });
      const allowed = req.headers['x-api-key'] === MOCK_KEY ? [1, 2] : req.headers['x-api-key'] === MOCK_READER_KEY ? [2] : [];
      if (!allowed.length) return json(res, 401, { error: 'Invalid key' });
      if (path === '/api/v1/libraries' && req.method === 'GET') {
        calls.push({ method: req.method, path });
        return json(res, 200, allowed.map(id => ({ id, name: id === 1 ? 'Fiction' : 'Non-fiction', accessLevel: 'viewer' })));
      }
      const query = /^\/api\/v1\/libraries\/(\d+)\/books$/.exec(path);
      if (req.method === 'POST' && query) {
        const id = Number(query[1]);
        if (!allowed.includes(id)) return json(res, 403, { error: 'Library denied' });
        const input = await body(req);
        const { page, size } = input.pagination ?? {};
        calls.push({ method: req.method, path, page });
        if (!Number.isInteger(page) || page < 0 || !Number.isInteger(size) || size < 1 || size > 200 || input.collapseLinked !== false || input.collapseSeries !== false || input.sort?.[0]?.field !== 'addedAt') {
          return json(res, 400, { error: 'Invalid pagination or sort' });
        }
        const rules = input.filter?.rules;
        if (input.filter?.type !== 'group' || input.filter.join !== 'AND' || !Array.isArray(rules) || !rules.some(r => r.field === 'readStatus' && r.operator === 'includesAny' && r.value?.join(',') === 'unread,want_to_read') || !rules.some(r => r.field === 'readProgress' && r.operator === 'isUnread') || !rules.some(r => r.field === 'fileAvailability' && r.operator === 'isPresent')) {
          return json(res, 400, { error: 'Expected tagged unread filters' });
        }
        if (id === failLibrary && page === failPage) return json(res, 503, { error: 'Simulated later page failure' });
        const matches = library.filter(b => b.libraryId === id && (!b.readStatus || ['unread', 'want_to_read'].includes(b.readStatus)) && (b.status ?? 'present') === 'present' && !b.progress && !b.secondaryProgress && !(b.formats.every(f => audio.has(f)) && b.audioProgress)).sort((a, b) => a.id - b.id);
        const items = matches.slice(page * size, (page + 1) * size).map(b => ({
          id: b.id, libraryId: b.libraryId, status: b.status ?? 'present', title: b.title, authors: [b.author],
          readStatus: b.readStatus ? { status: b.readStatus, source: 'manual', startedAt: null, finishedAt: null, updatedAt: '2026-01-01T00:00:00Z' } : null,
          readingProgress: b.progress ?? null, files: b.formats.map((format, i) => ({ id: b.id * 10 + i, role: i ? 'content' : 'primary', format, sizeBytes: 5000 })),
          coverVersion: 'fixture:1', hasCover: b.cover, addedAt: '2026-01-01T00:00:00Z',
        }));
        if (id === 1 && malformedPage === page) items.pop();
        return json(res, 201, { items, total: matches.length, page, size });
      }
      const bookPath = /^\/api\/v1\/books\/(\d+)\/(cover|audio-progress)$/.exec(path);
      if (req.method === 'GET' && bookPath) {
        calls.push({ method: req.method, path });
        const book = library.find(b => b.id === Number(bookPath[1]) && allowed.includes(b.libraryId));
        if (!book) return json(res, 404, { error: 'Unknown book' });
        if (bookPath[2] === 'audio-progress') return json(res, 200, book.audioProgress ? { percentage: book.audioProgress, positionSeconds: 300 } : null);
        if (book.cover && url.searchParams.get('size') === 'display') {
          try {
            const data = readFileSync(join(dir, 'covers', `${book.id}.jpg`));
            res.writeHead(200, { 'Content-Type': 'image/jpeg' }); res.end(data); return;
          } catch { /* intentionally missing cover */ }
        }
      }
      return json(res, 404, { error: 'Unknown fixture endpoint' });
    } catch { return json(res, 400, { error: 'Invalid fixture request' }); }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.MOCK_PORT ?? 8790);
  createMock().listen(port, '127.0.0.1', () => console.log(`Mock BookOrbit listening on 127.0.0.1:${port}`));
}
