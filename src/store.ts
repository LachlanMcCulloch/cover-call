import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import type { Book } from './bookorbit.ts';

type Pair = [number, number];
type BookRow = Book & { position: number; active: number; pinned: number };
type Settings = { revision: number; left_id: number | null; right_id: number | null; last_success: string | null; last_error: string | null; skip_round: number };
type Event = { id: number; kind: string; left_id: number | null; right_id: number | null; winner: number | null; prior_order: string; pin_id: number | null; prior_pin: number | null; skip_round: number };
export type Action = { type: 'vote'; winner: number } | { type: 'skip' } | { type: 'undo' } | { type: 'move'; id: number; rank: number } | { type: 'release'; id: number } | { type: 'retry' };
export class ActionError extends Error {}
export class ConflictError extends Error {}

export function savedSource(path: string): string | null {
  if (!existsSync(path)) return null;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const source = db.prepare('SELECT source FROM settings WHERE singleton=1').get()?.source;
    if (typeof source !== 'string') throw new Error('Invalid queue database.');
    return source;
  } finally { db.close(); }
}

const pairKey = (a: number, b: number) => a < b ? `${a}:${b}` : `${b}:${a}`;

/** Discover new books in pairs, then refine nearby ranks. Each vote involves a
 * book with fewer than three comparisons, so useful votes remain bounded by
 * the size of a stable library. Manual anchors divide the eligible segments.
 */
function choosePair(queue: BookRow[], counts: Map<number, number>, excluded: Set<string>, recent: Pair | null): Pair | null {
  const segments: BookRow[][] = [[]];
  for (const book of queue) {
    if (book.pinned) segments.push([]);
    else segments.at(-1)!.push(book);
  }
  const overlap = (a: number, b: number) => Number(recent?.includes(a) ?? false) + Number(recent?.includes(b) ?? false);
  const pair = (a: BookRow, b: BookRow): Pair => a.position < b.position ? [a.id, b.id] : [b.id, a.id];

  // Give two unseen books a chance together before matching a newcomer with
  // an established book. Prefer a completely fresh matchup after a vote or skip.
  for (const unseenOnly of [true, false]) {
    for (const avoidRecent of [true, false]) {
      for (const segment of segments) {
        const unseen = segment.filter(book => !counts.has(book.id));
        const opponents = unseenOnly ? unseen : [...segment].sort((a, b) => (counts.get(a.id) ?? 0) - (counts.get(b.id) ?? 0));
        for (const candidate of unseen) {
          if (avoidRecent && recent?.includes(candidate.id)) continue;
          for (const opponent of opponents) {
            if (opponent.id === candidate.id || (avoidRecent && recent?.includes(opponent.id)) || excluded.has(pairKey(candidate.id, opponent.id))) continue;
            return pair(candidate, opponent);
          }
        }
      }
    }
  }

  // Spread refinement across neighboring ranks, favoring under-compared books
  // and avoiding the last two covers whenever there is another eligible pair.
  let best: Pair | null = null;
  let bestOverlap = Infinity, bestCount = Infinity;
  for (const segment of segments) {
    for (let i = 0; i + 1 < segment.length; i++) {
      const a = segment[i].id, b = segment[i + 1].id;
      const aCount = counts.get(a) ?? 0, bCount = counts.get(b) ?? 0;
      if ((aCount >= 3 && bCount >= 3) || excluded.has(pairKey(a, b))) continue;
      const shared = overlap(a, b), total = aCount + bCount;
      if (shared < bestOverlap || (shared === bestOverlap && total < bestCount)) {
        best = [a, b];
        bestOverlap = shared;
        bestCount = total;
      }
    }
  }
  return best;
}

export class Store {
  readonly db: DatabaseSync;
  constructor(path: string, source: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS books (
        id INTEGER PRIMARY KEY, library_id INTEGER NOT NULL, title TEXT NOT NULL, author TEXT NOT NULL,
        has_cover INTEGER NOT NULL, cover_version TEXT NOT NULL, position INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 1, pinned INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS book_order ON books(active, position);
      CREATE TABLE IF NOT EXISTS settings (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1), source TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
        left_id INTEGER, right_id INTEGER, last_success TEXT, last_error TEXT, skip_round INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY, kind TEXT NOT NULL, left_id INTEGER, right_id INTEGER, winner INTEGER,
        prior_order TEXT NOT NULL DEFAULT '[]', pin_id INTEGER, prior_pin INTEGER, skip_round INTEGER NOT NULL,
        undone INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );`);
    this.db.prepare('INSERT OR IGNORE INTO settings(singleton, source) VALUES (1, ?)').run(source);
    const saved = this.db.prepare('SELECT source FROM settings WHERE singleton=1').get();
    if (saved?.source !== source) {
      this.db.close();
      throw new Error('This database belongs to a different BookOrbit URL. Use the original URL or a separate data directory.');
    }
  }

  close() { this.db.close(); }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  private settings(): Settings {
    return this.db.prepare('SELECT * FROM settings WHERE singleton=1').get() as unknown as Settings;
  }

  private queue(): BookRow[] {
    return this.db.prepare(`SELECT id, library_id AS libraryId, title, author, has_cover AS hasCover,
      cover_version AS coverVersion, position, active, pinned FROM books WHERE active=1 ORDER BY position, id`).all() as unknown as BookRow[];
  }

  private history(round: number) {
    const counts = new Map<number, number>();
    const voted = new Set<string>();
    const skipped = new Set<string>();
    const rows = this.db.prepare("SELECT kind,left_id,right_id,skip_round FROM events WHERE undone=0 AND kind IN ('vote','skip') ORDER BY id").all() as unknown as Event[];
    let votes = 0;
    let recent: Pair | null = null;
    for (const event of rows) {
      const a = event.left_id!, b = event.right_id!;
      recent = [a, b];
      if (event.kind === 'vote') {
        votes++;
        voted.add(pairKey(a, b));
        counts.set(a, (counts.get(a) ?? 0) + 1);
        counts.set(b, (counts.get(b) ?? 0) + 1);
      } else if (event.skip_round === round) skipped.add(pairKey(a, b));
    }
    return { counts, voted, skipped, votes, recent };
  }

  private setPair(pair: Pair | null) {
    this.db.prepare('UPDATE settings SET left_id=?, right_id=? WHERE singleton=1').run(pair?.[0] ?? null, pair?.[1] ?? null);
  }

  private ensurePair(preferred: Pair | null) {
    const queue = this.queue();
    const { counts, voted, skipped, recent } = this.history(this.settings().skip_round);
    const excluded = new Set([...voted, ...skipped]);
    if (preferred) {
      const a = queue.findIndex(b => b.id === preferred[0]);
      const b = queue.findIndex(b => b.id === preferred[1]);
      if (a >= 0 && b >= 0 && a !== b && !excluded.has(pairKey(...preferred))
          && !queue.slice(Math.min(a, b), Math.max(a, b) + 1).some(book => book.pinned)) {
        this.setPair(preferred);
        return;
      }
    }
    this.setPair(choosePair(queue, counts, excluded, recent));
  }

  private currentPair(settings: Settings): Pair | null {
    return settings.left_id !== null && settings.right_id !== null ? [settings.left_id, settings.right_id] : null;
  }

  private bump() { this.db.exec('UPDATE settings SET revision=revision+1 WHERE singleton=1'); }

  sync(books: Book[]) {
    this.transaction(() => {
      const prior = this.settings();
      let position = Number(this.db.prepare('SELECT COALESCE(MAX(position), 0) AS position FROM books').get()!.position);
      this.db.exec('UPDATE books SET active=0');
      const upsert = this.db.prepare(`INSERT INTO books(id,library_id,title,author,has_cover,cover_version,position,active)
        VALUES(?,?,?,?,?,?,?,1) ON CONFLICT(id) DO UPDATE SET library_id=excluded.library_id,title=excluded.title,
        author=excluded.author,has_cover=excluded.has_cover,cover_version=excluded.cover_version,active=1`);
      for (const book of [...books].sort((a, b) => a.id - b.id)) {
        upsert.run(book.id, book.libraryId, book.title, book.author, Number(book.hasCover), book.coverVersion, ++position);
      }
      this.db.prepare('UPDATE settings SET last_success=?, last_error=NULL WHERE singleton=1').run(new Date().toISOString());
      this.ensurePair(this.currentPair(prior));
      this.bump();
    });
  }

  failedRefresh(message: string) {
    this.transaction(() => {
      this.db.prepare('UPDATE settings SET last_error=? WHERE singleton=1').run(message);
      this.bump();
    });
  }

  cover(id: number) {
    return this.db.prepare('SELECT id, cover_version AS version FROM books WHERE id=? AND active=1 AND has_cover=1').get(id);
  }

  snapshot() {
    const settings = this.settings();
    const queue = this.queue();
    const { counts, votes, voted, skipped, recent } = this.history(settings.skip_round);
    const pair = this.currentPair(settings);
    return {
      revision: settings.revision,
      queue: queue.map(({ id, title, author, hasCover, coverVersion, pinned, libraryId }) => ({
        id, title, author, libraryId, pinned: Boolean(pinned), comparisons: counts.get(id) ?? 0,
        cover: hasCover ? `/api/cover/${id}?v=${encodeURIComponent(coverVersion)}` : null,
      })),
      matchup: pair,
      comparisons: votes,
      compared: queue.filter(book => counts.has(book.id)).length,
      archived: Number(this.db.prepare('SELECT COUNT(*) AS count FROM books WHERE active=0').get()!.count),
      lastSuccess: settings.last_success,
      stale: Boolean(settings.last_error),
      refreshError: settings.last_error,
      canUndo: Boolean(this.db.prepare('SELECT id FROM events WHERE undone=0 ORDER BY id DESC LIMIT 1').get()),
      canRetry: !pair && skipped.size > 0 && Boolean(choosePair(queue, counts, voted, recent)),
    };
  }

  private assignOrder(ids: number[]) {
    const get = this.db.prepare('SELECT position FROM books WHERE id=?');
    const positions = ids.map(id => Number(get.get(id)!.position)).sort((a, b) => a - b);
    const update = this.db.prepare('UPDATE books SET position=? WHERE id=?');
    ids.forEach((id, index) => update.run(positions[index], id));
  }

  private promote(queue: BookRow[], from: number, to: number): number[] {
    const first = Math.min(from, to), last = Math.max(from, to);
    const original = queue.slice(first, last + 1).map(book => book.id);
    const updated = [...original];
    const [moved] = updated.splice(from - first, 1);
    updated.splice(to - first, 0, moved);
    this.assignOrder(updated);
    return original;
  }

  resetRanking(revision: number) {
    this.transaction(() => {
      if (revision !== this.settings().revision) throw new ConflictError('The queue changed. Review it before resetting.');
      this.db.exec(`DELETE FROM events;
        WITH ranked AS (SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS rank FROM books)
        UPDATE books SET position=ranked.rank, pinned=0 FROM ranked WHERE books.id=ranked.id;
        UPDATE settings SET skip_round=0 WHERE singleton=1;`);
      this.ensurePair(null);
      this.bump();
    });
    return this.snapshot();
  }

  action(revision: number, action: Action) {
    this.transaction(() => {
      const settings = this.settings();
      if (revision !== settings.revision) throw new ConflictError('The queue changed. Please try again.');
      const pair = this.currentPair(settings);
      const queue = this.queue();
      let previousOrder: number[] = [];
      let pinId: number | null = null, priorPin: number | null = null, winner: number | null = null;
      let preferred = pair;
      if (action.type === 'undo') {
        const event = this.db.prepare('SELECT * FROM events WHERE undone=0 ORDER BY id DESC LIMIT 1').get() as unknown as Event | undefined;
        if (!event) throw new ActionError('There is nothing to undo.');
        const order = JSON.parse(event.prior_order) as number[];
        if (order.length) this.assignOrder(order);
        if (event.pin_id !== null) this.db.prepare('UPDATE books SET pinned=? WHERE id=?').run(event.prior_pin, event.pin_id);
        this.db.prepare('UPDATE events SET undone=1 WHERE id=?').run(event.id);
        this.db.prepare('UPDATE settings SET skip_round=? WHERE singleton=1').run(event.skip_round);
        preferred = event.left_id !== null && event.right_id !== null ? [event.left_id, event.right_id] : null;
      } else {
        switch (action.type) {
          case 'vote': {
            if (!pair || !pair.includes(action.winner)) throw new ActionError('Choose one of the current books.');
            winner = action.winner;
            const loser = pair.find(id => id !== winner)!;
            const from = queue.findIndex(book => book.id === winner), to = queue.findIndex(book => book.id === loser);
            if (from > to) previousOrder = this.promote(queue, from, to);
            preferred = null;
            break;
          }
          case 'skip':
            if (!pair) throw new ActionError('There is no matchup to skip.');
            preferred = null;
            break;
          case 'move': {
            const from = queue.findIndex(book => book.id === action.id);
            if (from < 0 || !Number.isInteger(action.rank) || action.rank < 1 || action.rank > queue.length) throw new ActionError('Choose a valid queue position.');
            if (from !== action.rank - 1) previousOrder = this.promote(queue, from, action.rank - 1);
            pinId = action.id;
            priorPin = queue[from].pinned;
            this.db.prepare('UPDATE books SET pinned=1 WHERE id=?').run(pinId);
            break;
          }
          case 'release': {
            const book = queue.find(book => book.id === action.id);
            if (!book?.pinned) throw new ActionError('This book is not held in place.');
            pinId = book.id;
            priorPin = book.pinned;
            this.db.prepare('UPDATE books SET pinned=0 WHERE id=?').run(pinId);
            break;
          }
          case 'retry':
            if (!this.snapshot().canRetry) throw new ActionError('There are no skipped matchups to revisit.');
            this.db.exec('UPDATE settings SET skip_round=skip_round+1 WHERE singleton=1');
            break;
        }
        this.db.prepare(`INSERT INTO events(kind,left_id,right_id,winner,prior_order,pin_id,prior_pin,skip_round)
          VALUES(?,?,?,?,?,?,?,?)`).run(action.type, pair?.[0] ?? null, pair?.[1] ?? null, winner, JSON.stringify(previousOrder), pinId, priorPin, settings.skip_round);
      }
      this.ensurePair(preferred);
      this.bump();
    });
    return this.snapshot();
  }
}
