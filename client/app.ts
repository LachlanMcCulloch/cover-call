interface QueueBook {
  id: number;
  title: string;
  author: string;
  skipped: boolean;
  removed: boolean;
  pinned: boolean;
  comparisons: number;
  cover: string | null;
}
interface State {
  scope?: string;
  revision: number;
  queue: QueueBook[];
  matchup: [number, number] | null;
  comparisons: number;
  compared: number;
  archived: number;
  lastSuccess: string | null;
  stale: boolean;
  refreshError: string | null;
  canUndo: boolean;
  canRetry: boolean;
  canRefine: boolean;
  refining: boolean;
}

function element<T extends HTMLElement>(id: string): T { return document.getElementById(id) as T; }
function make<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.textContent = text;
  return node;
}

const matchup = element('matchup');
const shelves = ['ranked', 'skipped', 'removed'] as const;
let shelf: typeof shelves[number] = 'ranked';
const visibleQueue = (current: State) => current.queue.filter(book => !book.skipped && !book.removed);
const queueList = element<HTMLOListElement>('queue-list');
const refreshButton = element<HTMLButtonElement>('refresh');
const undoButton = element<HTMLButtonElement>('undo');
const skipButton = element<HTMLButtonElement>('skip');
const dialog = element<HTMLDialogElement>('move-dialog');
const moveRank = element<HTMLInputElement>('move-rank');
let state: State | null = null;
let sessionScope: string | undefined;
let busy = false;
let refreshing = false;
let movedId: number | null = null;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const hint = element('matchup-hint');
const coverLoads = new WeakMap<HTMLImageElement, Promise<void>>();
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
type ActionPayload = { type: 'vote'; winner: number } | { type: 'skip' | 'undo' | 'retry' | 'refine' | 'pause' } | { type: 'move'; id: number; rank: number } | { type: 'release' | 'remove' | 'restore' | 'skip_one'; id: number };

function cover(book: QueueBook, large: boolean) {
  const frame = make('span', 'cover');
  const placeholder = make('span', 'cover-placeholder');
  placeholder.append(make('span', 'placeholder-title', book.title), make('span', 'placeholder-author', book.author));
  if (large) placeholder.append(make('span', 'cover-label', 'Cover unavailable'));
  placeholder.setAttribute('aria-hidden', 'true');
  frame.append(placeholder);
  if (book.cover) {
    const img = make('img');
    img.alt = '';
    img.loading = large ? 'eager' : 'lazy';
    img.decoding = 'async';
    img.addEventListener('error', () => img.remove(), { once: true });
    if (large) img.classList.add('cover-loading');
    img.src = book.cover;
    frame.append(img);
    if (large) {
      coverLoads.set(img, img.decode().then(() => {
        img.classList.remove('cover-loading');
      }, () => img.remove()));
    }
  }
  return frame;
}

function choice(book: QueueBook) {
  const button = make('button', 'book-choice');
  button.type = 'button';
  button.dataset.bookId = String(book.id);
  button.setAttribute('aria-label', `Choose ${book.title} by ${book.author}`);
  const info = make('span', 'choice-info');
  info.append(make('span', 'book-title', book.title), make('span', 'book-author', book.author));
  button.append(cover(book, true), info);
  button.addEventListener('click', async event => {
    const keyboard = event.detail === 0;
    await action({ type: 'vote', winner: book.id });
    if (keyboard && !results.open) matchup.querySelector<HTMLButtonElement>('.book-choice')?.focus();
  });
  return button;
}

function reportError(message = '') {
  const error = element('action-error');
  error.textContent = message;
  error.hidden = !message;
}

function renderStatus() {
  const status = element('sync-status');
  const error = element('sync-error');
  const dot = make('span', `status-dot${state?.stale ? ' stale' : ''}`);
  let message = 'Awaiting sync';
  if (refreshing) message = 'Refreshing…';
  else if (state?.stale) message = state.lastSuccess ? 'Library is stale' : 'Library unavailable';
  else if (state?.lastSuccess) message = 'Synced';
  status.title = state?.lastSuccess ? `Last successful refresh: ${new Date(state.lastSuccess).toLocaleString()}` : '';
  if (status.textContent !== message) status.replaceChildren(dot, document.createTextNode(message));
  error.hidden = !state?.stale;
  if (state?.stale) {
    const last = state.lastSuccess ? ` Showing the saved queue from ${new Date(state.lastSuccess).toLocaleString()}.` : '';
    error.textContent = `${state.refreshError ?? 'Refresh failed.'}${last}`;
  }
}

const quick = element<HTMLButtonElement>('quick');
const results = element<HTMLDialogElement>('results');
type PickResult = { book: QueueBook; from: number; to: number };
// Keep non-voting actions in the history so undo mirrors the server.
let round: (PickResult | null)[] | null = null;

function progressDisplay() {
  if (!state) return;
  element('progress').textContent = round ? `Quick Five · ${round.filter(Boolean).length}/5` : '';
  quick.textContent = round ? 'End round' : 'Quick Five';
}

function summary(picks: PickResult[]) {
  round = null;
  const climbs = picks.filter(p => p.from > p.to);
  const best = climbs.sort((a,b) => (b.from - b.to) - (a.from - a.to))[0] ?? picks[picks.length - 1];
  element('result-title').textContent = picks.length === 5 ? 'Five picks in the books' : 'Round recap';
  element('highlight').replaceChildren(cover(best.book, false),
    make('small', '', climbs.length ? 'Biggest climb' : 'Last pick'),
    make('strong', '', best.book.title),
    make('span', '', climbs.length ? `↑ ${best.from - best.to} · #${best.from} → #${best.to}` : `Held #${best.to}`));
  const entries = climbs.filter(p => p.from > 10 && p.to <= 10).length;
  element('stats').textContent = `${picks.length} pick${picks.length === 1 ? '' : 's'} · ${climbs.length} climb${climbs.length === 1 ? '' : 's'}` +
    (entries ? ` · ${entries} into the top 10` : '');
  element('again').hidden = !state?.matchup;
  results.showModal();
}

quick.onclick = () => {
  const picks = round?.filter((p): p is PickResult => !!p);
  if (picks?.length) summary(picks);
  else round = round ? null : [];
  progressDisplay();
};
element('again').onclick = () => { results.close(); round = []; progressDisplay(); };
element('dismiss').onclick = () => results.close();
function showRanked() {
  if (shelf !== 'ranked') element('ranked').click();
  queueList.scrollTop = 0;
}
element('podium').onclick = showRanked;
element('see-queue').onclick = () => { results.close(); showRanked(); location.hash = 'queue'; element('queue').scrollIntoView(); };

function recordPick(payload: ActionPayload, before: State, next: State) {
  let pick: PickResult | null = null;
  if (payload.type === 'vote') {
    const from = visibleQueue(before).findIndex(b => b.id === payload.winner) + 1;
    const to = visibleQueue(next).findIndex(b => b.id === payload.winner) + 1;
    const book = visibleQueue(next)[to - 1];
    pick = { book, from, to };
    const badge = to === from ? `Held #${to}` : to === 1 ? 'New #1' :
      from > 3 && to <= 3 ? 'New top 3' : from > 10 && to <= 10 ? 'New top 10' : `Now #${to}`;
    hint.hidden = false;
    hint.classList.add('selected');
    hint.replaceChildren(make('span', '', book.title), make('strong', '', badge + (from > to ? ` · ↑ ${from - to}` : '')));
  }
  if (!round) return;
  if (payload.type === 'undo') round.pop();
  else round.push(pick);
  const picks = round.filter((p): p is PickResult => !!p);
  if (picks.length === 5 || (!next.matchup && picks.length)) summary(picks);
  progressDisplay();
}

function podium(queue: QueueBook[]) {
  const leaders = element('leaders');
  element('podium').hidden = queue.length < 3;
  const old = new Map(Array.from(leaders.children, el => [el.id, el.getBoundingClientRect().left]));
  const cards = queue.slice(0, 3).map((book, index) => {
    const card = make('span', 'leader');
    card.id = 'leader-' + book.id;
    card.title = `#${index + 1} · ${book.title}`;
    card.setAttribute('aria-label', card.title);
    card.append(cover(book, false), make('b', '', String(index + 1)));
    return card;
  });
  leaders.replaceChildren(...cards);
  if (!old.size || reducedMotion.matches) return;
  for (const card of cards) {
    const x = old.get(card.id);
    const dx = x === undefined ? 0 : x - card.getBoundingClientRect().left;
    if (dx || x === undefined) card.animate([
      dx ? { transform: `translateX(${dx}px)` } : { opacity: 0, transform: 'translateY(12px)' },
      { transform: 'none', opacity: 1 }
    ], { duration: 460, easing: 'ease-out' });
  }
}

function controls() {
  quick.disabled = busy || refreshing || (!round && !state?.matchup);
  refreshButton.disabled = busy || refreshing;
  refreshButton.textContent = '↻';
  refreshButton.setAttribute('aria-label', refreshing ? 'Refreshing library' : 'Refresh library');
  undoButton.disabled = busy || refreshing || !state?.canUndo;
  skipButton.disabled = busy || refreshing || !state?.matchup;
  document.querySelectorAll<HTMLButtonElement>('.book-choice, .queue-controls button, .empty button, .book-options, #pause').forEach(button => {
    button.disabled = busy || refreshing;
  });
  renderStatus();
}

function openMove(book: QueueBook, rank: number) {
  movedId = book.id;
  element('move-title').textContent = book.title;
  moveRank.value = String(rank);
  moveRank.max = String(state ? visibleQueue(state).length : 1);
  dialog.showModal();
  moveRank.focus();
}

const options = element<HTMLDialogElement>('book-options');
element('cancel-options').onclick = () => options.close();
function optionsButton(book: QueueBook) {
  const button = make('button', 'book-options', '•••');
  button.setAttribute('aria-label', 'Options for ' + book.title);
  button.setAttribute('aria-haspopup', 'dialog');
  button.onclick = () => {
    element('options-title').textContent = book.title;
    element('skip-one').hidden = book.skipped;
    element('hold-warning').hidden = !book.pinned;
    element('skip-one').onclick = () => { options.close(); void action({ type: 'skip_one', id: book.id }); };
    element('remove-one').onclick = () => { options.close(); void action({ type: 'remove', id: book.id }); };
    options.showModal();
  };
  return button;
}

function queueRow(book: QueueBook, index: number) {
  const row = make('li', 'queue-row');
  row.dataset.bookId = String(book.id);
  const meta = make('div', 'queue-meta');
  meta.append(make('span', 'queue-title', book.title), make('span', 'queue-author', book.author));
  const controls = make('div', 'queue-controls');
  if (book.skipped || book.removed) {
    const restore = make('button', '', 'Restore');
    restore.setAttribute('aria-label', 'Restore ' + book.title);
    restore.onclick = () => void action({ type: 'restore', id: book.id });
    controls.append(restore);
    if (book.skipped) controls.append(optionsButton(book));
    row.append(make('span'), cover(book, false), meta, controls);
    return row;
  }
  if (book.pinned) meta.append(make('span', 'book-status manual', 'Held in place'));
  const move = make('button', '', 'Move');
  move.type = 'button';
  move.setAttribute('aria-label', `Move ${book.title}`);
  move.addEventListener('click', () => openMove(book, index + 1));
  controls.append(move);
  if (book.pinned) {
    const release = make('button', '', 'Release');
    release.type = 'button';
    release.setAttribute('aria-label', `Release ${book.title}`);
    release.addEventListener('click', () => void action({ type: 'release', id: book.id }));
    controls.append(release);
  }
  controls.append(optionsButton(book));
  row.append(make('span', 'rank', String(index + 1)), cover(book, false), meta, controls);
  return row;
}

function pairContent(current: State | null) {
  if (!current?.matchup) return null;
  return JSON.stringify(current.matchup.map(id => {
    const book = current.queue.find(b => b.id === id);
    return book && [book.id, book.title, book.author, book.cover];
  }));
}

function resetTransition() {
  matchup.classList.remove('voting');
  matchup.querySelectorAll('.chosen').forEach(book => book.classList.remove('chosen'));
  hint.classList.remove('selected');
  hint.textContent = state?.matchup ? 'Tap either cover to choose.' : '';
  hint.hidden = !state?.matchup;
}

function queuePositions(): Map<string, number> {
  const positions = new Map<string, number>();
  if (reducedMotion.matches) return positions;
  const top = queueList.getBoundingClientRect().top;
  for (const row of queueList.children) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom >= -150 && rect.top <= window.innerHeight + 150) {
      positions.set((row as HTMLElement).dataset.bookId!, rect.top - top);
    }
  }
  return positions;
}

function animateQueue(positions: Map<string, number>) {
  if (reducedMotion.matches || !positions.size) return;
  const top = queueList.getBoundingClientRect().top;
  for (const row of queueList.children) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom < -150 || rect.top > window.innerHeight + 150) continue;
    const previous = positions.get((row as HTMLElement).dataset.bookId!);
    if (previous === undefined) continue;
    const difference = previous - (rect.top - top);
    if (Math.abs(difference) > 1) row.animate(
      [{ transform: `translateY(${difference}px)` }, { transform: 'translateY(0)' }],
      { duration: 420, easing: 'cubic-bezier(.16,.85,.3,1)' },
    );
  }
}

function buildChoices(current: State): HTMLButtonElement[] {
  return (current.matchup ?? []).map(id => current.queue.find(book => book.id === id))
    .filter((book): book is QueueBook => !!book).map(choice);
}

async function prepareChoices(next: State): Promise<HTMLButtonElement[] | undefined> {
  if (!next.matchup || pairContent(state) === pairContent(next)) return;
  const cards = buildChoices(next);
  const loads = cards.flatMap(card => Array.from(card.querySelectorAll('img'), img => coverLoads.get(img)));
  // Keep the outgoing pair on screen until the incoming cover images are decoded.
  // A slow/unavailable cover must still allow the saved choice to advance.
  await Promise.race([Promise.all(loads), wait(900)]);
  return cards;
}

function retainOutgoing(): HTMLElement {
  // Reparent the already decoded covers into a temporary visual-only layer.
  // Their final selection pose stays visible while the next pair enters beneath.
  const outgoing = make('div', 'matchup outgoing-deck');
  if (matchup.classList.contains('voting')) outgoing.classList.add('voting');
  outgoing.setAttribute('aria-hidden', 'true');
  outgoing.inert = true;
  outgoing.append(...Array.from(matchup.children));
  element('matchup-stage').append(outgoing);
  return outgoing;
}

async function finishEntrance(outgoing?: HTMLElement) {
  try {
    if (!matchup.classList.contains('dealing') && !outgoing) return;
    if (!reducedMotion.matches) {
      const animations = [...matchup.getAnimations({ subtree: true }), ...(outgoing?.getAnimations({ subtree: true }) ?? [])];
      await Promise.race([Promise.allSettled(animations.map(animation => animation.finished)), wait(700)]);
    }
  } finally {
    outgoing?.remove();
    matchup.classList.remove('dealing');
  }
}

function render(next: State, prepared?: HTMLButtonElement[], positions = queuePositions()) {
  if (state && next.revision < state.revision) return;
  const previousPair = pairContent(state);
  state = next;
  const pairChanged = previousPair !== pairContent(state);
  resetTransition();
  const queue = visibleQueue(state);
  const lists = { ranked: queue, skipped: state.queue.filter(b => b.skipped), removed: state.queue.filter(b => b.removed) };
  if (!lists[shelf].length) shelf = 'ranked';
  element('shelves').hidden = !lists.skipped.length && !lists.removed.length;
  for (const key of shelves) {
    const tab = element(key);
    tab.hidden = key !== 'ranked' && !lists[key].length;
    tab.textContent = key[0].toUpperCase() + key.slice(1) + ' (' + lists[key].length + ')';
    tab.setAttribute('aria-pressed', String(shelf === key));
  }
  queueList.setAttribute('aria-label', shelf + ' books');
  element('pause').hidden = !state.refining;
  element('cover-options').replaceChildren(...(state.matchup ?? []).map(id => optionsButton(next.queue.find(b => b.id === id)!)));
  const summary = element('round-summary');
  const showSummary = state.comparisons > 0 && queue.length > 0 && (state.comparisons % 6 === 0 || !state.matchup);
  summary.hidden = !showSummary;
  if (showSummary) {
    element('round-progress').textContent = `${state.comparisons} ${state.comparisons === 1 ? 'choice' : 'choices'} made`;
    element('round-leaders').replaceChildren(...queue.slice(0, 3).map(book => make('li', '', book.title)));
  }
  element('nav-count').textContent = String(queue.length);
  element('queue-count').textContent = `${queue.length} ${queue.length === 1 ? 'book' : 'books'}`;
  progressDisplay();
  podium(queue);
  if (showSummary) element('podium').hidden = true;
  const held = queue.filter(book => book.pinned).length;
  const provisional = queue.filter(book => !book.pinned && !book.comparisons).length;
  element('queue-description').textContent = `${state.compared} compared · ${provisional} provisional${held ? ` · ${held} held` : ''}`;
  if (state.matchup && (pairChanged || !matchup.querySelector('.book-choice'))) {
    matchup.classList.remove('dealing');
    matchup.replaceChildren(...(prepared ?? buildChoices(state)));
    matchup.classList.add('dealing');
  } else if (!state.matchup) {
    matchup.classList.remove('dealing');
    const empty = make('div', 'empty');
    const heading = !queue.length ? 'Your queue is empty' : queue.length === 1 ? 'One book is ready' : state.canRefine ? 'Your queue is ranked' : 'No available pairs';
    empty.append(make('strong', '', heading));
    let message = 'Refresh to discover more unstarted books.';
    if (state.canRefine) message = queue.length > 20
      ? 'Keep comparing with a focus on your top 20. You can pause at any time.'
      : 'Keep comparing your books, including rematches. You can pause at any time.';
    else if (state.canRetry) message = 'You can return skipped books to comparisons whenever you’re ready.';
    else if (queue.length > 1) message = 'Your queue is ready to read. You can still move books or release held positions.';
    empty.append(document.createTextNode(message));
    if (state.canRefine) {
      const refine = make('button', '', 'Keep refining');
      refine.id = 'refine';
      refine.onclick = () => void action({ type: 'refine' });
      empty.append(refine);
    }
    if (state.canRetry) {
      empty.append(document.createElement('br'));
      const retry = make('button', '', 'Restore all skipped books');
      retry.addEventListener('click', () => void action({ type: 'retry' }));
      empty.append(retry);
    }
    matchup.replaceChildren(empty);
  }
  const rows = document.createDocumentFragment();
  lists[shelf].forEach((book, index) => rows.append(queueRow(book, index)));
  queueList.replaceChildren(rows);
  animateQueue(positions);
  element('queue-empty').hidden = lists[shelf].length > 0;
  element('queue-empty').textContent = state.queue.length ? 'Your ranked queue is empty. Restore books from the lists above.' : state.lastSuccess ? 'No eligible books in the selected libraries.' : 'Your library will appear here after refresh.';
  const archive = element('archive-count');
  archive.hidden = !state.archived;
  archive.textContent = `${state.archived} ${state.archived === 1 ? 'book' : 'books'} archived · ranking history saved`;
  controls();
}

async function json<T = State>(path: string, payload?: object) {
  const response = await fetch(path, payload ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } : {});
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 401) location.assign('/account');
    if (response.status === 409 && result.state) { round = null; render(result.state); }
    throw new Error(result.error ?? 'Something went wrong.');
  }
  return result as T;
}

function showActionFeedback(payload: ActionPayload): Promise<void> {
  let duration = 0;
  matchup.classList.remove('dealing');
  if (payload.type === 'vote') {
    hint.classList.add('selected');
    hint.textContent = 'Saving…';
    matchup.classList.add('voting');
    matchup.querySelector<HTMLElement>(`.book-choice[data-book-id="${payload.winner}"]`)?.classList.add('chosen');
    duration = 200;
  } else if (payload.type === 'skip') {
    hint.textContent = 'Skipping matchup…';
    duration = 0;
  }
  return wait(reducedMotion.matches ? 0 : duration);
}

async function action(payload: ActionPayload) {
  if (!state || busy || refreshing) return;
  busy = true;
  controls();
  reportError();
  const feedback = showActionFeedback(payload);
  let outgoing: HTMLElement | undefined;
  try {
    const saved = json('/api/action', { ...payload, revision: state.revision, scope: state.scope }).then(async next => ({ next, prepared: await prepareChoices(next) }));
    const [{ next, prepared }] = await Promise.all([saved, feedback]);
    const changed = pairContent(state) !== pairContent(next);
    const positions = queuePositions();
    outgoing = changed && state.matchup && !reducedMotion.matches ? retainOutgoing() : undefined;
    const before = state;
    render(next, prepared, positions);
    recordPick(payload, before, next);
    if (!next.matchup && round) { round = null; progressDisplay(); }
    await finishEntrance(outgoing);
  } catch (error) {
    resetTransition();
    reportError(error instanceof Error ? error.message : 'Could not save your choice.');
  } finally { outgoing?.remove(); busy = false; controls(); }
}

async function refresh() {
  if (busy || refreshing) return;
  refreshing = true;
  controls();
  reportError();
  try {
    const next = await json('/api/refresh', { scope: sessionScope });
    render(next, await prepareChoices(next));
    await finishEntrance();
  }
  catch { reportError('Could not contact Cover Call. Try refreshing again.'); }
  finally { refreshing = false; controls(); }
}

refreshButton.addEventListener('click', () => void refresh());
undoButton.addEventListener('click', () => void action({ type: 'undo' }));
element('pause').onclick = () => void action({ type: 'pause' });
for (const key of shelves) element(key).onclick = () => {
  if (!state) return;
  shelf = key;
  queueList.scrollTop = 0;
  render(state, undefined, new Map());
};
skipButton.addEventListener('click', () => void action({ type: 'skip' }));
element('cancel-move').addEventListener('click', () => dialog.close());
element<HTMLFormElement>('move-form').addEventListener('submit', event => {
  event.preventDefault();
  if (movedId !== null && moveRank.reportValidity()) {
    dialog.close();
    if (!state) return;
    void action({ type: 'move', id: movedId, rank: Number(moveRank.value) });
  }
});

const setupView = element('setup');
const connectForm = element<HTMLFormElement>('setup-connect');
const librariesForm = element<HTMLFormElement>('setup-libraries');
const setupCode = element<HTMLInputElement>('setup-code');
const setupURL = element<HTMLInputElement>('setup-url');
const setupKey = element<HTMLInputElement>('setup-key');
const discoverButton = element<HTMLButtonElement>('setup-discover');
const finishButton = element<HTMLButtonElement>('setup-finish');
const backButton = element<HTMLButtonElement>('setup-back');
const libraryList = element('setup-list');
let setupTicket: string | null = null;
let editingSettings = false;
let currentSettings: { url: string; libraryIds: number[] } | null = null;
const settingsCancel = element<HTMLButtonElement>('settings-cancel');
const sameAccount = element<HTMLInputElement>('setup-same-account');

function resetConnectionForm() {
  connectForm.reset();
  setupKey.required = !editingSettings;
  setupURL.value = currentSettings?.url ?? '';
  element('setup-code-label').textContent = editingSettings ? 'Cover Call settings code' : 'Cover Call setup code';
  element('setup-code-help').textContent = editingSettings ? 'Find the settings code in the Cover Call container logs.' : 'Find the setup code in Cover Call startup logs.';
  element('setup-key-help').textContent = editingSettings ? 'Leave blank to keep your key when the URL stays the same. Enter a read-only key for a new URL or to rotate credentials.' : 'In BookOrbit, open Settings → You → API keys. Create a dedicated read-only key with access to your chosen libraries.';
  settingsCancel.hidden = !editingSettings;
  element('ranking-settings').hidden = !editingSettings;
  finishButton.textContent = editingSettings ? 'Save settings' : 'Save and import books';
  setupStep(false);
}

function showSetup(show: boolean) {
  setupView.hidden = !show;
  document.querySelector<HTMLElement>('.workspace')!.hidden = show;
  document.querySelector<HTMLElement>('.main-nav')!.hidden = show;
  document.querySelector<HTMLElement>('.sync-row')!.hidden = show;
}

function setupMessage(error = '', status = '') {
  element('setup-error').textContent = error;
  element('setup-error').hidden = !error;
  element('setup-status').textContent = status;
}

function setupStep(libraries: boolean) {
  connectForm.hidden = libraries;
  librariesForm.hidden = !libraries;
  element('ranking-settings').hidden = !editingSettings || libraries;
  element('setup-step').textContent = libraries ? 'Step 2 of 2' : 'Step 1 of 2';
  const heading = element('setup-heading');
  heading.textContent = libraries ? 'Choose your ' : editingSettings ? 'Connection ' : 'Connect to ';
  heading.append(make('span', '', libraries ? 'libraries' : editingSettings ? 'settings' : 'BookOrbit'));
  element('setup-intro').textContent = libraries ? 'Select the libraries you want in your reading queue.' : editingSettings ? 'Test your BookOrbit connection before saving changes.' : 'Connect Cover Call to your library to start ranking your unstarted books.';
  if (!libraries) {
    setupTicket = null;
    libraryList.replaceChildren();
  }
  setupMessage();
}

connectForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (discoverButton.disabled) return;
  discoverButton.disabled = true;
  setupMessage('', 'Connecting to BookOrbit…');
  const payload = { code: setupCode.value.trim(), url: setupURL.value.trim(), key: setupKey.value, sameAccount: sameAccount.checked };
  setupKey.value = '';
  try {
    const result = await json<{ ticket: string; libraries: { id: number; name: string }[] }>(editingSettings ? '/api/settings/discover' : '/api/setup/discover', payload);
    setupTicket = result.ticket;
    for (const library of result.libraries) {
      const label = make('label', 'setup-option');
      const checkbox = make('input');
      checkbox.type = 'checkbox';
      checkbox.value = String(library.id);
      checkbox.checked = !editingSettings || !!currentSettings?.libraryIds.includes(library.id);
      label.append(checkbox, make('span', '', library.name));
      libraryList.append(label);
    }
    finishButton.disabled = !libraryList.querySelector('input:checked');
    setupStep(true);
    setupMessage('', `Connection successful. Found ${result.libraries.length} ${result.libraries.length === 1 ? 'library' : 'libraries'}.`);
    libraryList.querySelector('input')?.focus();
  } catch (error) {
    setupMessage(error instanceof Error ? error.message : 'Could not connect. Try again.');
  } finally { discoverButton.disabled = false; }
});

libraryList.addEventListener('change', () => {
  finishButton.disabled = !libraryList.querySelector('input:checked');
});
backButton.addEventListener('click', () => {
  setupStep(false);
  setupKey.focus();
});
librariesForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (!setupTicket || finishButton.disabled) return;
  const libraryIds = [...libraryList.querySelectorAll<HTMLInputElement>('input:checked')].map(input => Number(input.value));
  finishButton.disabled = backButton.disabled = true;
  const checkboxes = libraryList.querySelectorAll<HTMLInputElement>('input');
  checkboxes.forEach(input => { input.disabled = true; });
  setupMessage('', 'Validating library access and importing your books…');
  try {
    const next = await json(editingSettings ? '/api/settings/finish' : '/api/setup/finish', { ticket: setupTicket, libraryIds });
    setupTicket = null;
    editingSettings = false;
    currentSettings = null;
    resetConnectionForm();
    libraryList.replaceChildren();
    round = null;
    showSetup(false);
    render(next, await prepareChoices(next));
    await finishEntrance();
  } catch (error) {
    setupMessage(error instanceof Error ? error.message : 'Could not finish setup. Try again.');
  } finally {
    finishButton.disabled = backButton.disabled = false;
    checkboxes.forEach(input => { input.disabled = false; });
  }
});

element('settings-tab').addEventListener('click', async () => {
  if (sessionScope) { location.assign('/account'); return; }
  if (!state || busy || refreshing) return;
  try {
    currentSettings = await json('/api/settings/current');
    editingSettings = true;
    element('setup-confirm').hidden = false;
    element('setup-migration').hidden = true;
    resetConnectionForm();
    showSetup(true);
    setupCode.focus();
  } catch (error) { reportError(error instanceof Error ? error.message : 'Could not open settings.'); }
});
settingsCancel.addEventListener('click', () => {
  if (discoverButton.disabled || backButton.disabled) return;
  editingSettings = false;
  currentSettings = null;
  resetConnectionForm();
  showSetup(false);
});

const resetDialog = element<HTMLDialogElement>('reset-dialog');
const resetForm = element<HTMLFormElement>('reset-form');
const resetCode = element<HTMLInputElement>('reset-code');
const resetConfirmation = element<HTMLInputElement>('reset-confirmation');
const resetConfirm = element<HTMLButtonElement>('confirm-reset');
const resetCancel = element<HTMLButtonElement>('cancel-reset');
const resetError = element('reset-error');
let resetBusy = false;

function resetControls() {
  resetConfirm.disabled = resetBusy || !resetCode.value.trim() || resetConfirmation.value !== 'RESET';
  resetCode.disabled = resetConfirmation.disabled = resetCancel.disabled = resetBusy;
}

element('reset-ranking').addEventListener('click', () => {
  if (!editingSettings || !state || discoverButton.disabled || backButton.disabled) return;
  resetForm.reset();
  resetCode.value = setupCode.value;
  resetError.hidden = true;
  resetControls();
  resetDialog.showModal();
});
resetCode.addEventListener('input', resetControls);
resetConfirmation.addEventListener('input', resetControls);
resetCancel.addEventListener('click', () => resetDialog.close());
resetDialog.addEventListener('cancel', event => { if (resetBusy) event.preventDefault(); });
resetDialog.addEventListener('close', () => resetForm.reset());
resetForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (!state || resetConfirm.disabled) return;
  resetBusy = true;
  resetControls();
  resetError.hidden = true;
  try {
    const next = await json('/api/settings/reset-ranking', { code: resetCode.value.trim(), confirmation: resetConfirmation.value, revision: state.revision });
    resetDialog.close();
    editingSettings = false;
    currentSettings = null;
    resetConnectionForm();
    round = null;
    showSetup(false);
    render(next, await prepareChoices(next));
    await finishEntrance();
    window.scrollTo({ top: 0, behavior: 'instant' });
  } catch (error) {
    resetError.textContent = error instanceof Error ? error.message : 'Could not reset rankings.';
    resetError.hidden = false;
  } finally {
    resetBusy = false;
    resetControls();
  }
});

async function open() {
  try {
    const response = await fetch('/api/session');
    if (!response.ok) throw new Error('Could not check your session.');
    const session = await response.json();
    if (session.enabled) {
      if (!session.account || !session.connected) { location.replace('/account'); return; }
      sessionScope = session.scope;
      element('account-link').hidden = false;
    } else {
      const status = await json<{ configured: boolean; existingQueue: boolean }>('/api/setup/status');
      if (!status.configured) {
        element('setup-migration').hidden = !status.existingQueue;
        element('setup-confirm').hidden = !status.existingQueue;
        showSetup(true);
        return;
      }
    }
    const next = await json('/api/state');
    render(next, await prepareChoices(next));
  }
  catch { reportError('Could not open the saved queue. Try refreshing.'); }
  await refresh();
}
const compareTab = element('compare-tab');
const queueTab = element('queue-tab');
function setActiveTab(queue: boolean) {
  compareTab.classList.toggle('active', !queue);
  queueTab.classList.toggle('active', queue);
  compareTab.toggleAttribute('aria-current', !queue);
  queueTab.toggleAttribute('aria-current', queue);
  if (queue) queueTab.setAttribute('aria-current', 'location');
  else compareTab.setAttribute('aria-current', 'location');
}
compareTab.addEventListener('click', () => setActiveTab(false));
queueTab.addEventListener('click', () => setActiveTab(true));
window.addEventListener('scroll', () => {
  if (window.innerWidth < 760) setActiveTab(element('queue').getBoundingClientRect().top < 120);
}, { passive: true });
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
void open();
