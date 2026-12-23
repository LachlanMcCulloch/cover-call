interface Reader { id: string; username: string; role: 'user' | 'admin'; disabled?: number }
interface OrbitServer { id: string; name: string; url: string; disabled: number }
interface SavedConnection { id: string; serverId: string; libraryIds: number[] }
interface AccountSettings { account: Reader; servers: OrbitServer[]; connections: SavedConnection[]; activeServer: string | null }
interface Library { id: number; name: string }

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const serverSelect = byId<HTMLSelectElement>('orbit-server');
const keyInput = byId<HTMLInputElement>('orbit-key');
const loadButton = byId<HTMLButtonElement>('load-libraries');
const saveButton = byId<HTMLButtonElement>('save-connection');
const libraryList = byId('library-list');
let settings: AccountSettings;
let discovered = false;

function message(text = '') {
  const element = byId('account-message');
  element.textContent = text;
  element.hidden = !text;
  if (text) element.scrollIntoView({ block: 'nearest' });
}
async function api<T>(path: string, value?: object): Promise<T> {
  const response = await fetch(path, value === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
  const result = await response.json();
  if (response.status === 401 && path !== '/api/login') location.replace('/account');
  if (!response.ok) throw new Error(result.error ?? 'Something went wrong.');
  return result;
}
function formValues(form: HTMLFormElement) { return Object.fromEntries(new FormData(form)); }
function option(value: string, text: string) { return new Option(text, value); }
function listItem(text: string, status?: { path: string; id: string; disabled: boolean }) {
  const item = document.createElement('li');
  const label = document.createElement('span');
  label.textContent = text;
  item.append(label);
  if (status) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = status.disabled ? 'Enable' : 'Disable';
    button.className = 'account-button';
    button.addEventListener('click', async () => {
      button.disabled = true;
      try { await api(status.path, { id: status.id, disabled: !status.disabled }); await loadSettings(); message('Status updated.'); }
      catch (error) { message(error instanceof Error ? error.message : 'Could not update status.'); }
      finally { button.disabled = false; }
    });
    item.append(button);
  }
  return item;
}
function clearLibraries() {
  discovered = false;
  libraryList.replaceChildren();
  byId('library-options').hidden = true;
  saveButton.disabled = true;
}
function serverChanged() {
  clearLibraries();
  keyInput.value = '';
  const server = settings.servers.find(item => item.id === serverSelect.value);
  const saved = settings.connections.find(item => item.serverId === serverSelect.value);
  const link = byId<HTMLAnchorElement>('orbit-link');
  link.hidden = !server;
  if (server) link.href = server.url;
  keyInput.required = !saved;
  keyInput.placeholder = saved ? 'Leave blank to reuse saved key' : 'Paste your read-only API key';
  byId('key-help').textContent = saved ? 'The saved key is encrypted on the Cover Call server.' : 'Your key is stored securely on the Cover Call server and never displayed again.';
}
async function loadSettings() {
  settings = await api<AccountSettings>('/api/account');
  byId('login-panel').hidden = true;
  byId('settings-panel').hidden = false;
  byId('logout').hidden = false;
  byId('account-identity').textContent = `${settings.account.username} · ${settings.account.role === 'admin' ? 'Administrator' : 'Reader'}`;
  byId('queue-link').hidden = !settings.activeServer;
  byId('ranking-reset-panel').hidden = !settings.activeServer;
  byId('no-servers').hidden = Boolean(settings.servers.length);
  byId('connection-form').hidden = !settings.servers.length;
  serverSelect.replaceChildren(...settings.servers.map(server => option(server.id, server.name)));
  if (settings.activeServer) serverSelect.value = settings.activeServer;
  serverChanged();
  const admin = settings.account.role === 'admin';
  byId('admin-panel').hidden = !admin;
  if (admin) {
    const { servers } = await api<{ servers: OrbitServer[] }>('/api/admin/servers');
    byId('server-list').replaceChildren(...servers.map(server => listItem(`${server.name} · ${server.url}${server.disabled ? ' · Disabled' : ''}`, { path: '/api/admin/server-status', id: server.id, disabled: Boolean(server.disabled) })));
    const { users } = await api<{ users: Reader[] }>('/api/admin/users');
    byId('user-list').replaceChildren(...users.map(user => listItem(`${user.username} · ${user.role === 'admin' ? 'Administrator' : 'Reader'}${user.disabled ? ' · Disabled' : ''}`, user.id !== settings.account.id && user.id !== 'owner' ? { path: '/api/admin/user-status', id: user.id, disabled: Boolean(user.disabled) } : undefined)));
    const others = users.filter(user => user.id !== settings.account.id);
    byId('reset-form').hidden = !others.length;
    byId<HTMLSelectElement>('reset-user').replaceChildren(...others.map(user => option(user.id, user.username)));
  }
}
function onSubmit(id: string, submit: (form: HTMLFormElement) => Promise<void>) {
  const form = byId<HTMLFormElement>(id);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const button = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
    button.disabled = true;
    message();
    try { await submit(form); }
    catch (error) { message(error instanceof Error ? error.message : 'Could not complete the request.'); }
    finally { button.disabled = id === 'connection-form' && !discovered; }
  });
}
onSubmit('login-form', async form => {
  await api('/api/login', formValues(form));
  form.reset();
  const session = await api<{ connected: boolean }>('/api/session');
  if (session.connected) location.replace('/');
  else await loadSettings();
});
serverSelect.addEventListener('change', serverChanged);
keyInput.addEventListener('input', clearLibraries);
loadButton.addEventListener('click', async () => {
  if (!keyInput.reportValidity()) return;
  clearLibraries();
  message();
  loadButton.disabled = serverSelect.disabled = keyInput.disabled = true;
  try {
    const { libraries } = await api<{ libraries: Library[] }>('/api/account/libraries', { serverId: serverSelect.value, key: keyInput.value });
    const saved = settings.connections.find(item => item.serverId === serverSelect.value);
    for (const library of libraries) {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = String(library.id);
      input.checked = saved?.libraryIds.includes(library.id) ?? false;
      label.append(input, document.createTextNode(library.name));
      libraryList.append(label);
    }
    if (!libraries.length) message('No accessible libraries were returned. Check the key permissions in BookOrbit.');
    discovered = Boolean(libraries.length);
    byId('library-options').hidden = !discovered;
    saveButton.disabled = !discovered;
  } catch (error) { message(error instanceof Error ? error.message : 'Could not load libraries.'); }
  finally { loadButton.disabled = serverSelect.disabled = keyInput.disabled = false; }
});
onSubmit('connection-form', async () => {
  const libraryIds = [...libraryList.querySelectorAll<HTMLInputElement>('input:checked')].map(input => Number(input.value));
  if (!libraryIds.length) throw new Error('Select at least one library.');
  const selection = { serverId: serverSelect.value, key: keyInput.value, libraryIds };
  loadButton.disabled = serverSelect.disabled = keyInput.disabled = true;
  try {
    await api('/api/account/connection', selection);
    keyInput.value = '';
    location.assign('/');
  } finally { loadButton.disabled = serverSelect.disabled = keyInput.disabled = false; }
});
onSubmit('server-form', async form => { await api('/api/admin/servers', formValues(form)); form.reset(); await loadSettings(); message('BookOrbit server added.'); });
onSubmit('user-form', async form => { await api('/api/admin/users', formValues(form)); form.reset(); await loadSettings(); message('Account created.'); });
onSubmit('reset-form', async form => { await api('/api/admin/password', formValues(form)); form.reset(); message('Password reset. Previous sessions have been signed out.'); });
onSubmit('ranking-reset-form', async form => {
  const queue = await api<{ revision: number; scope: string }>('/api/state');
  await api('/api/settings/reset-ranking', { ...formValues(form), revision: queue.revision, scope: queue.scope });
  form.reset();
  message('Your reading rankings have been reset.');
});
onSubmit('password-form', async form => { await api('/api/account/password', formValues(form)); form.reset(); location.replace('/account'); });
byId('logout').addEventListener('click', async () => {
  try { await api('/api/logout', {}); location.replace('/account'); }
  catch (error) { message(error instanceof Error ? error.message : 'Could not sign out.'); }
});
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
async function startAccount() {
  try {
    const session = await api<{ enabled: boolean; account: Reader | null }>('/api/session');
    if (!session.enabled) { location.replace('/'); return; }
    if (session.account) await loadSettings();
    else byId('login-panel').hidden = false;
  } catch (error) { message(error instanceof Error ? error.message : 'Could not load your account.'); }
}
void startAccount();

export {};
