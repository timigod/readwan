import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { $, label } from './ui';
type Auth = { mode: 'friends' | 'local'; password: boolean };
type Result = {
  status: 'signed_in' | 'device_limit';
  slot: string;
  devices: { label: string; id: string }[];
};
const standalone =
  matchMedia('(display-mode: standalone)').matches ||
  (navigator as Navigator & { standalone?: boolean }).standalone === true;
const surface = standalone ? 'pwa' : 'browser';
class LinkUnavailable extends Error {}
async function post<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch('/api/auth/' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (r.status === 410) throw new LinkUnavailable();
  if (!r.ok && r.status !== 409) throw Error();
  return r.json();
}
import { Refused } from './network';
export async function capabilities(signal = AbortSignal.timeout(15000)): Promise<Auth | null> {
  const r = await fetch('/api/auth/capabilities', { cache: 'no-store', signal });
  if ([401, 403].includes(r.status)) throw new Refused('Sign in to open your library.', r.status);
  // The answer of a proxy whose server is down says nothing about this library.
  if (r.status >= 500) throw Error();
  if (r.status === 404 || !r.headers.get('content-type')?.includes('application/json')) return null;
  if (!r.ok) throw Error();
  return r.json();
}
export function gate(auth: Auth | null, invite = false) {
  const token = invite ? location.hash.slice(1) : '';
  if (invite) history.replaceState(null, '', '/invite');
  document.body.className = invite ? 'inside' : 'closed';
  document.body.innerHTML = invite
    ? `<main><form class="exlibris"><h1 class="display">Join Readwan</h1><div class="field"><label for="name">Your name</label><input id="name" autocomplete="name" required maxlength="50"></div><button class="button">Create Passkey</button><p class="quiet">Use your face, fingerprint or screen lock. There is no password.</p><p role="status"></p></form></main>`
    : `<main><h1 class="plate"><span class="wordmark">Readwan</span></h1><form>${auth?.password ? '<label>Password<input id="password" type="password" autocomplete="current-password" required></label>' : ''}<button class="button">${auth?.mode === 'friends' ? 'Sign in with Passkey' : 'Sign in'}</button><p role="status"></p></form></main>`;
  const form = $<HTMLFormElement>('form');
  const expired = () =>
    (form.innerHTML =
      '<h1 class="display">This link has ended</h1><p>Ask for a new link to open Readwan.</p><a class="button" href="/">Sign in</a>');
  if (invite && !token) {
    expired();
    return;
  }
  async function finish(answer: Result) {
    if (answer.status === 'signed_in') {
      if (invite) {
        try {
          sessionStorage.setItem('readwan-just-signed-up', '1');
        } catch {}
      }
      location.replace('/');
      return;
    }
    if (answer.status !== 'device_limit') throw Error();
    form.innerHTML =
      '<h2>Replace a device</h2>' +
      answer.devices
        .map((d, i) => `<button type="button" class="button" value="${i}">${label(d.label)}</button>`)
        .join('') +
      '<p role="status"></p>';
    form.querySelectorAll('button').forEach(
      (button) =>
        (button.onclick = () =>
          run(() =>
            post<Result>('slot', {
              slot: answer.slot,
              device_id: answer.devices[+button.value].id,
              action: 'replace',
            }),
          )),
    );
  }
  async function run(fn: () => Promise<Result>) {
    if (form.ariaBusy === 'true') return;
    form.ariaBusy = 'true';
    try {
      await finish(await fn());
    } catch (e) {
      if (e instanceof LinkUnavailable) {
        expired();
        return;
      }
      $('[role=status]', form).textContent = 'That did not work.';
    } finally {
      form.ariaBusy = 'false';
    }
  }
  form.onsubmit = (e) => {
    e.preventDefault();
    void run(async () => {
      if (!invite && auth?.mode !== 'friends') {
        if (!auth?.password) {
          location.replace('/');
          throw Error();
        }
        return post('password', { surface, password: $<HTMLInputElement>('#password').value });
      }
      const route = invite ? 'link' : 'login';
      const ceremony = await post<{
        ceremony: string;
        options: {
          publicKey: Parameters<typeof startRegistration>[0]['optionsJSON'] &
            Parameters<typeof startAuthentication>[0]['optionsJSON'];
        };
      }>(route + '/begin', invite ? { token, display_name: $<HTMLInputElement>('#name').value.trim() } : {});
      const optionsJSON = ceremony.options.publicKey;
      const credential = invite
        ? await startRegistration({ optionsJSON })
        : await startAuthentication({ optionsJSON });
      return post(route + '/finish', { ceremony: ceremony.ceremony, credential, surface });
    });
  };
}
