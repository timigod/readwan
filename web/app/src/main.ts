import './app.css';
import './styles.css';
import { paint, notice } from './ui';
import { gate, capabilities } from './gate';
import { init, get, put, openStore, purge, type Account, type Snapshot, type Book } from './storage';
import { api, identify, lock, locked, sync, Refused } from './network';
import { refreshAsking, syncNotes } from './asking';
import { memberRole } from './rules';
import type { ServerCapabilities } from '../../../packages/core/source-adapter.ts';
const params = new URLSearchParams(location.search);
const demo = params.get('demo') === '1',
  local = params.get('local') === '1';
const entry = document.body.dataset.entry;
const invite = location.pathname === '/invite' || entry === 'invite';
const device = matchMedia('(prefers-color-scheme: dark)');
function startTheme() {
  paint(localStorage.getItem('readwan-theme') ?? (device.matches ? 'oled-dark' : 'paper'));
}
startTheme();
device.addEventListener('change', startTheme);
// A suspended Home Screen app can miss the change while it is in the background.
addEventListener('pageshow', startTheme);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) startTheme();
});
let auth: Awaited<ReturnType<typeof capabilities>> = null;
window.addEventListener('locked', () => {
  gate(auth);
  if (!auth)
    void capabilities()
      .then((value) => gate(value))
      .catch(() => {});
});
async function start() {
  if (localStorage.getItem('readwan-locked')) await purge();
  if (!demo && !local && (entry === 'signin' || invite)) {
    if (!invite && localStorage.getItem('readwan-user')) {
      // A direct visit to the static cover is not proof of session loss.
      if (decodeURIComponent(location.pathname).split('/').filter(Boolean).join('/') === 'signin.html') {
        location.replace('/');
        return;
      }
      await lock();
      return;
    }
    auth = await capabilities();
    gate(auth, invite);
    return;
  }
  await init();
  let state = await get<Snapshot>('server');
  let offline = false;
  if (demo || local) state = undefined;
  else if (!navigator.onLine || document.body.dataset.offline) offline = true;
  else {
    if (state) identify(state.session);
    try {
      const signal = AbortSignal.timeout(15000);
      auth = await capabilities(signal);
      if (!auth) {
        if (state) return lock();
        state = undefined;
      } else {
        const account = await api<Account>('account', undefined, 'GET', signal);
        const session = {
          userId: account.account_id,
          authEpoch: account.auth_epoch ?? 0,
          deviceId: account.device_id ?? '',
          role: memberRole(account.role),
        };
        identify(session);
        const [caps, library] = await Promise.all([
          api<ServerCapabilities>('capabilities', undefined, 'GET', signal),
          api<{ items: Book[]; hiddenCount?: number }>('library', undefined, 'GET', signal),
        ]);
        state = { session, caps, account, items: library.items, hiddenCount: library.hiddenCount };
      }
    } catch (error) {
      if (locked) return;
      if (error instanceof Refused && [401, 403, 404].includes(error.status)) return lock();
      if (!state) throw error;
      offline = true;
    }
    if (state && !offline) await put('server', state);
  }
  if (locked) return;
  if (offline) document.body.dataset.offline = 'true';
  if (state) identify(state.session);
  await openStore(state?.session.userId ?? (demo ? 'demo' : 'local'));
  if (state && !offline) await sync(true);
  if (locked) return;
  if (navigator.serviceWorker && navigator.onLine && !document.body.dataset.offline)
    void navigator.serviceWorker
      .register('/sw.js')
      .catch(() => notice('Offline startup is unavailable here.'));
  const { shelf } = await import('./shelf');
  await shelf(state, demo, offline);
  if (state) {
    const { account } = state;
    const refresh = async () => {
      if (locked || !navigator.onLine || document.hidden) return;
      try {
        const current = await api<Account>('account');
        if (current.role !== account.role) {
          location.reload();
          return;
        }
        await Promise.all([sync(true), syncNotes(), refreshAsking()]);
      } catch {}
    };
    addEventListener('online', refresh);
    document.addEventListener('visibilitychange', refresh);
    addEventListener('pageshow', refresh);
    setInterval(refresh, 60000);
  }
}
void start().catch(async () => {
  if (locked) return;
  if (entry === 'signin' || invite) {
    gate(auth, invite);
    return;
  }
  document.body.innerHTML =
    '<main class="wrap"><h1 class="display">Could not open your library</h1><a class="button" href="/">Try again</a></main>';
});
