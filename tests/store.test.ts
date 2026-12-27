import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store, ConflictError } from '../src/store.ts';
import type { Book } from '../src/bookorbit.ts';

const book = (id: number): Book => ({ id, libraryId: 1, title: `Book ${id}`, author: 'Author', hasCover: false, coverVersion: '1' });
const ids = (store: Store) => store.snapshot().queue.map(b => b.id);

test('votes, skips, archive, manual anchors and undo survive sync and reopening', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cover-call-store-'));
  const path = join(dir, 'queue.sqlite');
  let store = new Store(path, 'http://example.invalid');
  try {
    store.sync([1, 2, 3, 4, 5, 6].map(book));
    assert.deepEqual(ids(store), [1, 2, 3, 4, 5, 6]);
    const initial = store.snapshot();
    assert.deepEqual(initial.matchup, [1, 2]);
    store.action(initial.revision, { type: 'vote', winner: 2 });
    assert.deepEqual(ids(store), [2, 1, 3, 4, 5, 6]);
    assert.throws(() => store.action(initial.revision, { type: 'skip' }), ConflictError);
    const next = store.snapshot();
    store.action(next.revision, { type: 'skip' });
    assert.equal(store.snapshot().comparisons, 1);
    assert.notDeepEqual(store.snapshot().matchup, next.matchup);
    store.action(store.snapshot().revision, { type: 'undo' });
    assert.deepEqual(store.snapshot().matchup, next.matchup);
    store.action(store.snapshot().revision, { type: 'undo' });
    assert.deepEqual(ids(store), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(store.snapshot().matchup, initial.matchup);
    store.action(store.snapshot().revision, { type: 'move', id: 5, rank: 2 });
    assert.deepEqual(ids(store), [1, 5, 2, 3, 4, 6]);
    assert.equal(store.snapshot().queue[1].pinned, true);
    while (store.snapshot().matchup) {
      const snap = store.snapshot();
      store.action(snap.revision, { type: 'vote', winner: snap.matchup![1] });
      assert.equal(store.snapshot().queue[1].id, 5);
    }
    const order = ids(store);
    store.sync([1, 2, 3, 4, 5, 6, 7].map(book));
    assert.deepEqual(ids(store), [...order, 7]);
    const last = store.snapshot();
    store.failedRefresh('Mock outage');
    assert.deepEqual(ids(store), [...order, 7]);
    assert.equal(store.snapshot().stale, true);
    assert.equal(store.snapshot().lastSuccess, last.lastSuccess);
    store.sync([1, 2, 3, 4, 6, 7].map(book));
    assert.equal(store.snapshot().archived, 1);
    assert(!ids(store).includes(5));
    const before = store.snapshot();
    store.close();
    store = new Store(path, 'http://example.invalid');
    assert.deepEqual(store.snapshot(), before);
    store.sync([1, 2, 3, 4, 5, 6, 7].map(book));
    assert.equal(store.snapshot().queue.find(b => b.id === 5)?.pinned, true);
    assert.deepEqual(ids(store), [...order, 7]);
    store.action(store.snapshot().revision, { type: 'release', id: 5 });
    assert.equal(store.snapshot().queue.find(b => b.id === 5)?.pinned, false);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('skipping the only pair can be revisited and undone', () => {
  const store = new Store(':memory:', 'mock');
  try {
    store.sync([book(1), book(2)]);
    const start = store.snapshot();
    store.action(start.revision, { type: 'skip' });
    assert.equal(store.snapshot().matchup, null);
    assert.equal(store.snapshot().canRetry, true);
    assert.equal(store.snapshot().comparisons, 0);
    store.action(store.snapshot().revision, { type: 'retry' });
    assert.deepEqual(store.snapshot().matchup, start.matchup);
    store.action(store.snapshot().revision, { type: 'undo' });
    assert.equal(store.snapshot().canRetry, true);
    store.action(store.snapshot().revision, { type: 'undo' });
    assert.deepEqual(store.snapshot().matchup, start.matchup);
  } finally { store.close(); }
});

test('undo of a comparison after sync retains added and archived records', () => {
  const store = new Store(':memory:', 'mock');
  try {
    store.sync([book(1), book(2), book(3)]);
    store.action(store.snapshot().revision, { type: 'vote', winner: 2 });
    store.sync([book(2), book(3), book(4)]);
    store.action(store.snapshot().revision, { type: 'undo' });
    assert.deepEqual(ids(store), [2, 3, 4]);
    assert.equal(store.snapshot().comparisons, 0);
    assert.equal(store.snapshot().archived, 1);
    store.sync([book(1), book(2), book(3), book(4)]);
    assert.deepEqual(ids(store), [1, 2, 3, 4]);
  } finally { store.close(); }
});

test('accounts sharing a database have independent books, revisions and history', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cover-call-accounts-'));
  const path = join(dir, 'queue.sqlite');
  const owner = new Store(path, 'mock');
  const reader = new Store(path, 'mock', 'reader');
  try {
    owner.sync([book(1), book(2), { ...book(3), hasCover: true }]);
    reader.sync([book(1), { ...book(2), title: 'Reader edition', hasCover: true }, book(4)]);
    const readerStart = reader.snapshot();
    owner.action(owner.snapshot().revision, { type: 'vote', winner: 2 });
    owner.action(owner.snapshot().revision, { type: 'move', id: 3, rank: 1 });
    owner.failedRefresh('Owner connection unavailable');
    assert.deepEqual(reader.snapshot(), readerStart);
    assert.equal(reader.cover(3), undefined);
    assert.equal(owner.cover(2), undefined);
    const ownerStart = owner.snapshot();
    reader.action(readerStart.revision, { type: 'skip' });
    reader.action(reader.snapshot().revision, { type: 'undo' });
    reader.sync([book(1)]);
    assert.equal(reader.snapshot().archived, 2);
    assert.deepEqual(owner.snapshot(), ownerStart);
    reader.resetRanking(reader.snapshot().revision);
    assert.deepEqual(owner.snapshot(), ownerStart);
    reader.close();
    const reopened = new Store(path, 'mock', 'reader');
    try {
      assert.deepEqual(ids(reopened), [1]);
      assert.equal(reopened.snapshot().archived, 2);
    } finally { reopened.close(); }
    assert.throws(() => new Store(path, 'another-source', 'reader'), /different BookOrbit URL/);
  } finally {
    if (reader.db.isOpen) reader.close();
    owner.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the legacy single-user schema migrates its ranking and undo history to the owner', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cover-call-migrate-'));
  const path = join(dir, 'queue.sqlite');
  const legacy = new DatabaseSync(path);
  legacy.exec(`CREATE TABLE books (
    id INTEGER PRIMARY KEY, library_id INTEGER NOT NULL, title TEXT NOT NULL, author TEXT NOT NULL,
    has_cover INTEGER NOT NULL, cover_version TEXT NOT NULL, position INTEGER NOT NULL,
    active INTEGER NOT NULL DEFAULT 1, pinned INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX book_order ON books(active, position);
  CREATE TABLE settings (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1), source TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
    left_id INTEGER, right_id INTEGER, last_success TEXT, last_error TEXT, skip_round INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE events (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL, left_id INTEGER, right_id INTEGER, winner INTEGER,
    prior_order TEXT NOT NULL DEFAULT '[]', pin_id INTEGER, prior_pin INTEGER, skip_round INTEGER NOT NULL,
    undone INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  INSERT INTO settings VALUES(1,'mock',5,NULL,NULL,'2026-01-01',NULL,0);
  INSERT INTO books VALUES(1,1,'Book 1','Author',0,'1',2,1,0),(2,1,'Book 2','Author',0,'1',1,1,0);
  INSERT INTO events(id,kind,left_id,right_id,winner,prior_order,skip_round) VALUES(1,'vote',1,2,2,'[1,2]',0);`);
  legacy.close();
  try {
    assert.throws(() => new Store(path, 'wrong-source'), /different BookOrbit URL/);
    const owner = new Store(path, 'mock');
    try {
      assert.deepEqual(ids(owner), [2, 1]);
      assert.equal(owner.snapshot().revision, 5);
      assert.equal(owner.snapshot().comparisons, 1);
      assert.equal(owner.snapshot().lastSuccess, '2026-01-01');
      owner.action(5, { type: 'undo' });
      assert.deepEqual(ids(owner), [1, 2]);
      assert.equal(owner.snapshot().comparisons, 0);
    } finally { owner.close(); }
    const reopened = new Store(path, 'mock');
    try { assert.deepEqual(ids(reopened), [1, 2]); }
    finally { reopened.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('discovery rotates through unseen books and refinement avoids immediately repeating covers', () => {
  const store = new Store(':memory:', 'mock');
  try {
    store.sync([1, 2, 3, 4, 5, 6, 7, 8].map(book));
    const seen = new Set<number>();
    let prior: number[] = [];
    const pairs = new Set<string>();
    for (let i = 0; i < 4; i++) {
      const snap = store.snapshot();
      assert(snap.matchup);
      assert(snap.matchup.every(id => !seen.has(id)), 'discovery shows two fresh covers');
      if (i === 1 || i === 2) assert(Math.abs(snap.matchup[0] - snap.matchup[1]) > 1);
      prior = snap.matchup;
      pairs.add([...prior].sort((a, b) => a - b).join(':'));
      snap.matchup.forEach(id => seen.add(id));
      store.action(snap.revision, { type: 'vote', winner: snap.matchup[1] });
    }
    assert.equal(seen.size, 8);
    assert.equal(store.snapshot().compared, 8);
    for (let i = 0; i < 24 && store.snapshot().matchup; i++) {
      const snap = store.snapshot();
      const current = snap.matchup!;
      const key = [...current].sort((a, b) => a - b).join(':');
      assert(!pairs.has(key), 'a voted matchup never repeats');
      pairs.add(key);
      if (i === 0) assert(current.every(id => !prior.includes(id)), 'refinement leaves the last discovery pair behind');
      prior = current;
      store.action(snap.revision, { type: 'vote', winner: current[0] });
    }
    assert.equal(store.snapshot().matchup, null);
    assert(store.snapshot().comparisons <= 24);
  } finally { store.close(); }
});

test('reset ranking clears all history and restores a fresh queue without changing library membership', () => {
  const store = new Store(':memory:', 'mock');
  try {
    store.sync([1, 2, 3, 4, 5].map(book));
    const initial = store.snapshot();
    store.action(initial.revision, { type: 'vote', winner: 2 });
    store.action(store.snapshot().revision, { type: 'skip' });
    store.action(store.snapshot().revision, { type: 'move', id: 1, rank: 1 });
    store.sync([1, 2, 3, 4].map(book));
    const before = store.snapshot();
    assert.throws(() => store.resetRanking(initial.revision), ConflictError);
    assert.deepEqual(store.snapshot(), before);
    const reset = store.resetRanking(before.revision);
    assert.equal(reset.revision, before.revision + 1);
    assert.deepEqual(reset.queue.map(book => book.id), [1, 2, 3, 4]);
    assert(reset.queue.every(book => !book.pinned && book.comparisons === 0));
    assert.deepEqual(reset.matchup, initial.matchup);
    assert.equal(reset.comparisons, 0);
    assert.equal(reset.compared, 0);
    assert.equal(reset.canUndo, false);
    assert.equal(reset.canRetry, false);
    assert.equal(reset.archived, 1);
    assert.equal(reset.lastSuccess, before.lastSuccess);
    store.sync([1, 2, 3, 4, 5].map(book));
    assert.deepEqual(store.snapshot().queue.map(book => book.id), [1, 2, 3, 4, 5]);
    assert(store.snapshot().queue.every(book => !book.pinned && book.comparisons === 0));
  } finally { store.close(); }
});

test('skip excludes both books in a mixed pair even after a new arrival', () => {
  const store = new Store(':memory:', 'mock');
  try {
    store.sync([1, 2, 3].map(book));
    const start = store.snapshot();
    const voted = store.action(start.revision, { type: 'vote', winner: start.matchup![0] });
    const skipped = store.action(voted.revision, { type: 'skip' });
    assert.equal(skipped.matchup, null);
    assert.deepEqual(skipped.queue.filter(b => b.skipped).map(b => b.comparisons).sort(), [0, 1]);
    store.sync([1, 2, 3, 4].map(book));
    const refreshed = store.snapshot();
    assert.ok(refreshed.matchup?.includes(4));
    assert.ok(refreshed.matchup?.every(id => !voted.matchup!.includes(id)));
    const restored = store.action(refreshed.revision, { type: 'undo' });
    assert.deepEqual(restored.matchup, voted.matchup);
    assert.ok(restored.queue.every(b => !b.skipped));
  } finally { store.close(); }
});

test('shuffle rests three pairs and avoids consecutive authors when alternatives exist', () => {
  const store = new Store(':memory:', 'mock');
  try {
    store.sync(Array.from({ length: 24 }, (_, i) => ({ ...book(i + 1), author: 'Writer ' + (i % 8) })));
    const recent: number[][] = [];
    for (let turn = 0; turn < 16; turn++) {
      const { matchup, revision } = store.snapshot();
      assert(matchup);
      assert(matchup.every(id => !recent.flat().includes(id)));
      if (turn < 6 || turn >= 12) {
        const prior = recent.at(-1) ?? [];
        assert(matchup.every(id => !prior.some(other => id % 8 === other % 8)));
      }
      recent.push(matchup);
      if (recent.length > 3) recent.shift();
      store.action(revision, { type: 'vote', winner: matchup[0] });
    }
  } finally { store.close(); }
});

test('individual exclusions persist, restore separately, and use visible ranks for moves', () => {
  const dir = mkdtempSync(join(tmpdir(), 'shelves-'));
  const path = join(dir, 'queue.sqlite');
  let store = new Store(path, 'mock');
  const books = [1, 2, 3, 4, 5, 6].map(book);
  try {
    store.sync(books);
    const voted = store.action(store.snapshot().revision, { type: 'vote', winner: 2 });
    const skipped = store.action(voted.revision, { type: 'skip_one', id: 2 });
    assert.equal(skipped.queue[0].skipped, true);
    assert.equal(skipped.compared, 1);
    const removed = store.action(skipped.revision, { type: 'remove', id: 1 });
    store.close();
    store = new Store(path, 'mock');
    assert.deepEqual(store.snapshot(), removed);
    store.sync(books.slice(1));
    store.sync(books);
    const moved = store.action(store.snapshot().revision, { type: 'move', id: 6, rank: 1 });
    assert.equal(moved.queue.filter(b => !b.removed && !b.skipped)[0].id, 6);
    assert(moved.queue.find(b => b.id === 1)?.removed);
    const back = store.action(moved.revision, { type: 'restore', id: 2 });
    assert.equal(back.compared, 1);
    assert.equal(back.queue.find(b => b.id === 2)?.comparisons, 1);
    assert(!back.matchup?.includes(1));
    assert(store.action(back.revision, { type: 'undo' }).queue.find(b => b.id === 2)?.skipped);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('refinement continues beyond the first pass, respects exclusions, and can pause and resume', () => {
  const store = new Store(':memory:', 'mock');
  try {
    store.sync([1, 2, 3, 4, 5, 6, 7, 8].map(book));
    let s = store.action(store.snapshot().revision, { type: 'remove', id: 8 });
    s = store.action(s.revision, { type: 'skip_one', id: 7 });
    while (s.matchup) s = store.action(s.revision, { type: 'vote', winner: s.matchup[0] });
    assert(s.canRefine && s.canRetry);
    const first = s.comparisons;
    s = store.action(s.revision, { type: 'refine' });
    for (let i = 0; i < 40; i++) {
      assert(s.refining && s.matchup && s.matchup.every(id => id < 7));
      s = store.action(s.revision, { type: 'vote', winner: s.matchup[0] });
    }
    assert.equal(s.comparisons, first + 40);
    const paused = store.action(s.revision, { type: 'pause' });
    assert(!paused.refining && !paused.matchup && paused.canRefine);
    assert.deepEqual(store.action(paused.revision, { type: 'undo' }).matchup, s.matchup);
    const stopped = store.action(store.snapshot().revision, { type: 'pause' });
    const resumed = store.action(stopped.revision, { type: 'retry' });
    assert(!resumed.queue.some(b => b.skipped));
    assert(resumed.queue.find(b => b.id === 8)?.removed);
  } finally { store.close(); }
});
