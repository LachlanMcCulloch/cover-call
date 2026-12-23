import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { BookOrbitConfig } from './bookorbit.ts';
import type { SavedConfig } from './config.ts';
import { ActionError, OWNER_ACCOUNT } from './store.ts';

export interface Account { id: string; username: string; role: 'admin' | 'user' }
interface Server { id: string; name: string; url: string; disabled: number }
export interface Connection extends BookOrbitConfig { id: string; serverId: string; queueSource?: string }
const SESSION_SECONDS = 60 * 60 * 24 * 14;
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
const derive = (password: string, salt: string) => scryptSync(password, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 });
function passwordHash(password: string) {
  if (password.length < 12 || password.length > 256) throw new ActionError('Use a password of 12–256 characters.');
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${derive(password, salt).toString('hex')}`;
}
function username(value: string) {
  const name = value.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_.-]{2,63}$/.test(name)) throw new ActionError('Use 3–64 letters, numbers, dots, underscores or hyphens for the username.');
  return name;
}
function serverURL(value: string) {
  let url: URL;
  try { url = new URL(value); } catch { throw new ActionError('Enter a valid BookOrbit server URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new ActionError('Use an HTTP(S) server URL without credentials, query or fragment.');
  return url.href.replace(/\/+$/, '');
}

export class Accounts {
  readonly db: DatabaseSync;
  private readonly secret: Buffer;
  private readonly dummyHash = passwordHash(randomBytes(24).toString('hex'));
  private attempts = new Map<string, { count: number; until: number }>();
  constructor(path: string, secret: string) {
    if (!/^[a-fA-F0-9]{64}$/.test(secret)) throw new Error('Set COVER_CALL_SECRET to a 64-character hexadecimal encryption key.');
    this.secret = Buffer.from(secret, 'hex');
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS account_config (singleton INTEGER PRIMARY KEY CHECK(singleton=1), verifier TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','user')),
        password TEXT NOT NULL, active_connection TEXT, disabled INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS orbit_servers (id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT UNIQUE NOT NULL, disabled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS orbit_connections (
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id), server_id TEXT NOT NULL REFERENCES orbit_servers(id),
        secret TEXT NOT NULL, libraries TEXT NOT NULL, page_size INTEGER NOT NULL DEFAULT 100, UNIQUE(account_id,server_id)
      );
      CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id), expires INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS session_account ON sessions(account_id);`);
    if (!this.db.prepare("SELECT name FROM pragma_table_info('orbit_connections') WHERE name='queue_source'").get()) this.db.exec('ALTER TABLE orbit_connections ADD COLUMN queue_source TEXT');
    try {
      const saved = this.db.prepare('SELECT verifier FROM account_config WHERE singleton=1').get();
      if (saved) {
        if (this.decrypt('configuration', String(saved.verifier)) !== 'cover-call') throw new Error('Invalid encryption key.');
      } else {
        const existing = this.db.prepare('SELECT id,secret FROM orbit_connections LIMIT 1').get();
        if (existing) this.decrypt(String(existing.id), String(existing.secret));
        this.db.prepare('INSERT OR IGNORE INTO account_config VALUES(1,?)').run(this.encrypt('configuration', 'cover-call'));
      }
    } catch {
      this.db.close();
      throw new Error('Set COVER_CALL_SECRET to the original encryption key.');
    }
  }
  close() { this.db.close(); }
  hasAccounts() { return Boolean(this.db.prepare('SELECT 1 FROM accounts LIMIT 1').get()); }
  bootstrap(name: string, password: string, legacy?: SavedConfig) {
    if (this.hasAccounts()) return;
    const hash = passwordHash(password);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.hasAccounts()) {
        this.db.prepare('INSERT INTO accounts(id,username,role,password) VALUES(?,?,?,?)').run(OWNER_ACCOUNT, username(name), 'admin', hash);
        if (legacy) {
          const server = this.addServer('BookOrbit', legacy.url);
          this.saveConnection(OWNER_ACCOUNT, server.id, legacy.key, legacy.libraryIds, legacy.pageSize, OWNER_ACCOUNT, legacy.queueSource);
        }
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private encrypt(id: string, key: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.secret, iv);
    cipher.setAAD(Buffer.from(id));
    const data = Buffer.concat([cipher.update(key, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), data].map(part => part.toString('base64')).join('.');
  }
  private decrypt(id: string, value: string) {
    const [iv, tag, data] = value.split('.').map(part => Buffer.from(part, 'base64'));
    const cipher = createDecipheriv('aes-256-gcm', this.secret, iv);
    cipher.setAAD(Buffer.from(id));
    cipher.setAuthTag(tag);
    return Buffer.concat([cipher.update(data), cipher.final()]).toString('utf8');
  }
  login(name: string, password: string, address: string) {
    const now = Date.now();
    for (const [key, attempt] of this.attempts) if (attempt.until <= now) this.attempts.delete(key);
    const normalized = name.trim().toLowerCase();
    const addressKey = `address:${address}`;
    const userKey = `user:${normalized}`;
    const addressBucket = this.attempts.get(addressKey) ?? { count: 0, until: now + 60_000 };
    const userBucket = this.attempts.get(userKey) ?? { count: 0, until: now + 60_000 };
    if (addressBucket.count >= 30 || userBucket.count >= 8) throw new ActionError('Too many sign-in attempts. Try again in a minute.');
    addressBucket.count++;
    userBucket.count++;
    this.attempts.set(addressKey, addressBucket);
    this.attempts.set(userKey, userBucket);
    const row = this.db.prepare('SELECT id,username,role,password FROM accounts WHERE username=? AND disabled=0').get(normalized);
    const [salt, expected] = String(row?.password ?? this.dummyHash).split(':');
    if (password.length > 256 || !timingSafeEqual(derive(password, salt), Buffer.from(expected, 'hex')) || !row) return null;
    this.attempts.delete(userKey);
    const token = randomBytes(32).toString('base64url');
    this.db.prepare('DELETE FROM sessions WHERE expires<=?').run(now);
    this.db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(hashToken(token), String(row.id), now + SESSION_SECONDS * 1000);
    return token;
  }
  session(token: string): Account | undefined {
    if (!/^[\w-]{43}$/.test(token)) return;
    return this.db.prepare(`SELECT a.id,a.username,a.role FROM sessions s JOIN accounts a ON a.id=s.account_id
      WHERE s.token=? AND s.expires>? AND a.disabled=0`).get(hashToken(token), Date.now()) as unknown as Account | undefined;
  }
  logout(token: string) { this.db.prepare('DELETE FROM sessions WHERE token=?').run(hashToken(token)); }
  users() { return this.db.prepare('SELECT id,username,role,disabled FROM accounts ORDER BY username').all(); }
  createUser(name: string, password: string, role: unknown) {
    if (role !== 'admin' && role !== 'user') throw new ActionError('Choose a valid account role.');
    const normalized = username(name);
    if (this.db.prepare('SELECT 1 FROM accounts WHERE username=?').get(normalized)) throw new ActionError('That username already exists.');
    this.db.prepare('INSERT INTO accounts(id,username,role,password) VALUES(?,?,?,?)').run(randomUUID(), normalized, role, passwordHash(password));
  }
  resetPassword(id: string, password: string) {
    const hash = passwordHash(password);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.db.prepare('UPDATE accounts SET password=? WHERE id=?').run(hash, id).changes) throw new ActionError('Account unavailable.');
      this.db.prepare('DELETE FROM sessions WHERE account_id=?').run(id);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  verifyPassword(account: Account, current: string) {
    const row = this.db.prepare('SELECT password FROM accounts WHERE id=?').get(account.id);
    const [salt, expected] = String(row?.password).split(':');
    if (current.length > 256 || !timingSafeEqual(derive(current, salt), Buffer.from(expected, 'hex'))) throw new ActionError('The current password is incorrect.');
  }
  changePassword(account: Account, current: string, password: string) {
    this.verifyPassword(account, current);
    this.resetPassword(account.id, password);
  }
  setUserDisabled(id: string, disabled: boolean) {
    if (id === OWNER_ACCOUNT) throw new ActionError('The owner account cannot be disabled.');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.db.prepare('UPDATE accounts SET disabled=? WHERE id=?').run(Number(disabled), id).changes) throw new ActionError('Account unavailable.');
      if (disabled) this.db.prepare('DELETE FROM sessions WHERE account_id=?').run(id);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  servers(includeDisabled = false): Server[] { return this.db.prepare('SELECT id,name,url,disabled FROM orbit_servers WHERE disabled=0 OR ? ORDER BY name').all(Number(includeDisabled)) as unknown as Server[]; }
  server(id: string): Server | undefined { return this.db.prepare('SELECT id,name,url,disabled FROM orbit_servers WHERE id=? AND disabled=0').get(id) as unknown as Server | undefined; }
  setServerDisabled(id: string, disabled: boolean) {
    if (!this.db.prepare('UPDATE orbit_servers SET disabled=? WHERE id=?').run(Number(disabled), id).changes) throw new ActionError('Server unavailable.');
  }
  addServer(name: string, value: string): Server {
    const url = serverURL(value);
    name = name.trim();
    if (!name || name.length > 100) throw new ActionError('Enter a server name of up to 100 characters.');
    if (this.db.prepare('SELECT 1 FROM orbit_servers WHERE url=?').get(url)) throw new ActionError('That BookOrbit server already exists.');
    const id = randomUUID();
    this.db.prepare('INSERT INTO orbit_servers(id,name,url) VALUES(?,?,?)').run(id, name, url);
    return { id, name, url, disabled: 0 };
  }
  savedConnections(accountId: string) {
    return this.db.prepare('SELECT id,server_id AS serverId,libraries FROM orbit_connections WHERE account_id=?').all(accountId)
      .map(row => ({ id: row.id, serverId: row.serverId, libraryIds: JSON.parse(String(row.libraries)) as number[] }));
  }
  connection(accountId: string, serverId?: string): Connection | undefined {
    const row = this.db.prepare(`SELECT c.id,c.server_id,c.secret,c.libraries,c.page_size,c.queue_source,s.url FROM orbit_connections c
      JOIN accounts a ON a.id=c.account_id JOIN orbit_servers s ON s.id=c.server_id
      WHERE c.account_id=? AND s.disabled=0 AND ${serverId === undefined ? 'c.id=a.active_connection' : 'c.server_id=?'}`)
      .get(...(serverId === undefined ? [accountId] : [accountId, serverId]));
    if (!row) return;
    return { id: String(row.id), serverId: String(row.server_id), url: String(row.url), key: this.decrypt(String(row.id), String(row.secret)), libraryIds: JSON.parse(String(row.libraries)), pageSize: Number(row.page_size), ...(row.queue_source ? { queueSource: String(row.queue_source) } : {}) };
  }
  configureConnection(accountId: string, serverId: string, key: string, libraries: number[], pageSize: number) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.saveConnection(accountId, serverId, key, libraries, pageSize);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private saveConnection(accountId: string, serverId: string, key: string, libraries: number[], pageSize = 100, newId: string = randomUUID(), queueSource?: string) {
    const id = this.connection(accountId, serverId)?.id ?? newId;
    this.db.prepare(`INSERT INTO orbit_connections(id,account_id,server_id,secret,libraries,page_size,queue_source) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(account_id,server_id) DO UPDATE SET secret=excluded.secret,libraries=excluded.libraries,page_size=excluded.page_size`)
      .run(id, accountId, serverId, this.encrypt(id, key), JSON.stringify(libraries), pageSize, queueSource ?? null);
    this.db.prepare('UPDATE accounts SET active_connection=? WHERE id=?').run(id, accountId);
  }
}

export function sessionCookie(token: string, secure: boolean, expired = false) {
  return `cover_call_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${expired ? 0 : SESSION_SECONDS}${secure ? '; Secure' : ''}`;
}
