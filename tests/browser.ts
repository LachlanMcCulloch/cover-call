/** Real Chromium UI test using the DevTools protocol, without npm browser dependencies. */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createMock, MOCK_KEY, MOCK_READER_KEY } from '../fixtures/server.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const expectedVersion = 'v' + JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const chromePath = process.env.CHROME_PATH ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/chromium');
const tmp = mkdtempSync(join(tmpdir(), 'cover-call-ui-'));
const profile = join(tmp, 'chrome');
mkdirSync(profile);

async function until<T>(fn: () => T | Promise<T>, label: string, timeout = 15000): Promise<NonNullable<T>> {
  const end = Date.now() + timeout;
  let last: unknown;
  while (Date.now() < end) {
    try { const value = await fn(); if (value) return value as NonNullable<T>; }
    catch (error) { last = error; }
    await delay(100);
  }
  throw new Error(`Timed out: ${label}${last instanceof Error ? ` (${last.message})` : ''}`);
}
async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const address = server.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>(resolve => server.close(() => resolve()));
  return address.port;
}
async function stop(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  child.kill('SIGTERM');
  try { await until(() => child.exitCode !== null || child.signalCode !== null, 'child exit', 5000); }
  catch { child.kill('SIGKILL'); }
  await closed;
}

class Browser {
  private socket: WebSocket;
  private sequence = 0;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  events: { method: string; params: any }[] = [];
  constructor(url: string) {
    this.socket = new WebSocket(url);
    this.socket.addEventListener('message', event => {
      const data = JSON.parse(String(event.data));
      if (data.id) {
        const pending = this.pending.get(data.id);
        this.pending.delete(data.id);
        if (data.error) pending?.reject(new Error(data.error.message));
        else pending?.resolve(data.result);
      } else if (data.method) this.events.push(data);
    });
  }
  async ready() { await until(() => this.socket.readyState === WebSocket.OPEN, 'DevTools connection'); }
  close() { this.socket.close(); }
  send(method: string, params: object = {}): Promise<any> {
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate<T>(expression: string): Promise<T> {
    const result = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(`Browser evaluation failed: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
    return result.result.value as T;
  }
  async click(selector: string, verifyStablePress = false) {
    const position = await this.evaluate<{ x: number; y: number } | null>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el || el.disabled) return null;
      el.scrollIntoView({block:'center', inline:'center', behavior:'instant'});
      const rect=el.getBoundingClientRect();
      return { x: rect.x+rect.width/2, y: rect.y+rect.height/2 };
    })()`);
    assert(position, `Clickable element ${selector}`);
    await this.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [position] });
    if (verifyStablePress) {
      await delay(120);
      assert(await this.evaluate<boolean>(`[...document.querySelectorAll('#matchup .book-choice')].every(card => getComputedStyle(card).transform === 'none' && getComputedStyle(card.querySelector('.cover')).transform === 'none' && getComputedStyle(card).appearance === 'none') && !document.querySelector('#matchup').classList.contains('voting')`), 'Pressed cover stays still until the click commits');
    }
    await this.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
  async queue() { return this.evaluate<number[]>('[...document.querySelectorAll("#queue-list .queue-row")].map(el=>Number(el.dataset.bookId))'); }
  async pair() { return this.evaluate<number[]>('[...document.querySelectorAll("#matchup .book-choice")].map(el=>Number(el.dataset.bookId))'); }
  async idle() {
    await until(() => this.evaluate<boolean>('!!document.querySelector("#refresh") && !document.querySelector("#refresh").disabled && document.querySelector("#sync-status").innerText !== "Connecting to your library…"'), 'UI request finished');
  }
  async waitQueue(expected: number[]) {
    await until(async () => JSON.stringify(await this.queue()) === JSON.stringify(expected), 'queue order');
    await this.idle();
    assert.deepEqual(await this.queue(), expected);
  }
  async reload() {
    const timeOrigin = await this.evaluate<number>('performance.timeOrigin');
    await this.send('Page.reload', { ignoreCache: true });
    await until(async () => (await this.evaluate<number>('performance.timeOrigin')) !== timeOrigin, 'page reloaded');
  }
  async screenshot(path: string) {
    const result = await this.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(path, Buffer.from(result.data, 'base64'));
  }
  async watchMatchup() {
    // Record each phase in the browser itself so short transitions cannot be missed by polling.
    await this.evaluate(`(() => {
      window.coverTransitions = [];
      const matchup = document.querySelector('#matchup');
      const cards = () => [...matchup.querySelectorAll('.book-choice')];
      const record = () => {
        const phase = ['voting', 'dealing'].find(name => matchup.classList.contains(name));
        const books = cards().map(card => {
          const style = getComputedStyle(card);
          const deckStyle = getComputedStyle(matchup);
          return {
            id: Number(card.dataset.bookId),
            chosen: card.classList.contains('chosen'),
            stationary: style.transform === 'none' && getComputedStyle(card.querySelector('.cover')).transform === 'none',
            ready: [...card.querySelectorAll('img')].every(img => img.complete && img.naturalWidth > 0 && !img.classList.contains('cover-loading')),
            animated: [style, deckStyle].some(s => s.animationName !== 'none' && s.animationDuration.split(',').some(duration => parseFloat(duration) > 0))
          };
        });
        const outgoing = [...document.querySelectorAll('.outgoing-deck .book-choice')].map(card => Number(card.dataset.bookId));
        window.coverTransitions.push({ phase, books, outgoing });
      };
      new MutationObserver(record).observe(document.querySelector('#matchup-stage'), { attributes: true, childList: true, subtree: true });
    })()`);
  }
  async transitions() {
    return this.evaluate<Array<{ phase?: string; outgoing: number[]; books: Array<{ id: number; chosen: boolean; stationary: boolean; animated: boolean; ready: boolean }> }>>('window.coverTransitions');
  }
}

const appPort = await freePort();
const appURL = `http://127.0.0.1:${appPort}`;
const mock = createMock();
await new Promise<void>((resolve, reject) => mock.listen(0, '127.0.0.1', resolve).once('error', reject));
const mockAddress = mock.address();
assert(mockAddress && typeof mockAddress !== 'string');
const mockURL = `http://127.0.0.1:${mockAddress.port}`;
const logs: string[] = [];
let app: ChildProcess | undefined;
let chrome: ChildProcess | undefined;
let browser: Browser | undefined;
async function launchApp(overrides: NodeJS.ProcessEnv = {}) {
  app = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.ts'], {
    cwd: root, env: { ...process.env, BOOKORBIT_URL: '', BOOKORBIT_API_KEY: '',
      BOOKORBIT_LIBRARY_IDS: '', BOOKORBIT_PAGE_SIZE: '3', DATA_DIR: join(tmp, 'data'),
      PORT: String(appPort), LISTEN_HOST: '127.0.0.1', APP_ALLOWED_HOSTS: '127.0.0.1', COVER_CALL_ADMIN_USERNAME: 'admin', COVER_CALL_ADMIN_PASSWORD: '', COVER_CALL_SECRET: '', COVER_CALL_SECURE_COOKIE: 'false', ...overrides },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  app.stdout?.on('data', chunk => logs.push(String(chunk)));
  app.stderr?.on('data', chunk => logs.push(String(chunk)));
  await until(async () => (await fetch(`${appURL}/health`)).ok, 'app health');
}
async function change(change: object) {
  const response = await fetch(`${mockURL}/fixture`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change) });
  assert(response.ok);
}
async function state() { return (await (await fetch(`${appURL}/api/state`)).json()) as any; }

try {
  await launchApp();
  assert(existsSync(chromePath), 'Set CHROME_PATH to an installed Chromium browser');
  chrome = spawn(chromePath, ['--headless=new', '--disable-gpu', '--disable-background-networking', '--no-first-run', '--disable-default-apps', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  chrome.stderr?.on('data', () => {});
  const active = await until(() => {
    const file = join(profile, 'DevToolsActivePort');
    return existsSync(file) ? readFileSync(file, 'utf8').split('\n')[0] : null;
  }, 'Chromium DevTools');
  const pages = await (await fetch(`http://127.0.0.1:${active}/json/list`)).json() as { type: string; webSocketDebuggerUrl: string }[];
  browser = new Browser(pages.find(p => p.type === 'page')!.webSocketDebuggerUrl);
  await browser.ready();
  await browser.send('Page.enable');
  await browser.send('Network.enable');
  await browser.send('Runtime.enable');
  await browser.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true, screenWidth: 390, screenHeight: 844 });
  await browser.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await browser.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await browser.send('Page.navigate', { url: appURL });
  await until(() => browser!.evaluate<boolean>('!document.querySelector("#setup").hidden'), 'first-launch setup');
  assert(await browser.evaluate<boolean>('document.documentElement.scrollWidth === 390 && innerWidth === 390 && document.querySelector(".workspace").hidden && document.querySelector("#setup-key").type === "password"'));
  const code = await until(() => logs.join('').match(/Cover Call setup code: ([a-f0-9]{32})/)?.[1], 'setup code');
  async function fill(selector: string, value: string) {
    await browser!.click(selector);
    await browser!.send('Runtime.evaluate', { expression: `document.querySelector(${JSON.stringify(selector)}).select()` });
    await browser!.send('Input.insertText', { text: value });
  }
  await fill('#setup-code', code);
  await fill('#setup-url', mockURL);
  await fill('#setup-key', 'invalid-fixture-key');
  await browser.click('#setup-discover');
  await until(() => browser!.evaluate<boolean>('document.querySelector("#setup-error").textContent.includes("401")'), 'invalid key error');
  assert(await browser.evaluate<boolean>('document.querySelector("#setup-key").value === ""'));
  await fill('#setup-key', MOCK_KEY);
  await browser.click('#setup-discover');
  await until(() => browser!.evaluate<boolean>('!document.querySelector("#setup-libraries").hidden'), 'library selection');
  assert.deepEqual(await browser.evaluate<string[]>('[...document.querySelectorAll("#setup-list .setup-option span")].map(node=>node.textContent)'), ['Fiction', 'Non-fiction']);
  assert(await browser.evaluate<boolean>('document.querySelector("#setup-key").value === "" && localStorage.length === 0 && sessionStorage.length === 0 && document.cookie === ""'));
  await browser.click('#setup-list .setup-option:nth-child(1)');
  await browser.click('#setup-list .setup-option:nth-child(2)');
  assert(await browser.evaluate<boolean>('document.querySelector("#setup-finish").disabled'));
  await browser.click('#setup-list .setup-option:nth-child(1)');
  await browser.click('#setup-list .setup-option:nth-child(2)');
  await browser.click('#setup-finish');
  const initial = [101, 102, 103, 104, 105, 106, 201, 202, 203, 204];
  await browser.waitQueue(initial);
  assert(await browser.evaluate<boolean>('document.querySelector("#setup").hidden && document.querySelector("#setup-key").value === "" && localStorage.length === 0 && sessionStorage.length === 0'));
  console.log('PASS phone setup wizard, invalid key, library selection and successful first import');
  assert.equal(await browser.evaluate('document.querySelector(".app-version").innerText'), expectedVersion);
  assert.deepEqual(await browser.pair(), [101, 102]);
  assert(await browser.evaluate<boolean>('document.documentElement.scrollWidth === 390 && innerWidth === 390'));
  assert(await until(() => browser!.evaluate<boolean>('[...document.querySelectorAll(".book-choice img")].length === 2 && [...document.querySelectorAll(".book-choice img")].every(img => img.complete && img.naturalWidth > 0)'), 'both covers loaded'));
  assert(await browser.evaluate<boolean>(`(() => {
    const choices = [...document.querySelectorAll('#matchup button')];
    return choices.length === 2 && choices.every(button => button.matches('.book-choice') && button.querySelector('.cover').closest('button') === button && button.getAttribute('aria-label')) && !document.querySelector('#matchup .choose-label');
  })()`), 'Each cover is the accessible choice button, with no extra choice CTA');
  assert(await browser.evaluate<boolean>('!document.querySelector("#compare-progress") && !document.querySelector("#progress").textContent'));
  await until(() => browser!.evaluate<boolean>('document.querySelector("#matchup").getAnimations({subtree:true}).every(animation => animation.playState !== "running")'), 'initial cover entrance completes');
  const calls = (await (await fetch(`${mockURL}/fixture`)).json() as any).calls;
  assert.deepEqual(calls.filter((c: any) => c.path === '/api/v1/libraries/1/books').map((c: any) => c.page), [0, 1, 2]);
  assert.deepEqual(calls.filter((c: any) => c.path === '/api/v1/libraries/2/books').map((c: any) => c.page), [0, 1]);
  assert(!calls.some((c: any) => c.path.includes('/libraries/3/')));
  console.log('PASS phone viewport, authenticated covers, multi-page import, exclusions and one record per book');
  if (process.env.UI_SCREENSHOT) await browser.screenshot(process.env.UI_SCREENSHOT);

  await browser.click('#cover-options button');
  await browser.click('#skip-one');
  await browser.waitQueue(initial.slice(1));
  await browser.click('#skipped');
  assert.deepEqual(await browser.queue(), [101]);
  await browser.click('.queue-controls .book-options');
  await browser.click('#remove-one');
  await browser.idle();
  await browser.click('#removed');
  assert.deepEqual(await browser.queue(), [101]);
  await browser.click('.queue-controls button');
  await browser.waitQueue(initial);
  for (let i = 0; i < 3; i++) {
    await browser.click('#undo');
    await browser.idle();
  }
  await browser.waitQueue(initial);
  assert.deepEqual(await browser.pair(), [101, 102]);
  console.log('PASS individual skip, remove, restore and undo from cover and queue');

  await browser.click('#quick');
  for (const selector of ['#skip', '#undo', '.book-choice:last-child', '#undo']) {
    await browser.click(selector);
    await browser.idle();
  }
  assert(await browser.evaluate<boolean>('document.querySelector("#progress").innerText.includes("0/5")'));
  for (let i = 0; i < 5; i++) {
    await browser.click('#matchup .book-choice:last-child');
    await browser.idle();
    assert(await browser.evaluate<boolean>('!!document.querySelector("#matchup-hint strong")'));
    assert.equal(await browser.evaluate('document.querySelector("#leaders").firstChild.id'), 'leader-' + (await browser.queue())[0]);
  }
  assert(await browser.evaluate<boolean>('document.querySelector("#results").open && document.querySelector("#stats").innerText.includes("5 picks")'));
  await browser.click('#again');
  assert(await browser.evaluate<boolean>('document.querySelector("#progress").innerText.includes("0/5")'));
  await browser.click('#quick');
  for (let i = 0; i < 5; i++) {
    await browser.click('#undo');
    await browser.idle();
  }
  await browser.waitQueue(initial);
  console.log('PASS vote feedback, podium, Quick Five recap and replay');

  // Navigate within the phone layout using its actual navigation controls.
  await browser.click('#queue-tab');
  await until(() => browser!.evaluate<boolean>(`(() => {
    const heading = document.querySelector('#queue-heading').getBoundingClientRect();
    const tab = document.querySelector('#queue-tab');
    return location.hash === '#queue' && heading.top >= 0 && heading.bottom < innerHeight && (tab.classList.contains('active') || tab.hasAttribute('aria-current'));
  })()`), 'queue tab navigates to the visible queue');
  await browser.click('#compare-tab');
  await until(() => browser!.evaluate<boolean>(`(() => {
    const heading = document.querySelector('#question').getBoundingClientRect();
    const tab = document.querySelector('#compare-tab');
    return location.hash === '#compare' && heading.top >= 0 && heading.bottom < innerHeight && (tab.classList.contains('active') || tab.hasAttribute('aria-current'));
  })()`), 'compare tab returns to the matchup');

  // Mouse hover and button-down must also leave the actual cover in place.
  await browser.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await browser.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: false });
  const mousePoint = await browser.evaluate<{ x: number; y: number }>(`(() => { const cover = document.querySelector('.book-choice[data-book-id="102"] .cover'); cover.scrollIntoView({block:'center',behavior:'instant'}); const r=cover.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
  await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...mousePoint });
  await delay(220);
  assert(await browser.evaluate<boolean>(`getComputedStyle(document.querySelector('.book-choice[data-book-id="102"] .cover')).transform === 'none'`), 'Mouse hover does not move the cover');
  await browser.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...mousePoint, button: 'left', clickCount: 1 });
  await delay(120);
  assert(await browser.evaluate<boolean>(`getComputedStyle(document.querySelector('.book-choice[data-book-id="102"] .cover')).transform === 'none' && !document.querySelector('#matchup').classList.contains('voting')`), 'Mouse-down does not move the cover or start choice animation');
  await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2, buttons: 1 });
  await browser.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 2, y: 2, button: 'left', clickCount: 1 });
  await browser.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true, screenWidth: 390, screenHeight: 844 });
  await browser.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  assert.deepEqual(await browser.queue(), initial);
  console.log('PASS stationary mouse hover and press with no premature choice');

  await browser.watchMatchup();
  await browser.click('.book-choice[data-book-id="102"] .cover', true);
  // Optional visual trace of the first vote, including the overlap between pairs.
  const frameDir = process.env.UI_TRANSITION_DIR;
  const frames = frameDir ? (async () => {
    mkdirSync(frameDir, { recursive: true });
    for (let index = 0; index < 12; index++) {
      await browser!.screenshot(join(frameDir, `frame-${String(index).padStart(2, '0')}.png`));
      await delay(65);
    }
  })() : Promise.resolve();
  const voted = [102, 101, ...initial.slice(2)];
  await browser.waitQueue(voted);
  await frames;
  const voteTransitions = await browser.transitions();
  assert(voteTransitions.some(transition => transition.phase === 'voting' && transition.books.some(book => book.id === 102 && book.chosen && book.animated) && transition.books.some(book => book.id === 101 && book.stationary && !book.animated)), 'Only the selected book receives the choice animation after the click');
  const afterVote = await browser.pair();
  assert(afterVote.length === 2 && afterVote.every(id => initial.slice(2).includes(id)));
  assert(Math.abs(initial.indexOf(afterVote[0]) - initial.indexOf(afterVote[1])) >= 3, 'Discovery mixes separated queue positions');
  assert(voteTransitions.some(transition => transition.phase === 'dealing' && transition.outgoing.join(',') === initial.slice(0, 2).join(',') && transition.books.map(book => book.id).join(',') === afterVote.join(',')), 'Incoming pair overlaps the intact outgoing pair while transitioning');
  assert(await browser.evaluate<boolean>('!document.querySelector(".outgoing-deck")'), 'Outgoing layer is removed after animation');
  assert(voteTransitions.some(transition => transition.phase === 'dealing' && transition.books.map(book => book.id).join(',') === afterVote.join(',') && transition.books.every(book => book.ready)), 'Incoming cover images are decoded before entrance');
  assert(voteTransitions.some(transition => transition.phase === 'dealing' && transition.books.map(book => book.id).join(',') === afterVote.join(',') && transition.books.some(book => book.animated)), 'The next matchup animates into view');
  assert(await browser.evaluate<boolean>('!document.querySelector(".queue-row .book-status")'));
  console.log('PASS stable touch press, choice animation after release, and continuous matchup slide');
  await browser.evaluate('window.coverTransitions.length = 0');
  await browser.click('#skip');
  await until(async () => JSON.stringify(await browser!.pair()) !== JSON.stringify(afterVote), 'skip advances matchup');
  await browser.idle();
  assert((await browser.transitions()).some(transition => transition.phase === 'dealing' && transition.outgoing.length === 2 && transition.books.some(book => book.animated)), 'Skip advances with one continuous slide');
  assert.deepEqual(await browser.queue(), voted.filter(id => !afterVote.includes(id)));
  const nextPair = await browser.pair();
  await browser.click('#skipped');
  assert.deepEqual(await browser.queue(), voted.filter(id => afterVote.includes(id)));
  assert.deepEqual(await browser.pair(), nextPair);
  await browser.click('#ranked');
  assert.equal((await state()).comparisons, 1);
  await browser.click('#undo');
  await until(async () => JSON.stringify(await browser!.pair()) === JSON.stringify(afterVote), 'undo skip restores pair');
  await browser.idle();
  await browser.click('#undo');
  await browser.waitQueue(initial);
  assert.equal((await state()).comparisons, 0);
  await browser.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert(await browser.evaluate<boolean>('matchMedia("(prefers-reduced-motion: reduce)").matches'));
  await browser.evaluate('window.coverTransitions.length = 0');
  await browser.click('.book-choice[data-book-id="102"] .cover');
  await browser.waitQueue(voted);
  assert((await browser.transitions()).every(transition => transition.books.every(book => !book.animated)), 'Reduced motion disables cover transitions while preserving the vote');
  await browser.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  console.log('PASS reduced-motion preference keeps direct voting functional with animations suppressed');
  console.log('PASS touch vote, skip without vote, undo skip and vote');

  await browser.click('.queue-row[data-book-id="106"] .queue-controls button');
  await until(() => browser!.evaluate<boolean>('document.querySelector("#move-dialog").open'), 'move dialog');
  await browser.send('Runtime.evaluate', { expression: 'document.querySelector("#move-rank").select()' });
  await browser.send('Input.insertText', { text: '1' });
  await browser.click('#move-form button[type="submit"]');
  const manual = [106, 102, 101, 103, 104, 105, 201, 202, 203, 204];
  await browser.waitQueue(manual);
  assert(await browser.evaluate<boolean>(`document.querySelector('.queue-row[data-book-id="106"] .book-status').textContent.includes("Held in place")`));
  const beforeReload = await browser.pair();
  await browser.reload();
  await browser.waitQueue(manual);
  assert.deepEqual(await browser.pair(), beforeReload);
  console.log('PASS manual move, held position and browser reload resume');

  // Advance until the intentionally missing cover appears as a large readable card.
  for (let tries = 0; tries < 15 && !(await browser.pair()).includes(104); tries++) {
    const prior = await browser.pair();
    assert(prior.length === 2);
    await browser.click('.book-choice:first-child');
    await until(async () => JSON.stringify(await browser!.pair()) !== JSON.stringify(prior), 'advance to cover placeholder');
    await browser.idle();
  }
  assert((await browser.pair()).includes(104));
  assert(await browser.evaluate<boolean>(`document.querySelector('.book-choice[data-book-id="104"] .cover-placeholder').innerText.includes("Letters from the Moon")`));
  assert.equal((await browser.queue())[0], 106);
  console.log('PASS readable missing-cover card and manual anchor during votes');

  const order = await browser.queue();
  await change({ type: 'add' });
  await browser.click('#refresh');
  await browser.waitQueue([...order, 114]);
  const withNew = await browser.queue();
  const previousSync = (await state()).lastSuccess;
  await change({ type: 'finish', id: 102 });
  await change({ type: 'fail', page: 1 });
  await browser.click('#refresh');
  await until(() => browser!.evaluate<boolean>('document.querySelector("#sync-status").textContent.includes("stale") && !document.querySelector("#refresh").disabled'), 'stale status');
  assert.deepEqual(await browser.queue(), withNew);
  assert.equal((await state()).lastSuccess, previousSync);
  await change({ type: 'fail', page: null });
  await browser.click('#refresh');
  await browser.waitQueue(withNew.filter(id => id !== 102));
  assert.equal((await state()).archived, 1);
  assert.equal((await state()).stale, false);
  assert((await state()).comparisons > 0);
  console.log('PASS append new title, failed later-page refresh retains queue, complete refresh archives finished title');

  const persisted = await state();
  await stop(app);
  await launchApp();
  assert.deepEqual(await state(), persisted);
  await browser.reload();
  await browser.waitQueue(withNew.filter(id => id !== 102));
  assert.deepEqual(await browser.pair(), persisted.matchup ?? []);
  assert.equal((await state()).comparisons, persisted.comparisons);
  assert.equal((await state()).queue[0].pinned, true);
  console.log('PASS actual app process restart preserves queue, votes, manual pin, archive and current matchup');

  await browser.idle();
  await browser.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
  assert(await browser.evaluate<boolean>(`(() => {
    const list = document.querySelector('#queue-list');
    list.scrollTop = list.scrollHeight;
    const compare = document.querySelector("#compare");
    if (compare.scrollHeight > compare.clientHeight) return false;
    return list.scrollTop > 0 && document.documentElement.scrollHeight === innerHeight &&
      list.lastElementChild.getBoundingClientRect().bottom <= document.querySelector('.main-nav').getBoundingClientRect().top;
  })()`), 'Desktop queue scrolls independently above navigation');
  await browser.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  await browser.click('#settings-tab');
  await until(() => browser!.evaluate<boolean>('!document.querySelector("#setup").hidden'), 'settings screen');
  const settingsCode = await until(() => logs.join('').match(/Cover Call settings code: ([a-f0-9]{32})/g)?.at(-1)?.split(': ')[1], 'settings code');
  assert.equal(await browser.evaluate<string>('document.querySelector("#setup-url").value'), mockURL);
  await fill('#setup-code', settingsCode);
  await browser.click('#setup-discover');
  await until(() => browser!.evaluate<boolean>('document.querySelector("#setup-status").textContent.includes("Connection successful")'), 'successful connection feedback');
  assert.equal(await browser.evaluate<number>('document.querySelectorAll("#setup-list input:checked").length'), 2);
  await browser.click('#setup-finish');
  await until(() => browser!.evaluate<boolean>('document.querySelector("#setup").hidden'), 'settings saved');
  await browser.waitQueue(withNew.filter(id => id !== 102));
  assert.equal((await state()).comparisons, persisted.comparisons);
  console.log('PASS Settings tests and saves the connection while preserving the existing queue');

  const count = (await state()).comparisons;
  const milestone = Math.ceil((count + 1) / 6) * 6;
  while ((await state()).comparisons < milestone && (await browser.pair()).length === 2) {
    const previous = (await state()).comparisons;
    await browser.click('.book-choice:first-child');
    await until(async () => (await state()).comparisons === previous + 1, 'round vote saved');
    await browser.idle();
  }
  assert(await browser.evaluate<boolean>('!document.querySelector("#round-summary").hidden'));
  assert.deepEqual(await browser.evaluate<string[]>('[...document.querySelectorAll("#round-leaders li")].map(li => li.textContent)'), (await state()).queue.slice(0, 3).map((book: { title: string }) => book.title));
  console.log('PASS varied matchups and periodic top-three ranking summary');

  await browser.click('#settings-tab');
  await until(() => browser!.evaluate<boolean>('!document.querySelector("#setup").hidden'), 'settings for reset');
  await browser.click('#reset-ranking');
  await until(() => browser!.evaluate<boolean>('document.querySelector("#reset-dialog").open'), 'reset confirmation dialog');
  assert(await browser.evaluate<boolean>('document.querySelector("#confirm-reset").disabled'));
  await fill('#reset-code', settingsCode);
  await fill('#reset-confirmation', 'WRONG');
  assert(await browser.evaluate<boolean>('document.querySelector("#confirm-reset").disabled'));
  await browser.click('#cancel-reset');
  assert.equal((await state()).comparisons, milestone);
  await browser.click('#reset-ranking');
  await fill('#reset-code', settingsCode);
  await fill('#reset-confirmation', 'RESET');
  await browser.click('#confirm-reset');
  await until(() => browser!.evaluate<boolean>('document.querySelector("#setup").hidden'), 'ranking reset completed');
  await browser.waitQueue((await state()).queue.map((book: { id: number }) => book.id));
  assert.equal((await state()).comparisons, 0);
  assert.equal((await state()).canUndo, false);
  assert(await browser.evaluate<boolean>('document.querySelector("#round-summary").hidden'));
  console.log('PASS reset requires typed confirmation and restarts rankings');

  // Finish the first pass through the API, then continue through the UI.
  let finished = await state();
  for (let i = 0; finished.matchup && i < 40; i++) {
    const response = await fetch(appURL + '/api/action', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'vote', winner: finished.matchup[0], revision: finished.revision })
    });
    assert(response.ok);
    finished = await response.json();
  }
  assert(finished.canRefine);
  await browser.reload();
  await browser.waitQueue(finished.queue.map((book: { id: number }) => book.id));
  await browser.click('#refine');
  await until(async () => (await browser!.pair()).length === 2, 'refinement starts');
  await browser.idle();
  await browser.click('.book-choice:first-child');
  await browser.idle();
  assert.equal((await state()).comparisons, finished.comparisons + 1);
  await browser.click('#pause');
  await until(() => browser!.evaluate<boolean>('!!document.querySelector("#refine")'), 'refinement paused');
  await browser.idle();
  console.log('PASS continue from completed queue and pause after another vote');

  for (const event of browser.events) {
    if (event.method === 'Network.requestWillBeSent') {
      assert(event.params.request.url.startsWith(appURL), `Unexpected browser destination ${event.params.request.url}`);
      if (event.params.request.url === `${appURL}/api/setup/discover`) {
        assert(!JSON.stringify(event.params.request.headers).includes(MOCK_KEY));
      } else assert(!JSON.stringify(event.params.request).includes(MOCK_KEY));
    }
    if (event.method === 'Network.requestWillBeSentExtraInfo') assert(!JSON.stringify(event.params.headers).includes(MOCK_KEY));
  }
  for (const path of ['/', '/style.css', '/app.js', '/api/state']) {
    const response = await fetch(`${appURL}${path}`);
    assert(response.ok);
    assert(!(await response.text()).includes(MOCK_KEY));
  }
  assert(!logs.join('').includes(MOCK_KEY));
  const cross = await fetch(`${appURL}/api/action`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://foreign.invalid' }, body: '{}' });
  assert.equal(cross.status, 403);
  // Node fetch normalizes Host, so send a literal HTTP request to test rebinding protection.
  const badHost = await new Promise<number | undefined>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: appPort, path: '/api/state', headers: { Host: 'foreign.invalid' } }, res => {
      res.resume(); resolve(res.statusCode);
    });
    req.once('error', reject); req.end();
  });
  assert.equal(badHost, 403);
  console.log('PASS browser destinations, request headers and client assets contain no key; cross-origin and foreign Host rejected');

  // Enable accounts on the actual existing database, then exercise account setup in the browser.
  const preUpgrade = await state();
  const secret = 'c'.repeat(64);
  const adminPassword = 'fixture-owner-password';
  const readerPassword = 'fixture-reader-password';
  const fillForm = async (id: string, values: Record<string, string>) => {
    await browser!.evaluate(`(() => {
      const form = document.getElementById(${JSON.stringify(id)});
      for (const [name, value] of Object.entries(${JSON.stringify(values)})) {
        form.elements.namedItem(name).value = value;
      }
      form.requestSubmit();
    })()`);
  };
  await stop(app);
  await launchApp({ COVER_CALL_ADMIN_PASSWORD: adminPassword, COVER_CALL_SECRET: secret });
  assert.equal((await fetch(`${appURL}/api/state`)).status, 401);
  assert.equal((await fetch(`${appURL}/api/cover/101`)).status, 401);
  await browser.reload();
  await until(() => browser!.evaluate<boolean>('location.pathname === "/account" && !document.querySelector("#login-panel").hidden'), 'sign-in screen');
  assert.equal(await browser.evaluate('document.querySelector(".app-version").innerText'), expectedVersion);
  await fillForm('login-form', { username: 'admin', password: adminPassword });
  await until(() => browser!.evaluate<boolean>('location.pathname === "/" && document.querySelector("#account-link") && !document.querySelector("#account-link").hidden'), 'owner queue');
  await browser.waitQueue(preUpgrade.queue.map((book: any) => book.id));
  const ownerState = await browser.evaluate<any>('fetch("/api/state").then(r => r.json())');
  assert.equal(ownerState.comparisons, preUpgrade.comparisons);
  assert.equal(ownerState.scope, 'owner');
  await browser.click('#account-link');
  await until(() => browser!.evaluate<boolean>('!document.querySelector("#admin-panel")?.hidden && document.querySelector("#server-list li") !== null'), 'admin settings');
  assert(await browser.evaluate<boolean>('document.documentElement.scrollWidth === 390'));
  await fillForm('server-form', { name: 'Second server', url: `http://localhost:${mockAddress.port}` });
  await until(() => browser!.evaluate<boolean>('document.querySelector("#server-list").textContent.includes("Second server")'), 'server added');
  await fillForm('user-form', { username: 'reader', password: readerPassword, role: 'user' });
  await until(() => browser!.evaluate<boolean>('document.querySelector("#user-list").textContent.includes("reader")'), 'reader created');
  await browser.click('#logout');
  await until(() => browser!.evaluate<boolean>('!document.querySelector("#login-panel")?.hidden && document.querySelector("#settings-panel")?.hidden'), 'owner signed out');
  await fillForm('login-form', { username: 'reader', password: readerPassword });
  await until(() => browser!.evaluate<boolean>('!document.querySelector("#settings-panel")?.hidden && document.querySelector("#orbit-server")?.options.length === 2'), 'reader settings');
  assert(await browser.evaluate<boolean>('document.querySelector("#admin-panel").hidden'));
  await browser.evaluate(`document.querySelector('#orbit-server').selectedIndex = 0; document.querySelector('#orbit-server').dispatchEvent(new Event('change')); document.querySelector('#orbit-key').value = ${JSON.stringify(MOCK_READER_KEY)};`);
  await browser.click('#load-libraries');
  await until(() => browser!.evaluate<boolean>('document.querySelector("#library-list").textContent.includes("Non-fiction")'), 'reader libraries loaded');
  assert.equal(await browser.evaluate<number>('document.querySelectorAll("#library-list input").length'), 1);
  await browser.evaluate('document.querySelector("#library-list input").checked = true');
  await browser.click('#save-connection');
  await until(() => browser!.evaluate<boolean>('location.pathname === "/" && document.querySelector("#account-link") && !document.querySelector("#account-link").hidden'), 'reader queue');
  await browser.waitQueue([201, 202, 203, 204]);
  const readerState = await browser.evaluate<any>('fetch("/api/state").then(r => r.json())');
  assert.notEqual(readerState.scope, ownerState.scope);
  assert.equal(readerState.comparisons, 0);
  assert.equal(await browser.evaluate<number>('fetch("/api/admin/users").then(r => r.status)'), 403);
  assert.equal(await browser.evaluate<number>(`fetch(${JSON.stringify(ownerState.queue.find((book: any) => book.cover).cover)}).then(r => r.status)`), 404);
  assert.equal(await browser.evaluate<number>(`fetch('/api/action', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({type:'skip',revision:${readerState.revision},scope:'owner'})}).then(r=>r.status)`), 409);
  await browser.click('.book-choice[data-book-id="202"]');
  await browser.waitQueue([202, 201, 203, 204]);
  const afterReader = await browser.evaluate<any>('fetch("/api/account").then(r => r.json())');
  assert(!JSON.stringify(afterReader).includes(MOCK_READER_KEY));
  assert(!JSON.stringify(afterReader).includes(MOCK_KEY));
  assert(!logs.join('').includes(MOCK_READER_KEY));
  await stop(app);
  await launchApp({ COVER_CALL_ADMIN_PASSWORD: '', COVER_CALL_SECRET: secret });
  await browser.reload();
  await browser.waitQueue([202, 201, 203, 204]);
  await browser.click('#account-link');
  await until(() => browser!.evaluate<boolean>('!document.querySelector("#ranking-reset-panel")?.hidden && !document.querySelector("#logout")?.hidden'), 'reader account after restart');
  await fillForm('ranking-reset-form', { password: readerPassword, confirmation: 'RESET' });
  await until(async () => (await browser!.evaluate<any>('fetch("/api/state").then(r => r.json())')).comparisons === 0, 'reader ranking reset');
  await browser.click('#logout');
  await until(() => browser!.evaluate<boolean>('!document.querySelector("#login-panel")?.hidden && document.querySelector("#settings-panel")?.hidden'), 'reader signed out');
  await fillForm('login-form', { username: 'admin', password: adminPassword });
  await until(() => browser!.evaluate<boolean>('location.pathname === "/" && document.querySelector("#account-link") && !document.querySelector("#account-link").hidden'), 'owner again');
  await browser.waitQueue(ownerState.queue.map((book: any) => book.id));
  assert.equal((await browser.evaluate<any>('fetch("/api/state").then(r => r.json())')).comparisons, ownerState.comparisons);
  console.log('PASS account migration, sign-in, admin account/server creation, per-reader key and library discovery, queue isolation, authenticated cover/action scopes and restart');

} finally {
  browser?.close();
  await stop(chrome);
  await stop(app);
  mock.closeAllConnections();
  await new Promise<void>(resolve => mock.close(() => resolve()));
  rmSync(tmp, { recursive: true, force: true });
}
