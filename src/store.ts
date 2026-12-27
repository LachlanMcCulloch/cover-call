import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import type { Book } from './bookorbit.ts';

type Pair = [number, number];
type BookRow = Book & { position: number; active: number; pinned: number };
type Settings = { revision: number; left_id: number | null; right_id: number | null; last_success: string | null; last_error: string | null; skip_round: number };
type Event = { id: number; kind: string; left_id: number | null; right_id: number | null; winner: number | null; prior_order: string; pin_id: number | null; prior_pin: number | null; skip_round: number };
export type Action = { type: 'vote'; winner: number } | { type: 'skip' } | { type: 'undo' } | { type: 'move'; id: number; rank: number } | { type: 'release'; id: number } | { type: 'retry' | 'refine' | 'pause' } | { type: 'skip_one' | 'remove' | 'restore'; id: number };
export class ActionError extends Error {}
export class ConflictError extends Error {}

export function savedSource(path: string): string | null {
  if (!existsSync(path)) return null;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const scoped = db.prepare("SELECT name FROM pragma_table_info('settings') WHERE name='account_id'").get();
    const source = scoped ? db.prepare('SELECT source FROM settings WHERE account_id=?').get(OWNER_ACCOUNT)?.source : db.prepare('SELECT source FROM settings WHERE singleton=1').get()?.source;
    if (typeof source !== 'string') throw new Error('Invalid queue database.');
    return source;
  } finally { db.close(); }
}

const pairKey = (a: number, b: number) => a < b ? `${a}:${b}` : `${b}:${a}`;

/** Prefer fresh covers, then vary the challenge without changing rank order. */
function choosePair(queue: BookRow[], counts: Map<number, number>, excluded: Set<string>, recent: Pair[], rematches?: Set<string>): Pair | null {
  const segments: BookRow[][] = [[]];
  for (const book of queue) {
    if (book.pinned) segments.push([]);
    else segments.at(-1)!.push(book);
  }
  const cooldown = new Map<number, number>();
  recent.forEach((pair, i) => pair.forEach(id => cooldown.set(id, 3 ** i)));
  const last: number[] = recent.at(-1) ?? [];
  const author = (book: BookRow) => book.author.trim().toLowerCase();
  const previous = queue.filter(book => last.includes(book.id));
  const authors = new Set(previous.map(author).filter(name => name !== 'unknown author'));
  const ranks = new Map(queue.map((book, i) => [book.id, i]));
  const band = (book: BookRow) => Math.floor(4 * ranks.get(book.id)! / queue.length);
  const bands = new Set(previous.map(band));
  const roll = Math.random();
  const target = roll < 0.7 ? 'near' : roll < 0.9 ? 'explore' : 'wild';
  // Extra rounds usually focus on the top twenty, but keep the whole queue in play.
  const focus = !!rematches && Math.random() < 0.65;
  const preferNew = !!rematches && Math.random() < 0.9;
  let best: Pair | null = null;
  let score: number[] = [];
  let ties = 0;

  function consider(a: BookRow, b: BookRow, distance: number, size: number, discovery: boolean) {
    const left = counts.get(a.id) ?? 0, right = counts.get(b.id) ?? 0;
    if ((!rematches && left >= 3 && right >= 3) || excluded.has(pairKey(a.id, b.id))) return;
    const kind = distance <= 2 ? 'near' : distance >= Math.ceil(size / 2) ? 'wild' : 'explore';
    const next = [
      (cooldown.get(a.id) ?? 0) + (cooldown.get(b.id) ?? 0),
      Number(authors.has(author(a))) + Number(authors.has(author(b))),
      Number(focus && (ranks.get(a.id)! >= 20 || ranks.get(b.id)! >= 20)),
      Number(preferNew && rematches?.has(pairKey(a.id, b.id))),
      discovery ? Number(size >= 4 && distance <= Math.ceil(size / 4)) : Number(kind !== target),
      left + right,
      Number(author(a) === author(b)),
      Number(bands.has(band(a))) + Number(bands.has(band(b))),
    ];
    // Compare priorities in order. A sparse library can relax any preference.
    const diff = next.findIndex((value, i) => value !== score[i]);
    if (diff < 0) {
      ties++;
      if (Math.random() >= 1 / ties) return;
    } else {
      if (next[diff] > score[diff]) return;
      score = next;
      ties = 1;
    }
    best = [a.id, b.id];
  }

  // Examine all small pools. For large pools sample wider opponents alongside
  // neighbors, with a full fallback so exclusions cannot strand a valid pair.
  function scan(pool: BookRow[], discovery: boolean, exhaustive: boolean) {
    const n = pool.length;
    for (let i = 0; i < n - 1; i++) {
      const check = (j: number) => consider(pool[i], pool[j], j - i, n, discovery);
      if (exhaustive || n <= 32) {
        for (let j = i + 1; j < n; j++) check(j);
      } else {
        check(i + 1);
        if (i + 2 < n) check(i + 2);
        for (let k = 0; k < 16; k++) {
          const j = Math.floor(Math.random() * n);
          if (j > i + 2) check(j);
        }
      }
    }
  }

  const pools = segments.filter(s => s.length > 1);
  if (!recent.length && !counts.size && pools.length && !excluded.size) return [pools[0][0].id, pools[0][1].id];
  const fresh = pools.map(s => s.filter(book => !counts.has(book.id)));
  for (const exhaustive of [false, true]) {
    for (const pool of fresh) scan(pool, true, exhaustive);
    if (best || !fresh.some(pool => pool.length > 32)) break;
  }
  if (!best) {
    pools.forEach((pool, i) => {
      for (const newcomer of fresh[i]) {
        for (const other of pool) {
          if (counts.has(other.id)) consider(newcomer, other, 0, 0, true);
        }
      }
    });
  }
  if (!best) {
    for (const pool of pools) scan(pool, false, false);
    if (!best) for (const pool of pools) {
      if (pool.length > 32 && pool.some(book => (counts.get(book.id) ?? 0) < 3)) scan(pool, false, true);
    }
  }
  // Retrying the same skipped matchup should preserve its left and right covers.
  if (best && last.length === 2 && last.includes(best[0]) && last.includes(best[1])) return [last[0], last[1]];
  return best && Math.random() < 0.5 ? [best[1], best[0]] : best;
}

export const OWNER_ACCOUNT = 'owner';

const schema = `
  CREATE TABLE IF NOT EXISTS settings (
    account_id TEXT PRIMARY KEY NOT NULL, source TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
    left_id INTEGER, right_id INTEGER, last_success TEXT, last_error TEXT, skip_round INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS books (
    account_id TEXT NOT NULL REFERENCES settings(account_id), id INTEGER NOT NULL,
    library_id INTEGER NOT NULL, title TEXT NOT NULL, author TEXT NOT NULL,
    has_cover INTEGER NOT NULL, cover_version TEXT NOT NULL, position INTEGER NOT NULL,
    active INTEGER NOT NULL DEFAULT 1, pinned INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (account_id, id)
  );
  CREATE INDEX IF NOT EXISTS book_order ON books(account_id, active, position);
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY, account_id TEXT NOT NULL REFERENCES settings(account_id),
    kind TEXT NOT NULL, left_id INTEGER, right_id INTEGER, winner INTEGER,
    prior_order TEXT NOT NULL DEFAULT '[]', pin_id INTEGER, prior_pin INTEGER, skip_round INTEGER NOT NULL,
    undone INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS event_history ON events(account_id, undone, id);`;

export class Store {
  readonly db: DatabaseSync;
  readonly accountId: string;
  constructor(path: string, source: string, accountId = OWNER_ACCOUNT) {
    if (!accountId.trim()) throw new Error('A queue account ID is required.');
    this.accountId = accountId;
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
      this.transaction(() => {
        const legacy = this.db.prepare("SELECT name FROM pragma_table_info('settings') WHERE name = 'singleton'").get();
        if (legacy) {
          this.db.exec(`ALTER TABLE settings RENAME TO legacy_settings;
            ALTER TABLE books RENAME TO legacy_books;
            ALTER TABLE events RENAME TO legacy_events;
            DROP INDEX IF EXISTS book_order;`);
        }
        this.db.exec(schema);
        if (legacy) {
          this.db.prepare(`INSERT INTO settings(account_id, source, revision, left_id, right_id, last_success, last_error, skip_round)
            SELECT ?, source, revision, left_id, right_id, last_success, last_error, skip_round FROM legacy_settings`).run(OWNER_ACCOUNT);
          this.db.prepare(`INSERT INTO books(account_id, id, library_id, title, author, has_cover, cover_version, position, active, pinned)
            SELECT ?, id, library_id, title, author, has_cover, cover_version, position, active, pinned FROM legacy_books`).run(OWNER_ACCOUNT);
          this.db.prepare(`INSERT INTO events(id, account_id, kind, left_id, right_id, winner, prior_order, pin_id, prior_pin, skip_round, undone, created_at)
            SELECT id, ?, kind, left_id, right_id, winner, prior_order, pin_id, prior_pin, skip_round, undone, created_at FROM legacy_events`).run(OWNER_ACCOUNT);
          this.db.exec('DROP TABLE legacy_events; DROP TABLE legacy_books; DROP TABLE legacy_settings;');
        }
        this.db.prepare('INSERT OR IGNORE INTO settings(account_id, source) VALUES (?, ?)').run(accountId, source);
        const saved = this.db.prepare('SELECT source FROM settings WHERE account_id=?').get(accountId);
        if (saved?.source !== source) throw new Error('This database belongs to a different BookOrbit URL. Use the original URL or a separate data directory.');
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() { this.db.close(); }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  private settings(): Settings {
    return this.db.prepare('SELECT * FROM settings WHERE account_id=?').get(this.accountId) as unknown as Settings;
  }

  private queue(): BookRow[] {
    return this.db.prepare(`SELECT id, library_id AS libraryId, title, author, has_cover AS hasCover,
      cover_version AS coverVersion, position, active, pinned FROM books WHERE account_id=? AND active=1 ORDER BY position, id`).all(this.accountId) as unknown as BookRow[];
  }

  private history(round: number) {
    const removed = new Set<number>();
    let refining = false;
    const counts = new Map<number, number>();
    const voted = new Set<string>();
    const skippedBooks = new Set<number>();
    const skipped = new Set<string>();
    const rows = this.db.prepare("SELECT kind,left_id,right_id,winner,skip_round FROM events WHERE account_id=? AND undone=0 AND kind IN ('vote','skip','skip_books','skip_one','remove','restore','refine','pause') ORDER BY id").all(this.accountId) as unknown as Event[];
    let votes = 0;
    const recent: Pair[] = [];
    for (const event of rows) {
      // Replay per-book choices with the existing undo log. Single-book
      // actions store their subject in winner, leaving the old pair intact.
      if (event.kind === 'refine' || event.kind === 'pause') {
        refining = event.kind === 'refine';
        continue;
      }
      if (event.kind === 'remove' || event.kind === 'restore') {
        skippedBooks.delete(event.winner!);
        if (event.kind === 'remove') removed.add(event.winner!);
        else removed.delete(event.winner!);
        continue;
      }
      if (event.kind === 'skip_one') {
        if (event.skip_round === round) skippedBooks.add(event.winner!);
        continue;
      }
      const a = event.left_id!, b = event.right_id!;
      recent.push([a, b]);
      if (recent.length > 3) recent.shift();
      if (event.kind === 'vote') {
        votes++;
        voted.add(pairKey(a, b));
        counts.set(a, (counts.get(a) ?? 0) + 1);
        counts.set(b, (counts.get(b) ?? 0) + 1);
      } else if (event.skip_round === round) {
        // Older skips deferred only the exact pair.
        if (event.kind === 'skip') skipped.add(pairKey(a, b));
        else skippedBooks.add(a).add(b);
      }
    }
    const eligible = (book: BookRow) => !skippedBooks.has(book.id) && !removed.has(book.id);
    return { counts, voted, skippedBooks, removed, skipped, votes, recent, refining, eligible };
  }

  private setPair(pair: Pair | null) {
    this.db.prepare('UPDATE settings SET left_id=?, right_id=? WHERE account_id=?').run(pair?.[0] ?? null, pair?.[1] ?? null, this.accountId);
  }

  private ensurePair(preferred: Pair | null) {
    const { counts, voted, skipped, recent, refining, eligible } = this.history(this.settings().skip_round);
    const queue = this.queue().filter(eligible);
    const excluded = refining ? skipped : new Set([...voted, ...skipped]);
    if (preferred) {
      const a = queue.findIndex(b => b.id === preferred[0]);
      const b = queue.findIndex(b => b.id === preferred[1]);
      if (a >= 0 && b >= 0 && a !== b && !excluded.has(pairKey(...preferred))
          && !queue.slice(Math.min(a, b), Math.max(a, b) + 1).some(book => book.pinned)) {
        this.setPair(preferred);
        return;
      }
    }
    this.setPair(choosePair(queue, counts, excluded, recent, refining ? voted : undefined));
  }

  private currentPair(settings: Settings): Pair | null {
    return settings.left_id !== null && settings.right_id !== null ? [settings.left_id, settings.right_id] : null;
  }

  private bump() { this.db.prepare('UPDATE settings SET revision=revision+1 WHERE account_id=?').run(this.accountId); }

  sync(books: Book[]) {
    this.transaction(() => {
      const prior = this.settings();
      let position = Number(this.db.prepare('SELECT COALESCE(MAX(position), 0) AS position FROM books WHERE account_id=?').get(this.accountId)!.position);
      this.db.prepare('UPDATE books SET active=0 WHERE account_id=?').run(this.accountId);
      const upsert = this.db.prepare(`INSERT INTO books(account_id,id,library_id,title,author,has_cover,cover_version,position,active)
        VALUES(?,?,?,?,?,?,?,?,1) ON CONFLICT(account_id,id) DO UPDATE SET library_id=excluded.library_id,title=excluded.title,
        author=excluded.author,has_cover=excluded.has_cover,cover_version=excluded.cover_version,active=1`);
      for (const book of [...books].sort((a, b) => a.id - b.id)) {
        upsert.run(this.accountId, book.id, book.libraryId, book.title, book.author, Number(book.hasCover), book.coverVersion, ++position);
      }
      this.db.prepare('UPDATE settings SET last_success=?, last_error=NULL WHERE account_id=?').run(new Date().toISOString(), this.accountId);
      this.ensurePair(this.currentPair(prior));
      this.bump();
    });
  }

  failedRefresh(message: string) {
    this.transaction(() => {
      this.db.prepare('UPDATE settings SET last_error=? WHERE account_id=?').run(message, this.accountId);
      this.bump();
    });
  }

  cover(id: number) {
    return this.db.prepare('SELECT id, cover_version AS version FROM books WHERE account_id=? AND id=? AND active=1 AND has_cover=1').get(this.accountId, id);
  }

  snapshot() {
    const settings = this.settings();
    const queue = this.queue();
    const { counts, votes, skippedBooks, skipped, removed, refining, eligible } = this.history(settings.skip_round);
    const pair = this.currentPair(settings);
    const ranked = queue.filter(eligible);
    // Old databases can contain skips for a specific pair instead of two books.
    const hasRefinement = () => {
      for (let i = 0; i < ranked.length; i++) {
        if (ranked[i].pinned) continue;
        for (let j = i + 1; j < ranked.length && !ranked[j].pinned; j++) {
          if (!skipped.has(pairKey(ranked[i].id, ranked[j].id))) return true;
        }
      }
      return false;
    };
    return {
      revision: settings.revision,
      queue: queue.map(({ id, title, author, hasCover, coverVersion, pinned, libraryId }) => ({
        id, title, author, libraryId, skipped: skippedBooks.has(id), removed: removed.has(id), pinned: Boolean(pinned), comparisons: counts.get(id) ?? 0,
        cover: hasCover ? `/api/cover/${id}?v=${encodeURIComponent(coverVersion)}` : null,
      })),
      matchup: pair,
      comparisons: votes,
      compared: ranked.filter(book => counts.has(book.id)).length,
      archived: Number(this.db.prepare('SELECT COUNT(*) AS count FROM books WHERE account_id=? AND active=0').get(this.accountId)!.count),
      lastSuccess: settings.last_success,
      stale: Boolean(settings.last_error),
      refreshError: settings.last_error,
      canUndo: Boolean(this.db.prepare('SELECT id FROM events WHERE account_id=? AND undone=0 ORDER BY id DESC LIMIT 1').get(this.accountId)),
      refining,
      canRefine: !pair && !refining && hasRefinement(),
      canRetry: !pair && (skipped.size > 0 || queue.some(book => skippedBooks.has(book.id))),
    };
  }

  private assignOrder(ids: number[]) {
    const get = this.db.prepare('SELECT position FROM books WHERE account_id=? AND id=?');
    const positions = ids.map(id => Number(get.get(this.accountId, id)!.position)).sort((a, b) => a - b);
    const update = this.db.prepare('UPDATE books SET position=? WHERE account_id=? AND id=?');
    ids.forEach((id, index) => update.run(positions[index], this.accountId, id));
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
      this.db.prepare('DELETE FROM events WHERE account_id=?').run(this.accountId);
      this.db.prepare(`WITH ranked AS (SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS rank FROM books WHERE account_id=?)
        UPDATE books SET position=ranked.rank, pinned=0 FROM ranked WHERE books.account_id=? AND books.id=ranked.id`).run(this.accountId, this.accountId);
      this.db.prepare('UPDATE settings SET skip_round=0 WHERE account_id=?').run(this.accountId);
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
      const history = this.history(settings.skip_round);
      const all = this.queue();
      const queue = all.filter(history.eligible);
      let previousOrder: number[] = [];
      let pinId: number | null = null, priorPin: number | null = null, winner: number | null = null;
      let preferred = pair;
      if (action.type === 'undo') {
        const event = this.db.prepare('SELECT * FROM events WHERE account_id=? AND undone=0 ORDER BY id DESC LIMIT 1').get(this.accountId) as unknown as Event | undefined;
        if (!event) throw new ActionError('There is nothing to undo.');
        const order = JSON.parse(event.prior_order) as number[];
        if (order.length) this.assignOrder(order);
        if (event.pin_id !== null) this.db.prepare('UPDATE books SET pinned=? WHERE account_id=? AND id=?').run(event.prior_pin, this.accountId, event.pin_id);
        this.db.prepare('UPDATE events SET undone=1 WHERE account_id=? AND id=?').run(this.accountId, event.id);
        this.db.prepare('UPDATE settings SET skip_round=? WHERE account_id=?').run(event.skip_round, this.accountId);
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
          case 'skip_one':
          case 'remove':
          case 'restore': {
            const book = all.find(book => book.id === action.id);
            if (!book || (action.type === 'restore' && history.eligible(book))
                || (action.type === 'skip_one' && !history.eligible(book))
                || (action.type === 'remove' && history.removed.has(book.id))) {
              throw new ActionError('This book is not available for that action.');
            }
            winner = book.id;
            if (book.pinned && action.type !== 'restore') {
              pinId = book.id;
              priorPin = book.pinned;
              this.db.prepare('UPDATE books SET pinned=0 WHERE account_id=? AND id=?').run(this.accountId, pinId);
            }
            break;
          }
          case 'refine':
            if (!this.snapshot().canRefine) throw new ActionError('There are no available pairs to refine.');
            break;
          case 'pause':
            if (!history.refining) throw new ActionError('Refinement is not running.');
            preferred = null;
            break;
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
            this.db.prepare('UPDATE books SET pinned=1 WHERE account_id=? AND id=?').run(this.accountId, pinId);
            break;
          }
          case 'release': {
            const book = queue.find(book => book.id === action.id);
            if (!book?.pinned) throw new ActionError('This book is not held in place.');
            pinId = book.id;
            priorPin = book.pinned;
            this.db.prepare('UPDATE books SET pinned=0 WHERE account_id=? AND id=?').run(this.accountId, pinId);
            break;
          }
          case 'retry':
            if (!this.snapshot().canRetry) throw new ActionError('There are no skipped matchups to revisit.');
            this.db.prepare('UPDATE settings SET skip_round=skip_round+1 WHERE account_id=?').run(this.accountId);
            break;
        }
        this.db.prepare(`INSERT INTO events(account_id,kind,left_id,right_id,winner,prior_order,pin_id,prior_pin,skip_round)
          VALUES(?,?,?,?,?,?,?,?,?)`).run(this.accountId, action.type === 'skip' ? 'skip_books' : action.type, pair?.[0] ?? null, pair?.[1] ?? null, winner, JSON.stringify(previousOrder), pinId, priorPin, settings.skip_round);
      }
      this.ensurePair(preferred);
      this.bump();
    });
    return this.snapshot();
  }
}
