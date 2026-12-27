import type { UiSurfaceCapabilities } from '../../../packages/core/capabilities-contract.ts';
import { canPerformAdminAction } from '../../../packages/core/access-policy.ts';
import { put, usualFormat, type Snapshot, type Account } from './storage';
import { Unavailable, api, lock, locked } from './network';
import { alertState, memberRole } from './rules';
import { canPromptInstall, openInstallPrompt } from './install';
import { $, action, esc, icon, label, notice, paint, theme } from './ui';
type Device = { id: string; label: string; current: boolean };
type Person = Pick<Account, 'role' | 'display_name'> & {
  id: string;
  invited_by: string;
  device_limit: number | null;
};
type Link = { url: string; qr_svg: string };
type RequestRow = { id: string; title: string; status: string; requestedBy: string };
const button = (key: string, text: string) =>
  `<button type="button" class="button small line" data-key="${key}">${text}</button>`;
const levels = ['pending', 'approved', 'declined', 'fulfilled'];
const pick = (values: string[], current: string, title: string) =>
  `<select aria-label="${title}">${values.map((v) => `<option value="${v}" ${v === current ? 'selected' : ''}>${v[0].toUpperCase() + v.slice(1)}</option>`).join('')}</select>`;
const ALERTS = {
  'signed-out': 'Set a password and sign in to turn on notifications on this device.',
  unavailable: 'Notifications are not available in this browser.',
  blocked: 'Notifications are blocked in this browser.',
  on: 'Notifications are on.',
  off: 'Notifications are off.',
};
const row = (name: string, control: string) =>
  `<div class="setting"><span>${label(name)}</span>${control}</div>`;
function bind(root: HTMLElement, key: string, fn: () => unknown) {
  const el = $('[data-key="' + key + '"]', root);
  if (el) el.onclick = action(fn);
}
function copy(root: HTMLElement, name: string, value: string) {
  const box = document.createElement('div');
  box.className = 'copy';
  box.innerHTML = `<strong>${name}</strong><button class="button line small">Copy</button>`;
  const control = $('button', box);
  control.onclick = action(async () => {
    await navigator.clipboard.writeText(value);
    control.textContent = 'Copied';
  });
  root.append(box);
}
function linkDialog(title: string, result: Link, closed = () => {}) {
  if (locked) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'sheet qr';
  dialog.innerHTML = `<header><h2 class="heading">${title}</h2><button class="icon-button" aria-label="Close">${icon('close')}</button></header><img alt="Scan to open on another device"><p>Only share this link with the person who will use it.</p>`;
  $('button', dialog).onclick = () => dialog.close();
  $<HTMLImageElement>('img', dialog).src =
    'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(result.qr_svg);
  copy(dialog, 'One-time link', result.url);
  dialog.onclose = () => {
    dialog.remove();
    closed();
  };
  document.body.append(dialog);
  dialog.showModal();
}
/** Always says how things stand, and every tap changes the words or the state. */
function alerts(box: HTMLElement, device: string | null | undefined, key: string) {
  const words = $('p', box);
  const supported = 'PushManager' in window && 'Notification' in window && !!navigator.serviceWorker;
  let sub: PushSubscription | null = null;
  let permission: NotificationPermission = supported ? Notification.permission : 'default';
  const look = () => alertState(device, supported, permission, !!sub);
  const state = look();
  if (state === 'unavailable' && canPromptInstall()) {
    words.textContent = 'Add Readwan to your Home Screen to turn on notifications.';
    box.insertAdjacentHTML('beforeend', button('install-alerts', 'Add to Home Screen'));
    bind(box, 'install-alerts', () => openInstallPrompt(true));
    return;
  }
  words.textContent = ALERTS[state];
  if (state === 'signed-out' || state === 'unavailable') return;
  box.insertAdjacentHTML('beforeend', button('push', 'Turn on notifications'));
  const push = $('button', box);
  const show = () => {
    words.textContent = ALERTS[look()];
    push.textContent = sub ? 'Turn off notifications' : 'Turn on notifications';
  };
  const known = navigator.serviceWorker
    .getRegistration()
    .then((worker) => worker?.pushManager.getSubscription())
    .then((found) => {
      sub = found ?? null;
      show();
    })
    .catch(() => {});
  /** Registers the worker again if that failed at the start. `ready` alone would wait forever. */
  async function manager() {
    await navigator.serviceWorker.register('/sw.js');
    const worker = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<never>((_, fail) => setTimeout(() => fail(Error()), 10_000)),
    ]);
    return worker.pushManager;
  }
  push.onclick = action(async () => {
    if (sub) {
      await api('account/push', { endpoint: sub.endpoint }, 'DELETE');
      await sub.unsubscribe();
      sub = null;
      show();
      return;
    }
    // Asked first, while the browser still counts this as the tap.
    permission = await Notification.requestPermission();
    // Chromium can answer "default" for a site it has blocked.
    if (permission === 'default') permission = Notification.permission;
    if (permission === 'denied') {
      words.textContent =
        'Notifications are blocked in this browser. Allow them in browser settings to turn alerts on.';
      return;
    }
    if (permission !== 'granted') {
      words.textContent = 'Notifications are still off. Choose Allow when your browser asks.';
      return;
    }
    await known;
    words.textContent = 'Turning on notifications…';
    let subscription: PushSubscription;
    try {
      subscription = await (await manager()).subscribe({ userVisibleOnly: true, applicationServerKey: key });
    } catch {
      words.textContent = ALERTS.unavailable;
      return;
    }
    try {
      await api('account/push', {
        endpoint: subscription.endpoint,
        ...subscription.toJSON().keys,
        // New books and answers to requests. One switch covers both.
        preference: 'all',
      });
      sub = subscription;
    } catch (e) {
      await subscription.unsubscribe();
      throw e;
    } finally {
      show();
    }
  });
}
export async function settings(root: HTMLElement, state: Snapshot | undefined, ui: UiSurfaceCapabilities) {
  const account = state?.account,
    owner = account?.role === 'owner',
    canManageRequests = owner || account?.role === 'admin',
    friends = state && ui.showFriendsAdmin;
  const canManage = friends && canPerformAdminAction(state.session.role, 'create-invite');
  const render = (title: string, body: string) => {
    root.className = '';
    root.innerHTML = `<h1 class="display">${title}</h1><div class="stack">${body}</div>`;
  };
  const back = button('back', icon('back') + 'Account');
  const refresh = () => settings(root, state, ui);
  const installable = canPromptInstall();
  render(
    account ? 'Account & devices' : 'Settings',
    `
 <div class="swatches">${['paper', 'warm', 'sepia', 'oled-dark'].map((value, i) => `<button value="${value}" aria-pressed="${theme() === value}"><i data-theme="${value}">Aa</i>${['Paper', 'Warm', 'Sepia', 'Dark'][i]}</button>`).join('')}</div>
 <div class="setting"><span>Default for new comic files</span><select id="comics" aria-label="Default for new comic files"><option value="comic">Comic (left to right)</option><option value="manga">Manga (right to left)</option></select></div>
 ${
   account
     ? `<form class="stack"><label>Display name<input required name="name" maxlength="50" value="${esc(account.display_name)}"></label><button class="button small">Save name</button></form>
 <div class="cluster">${installable ? button('install', 'Add to Home Screen') : ''}${button('connect', 'Connect another device')}${canManage ? button('friends', 'Friends & invites') : ''}${ui.showRequests ? button('requests', 'Requests') : ''}${owner ? button('scan', 'Rescan library') : ''}</div>
 <section><h2 class="heading">Devices</h2><div id="devices"></div>${friends ? button('pair', 'Add a device') : ''}</section>
 <section hidden id="linked"><h2 class="heading">App passwords</h2><div id="grants"></div></section>
 ${friends ? '<section><h2 class="heading">Passkeys</h2><div id="keys"></div></section>' : ''}
 ${ui.showPushNotifications ? '<section id="alerts"><h2 class="heading">Notifications</h2><p role="status"></p></section>' : ''}
 ${account.device_id ? button('logout', 'Sign out') : ''}`
     : '<p class="quiet">Files you add stay on this device.</p>'
 }`,
  );
  root.querySelectorAll<HTMLButtonElement>('.swatches button').forEach(
    (el) =>
      (el.onclick = () => {
        paint(el.value);
        localStorage.setItem('readwan-theme', el.value);
        root.querySelectorAll('.swatches button').forEach((e) => (e.ariaPressed = String(e === el)));
      }),
  );
  const comics = $<HTMLSelectElement>('#comics', root);
  comics.value = usualFormat.get();
  comics.onchange = () => usualFormat.set(comics.value);
  if (!account || !state) return;
  const form = $('form', root);
  form.onsubmit = action(async () => {
    const display_name = $<HTMLInputElement>('input', form).value.trim();
    await api('account/name', { display_name });
    account.display_name = display_name;
    notice('Name saved.');
  });
  bind(root, 'scan', async () => {
    await api('owner/import-now', {});
    location.reload();
  });
  bind(root, 'logout', async () => {
    await api('account/logout', {});
    await lock();
  });
  bind(root, 'pair', async () => linkDialog('Add a device', await api('account/add-device', {})));
  bind(root, 'install', () => openInstallPrompt(ui.showPushNotifications));
  bind(root, 'connect', () => connect());
  bind(root, 'requests', requests);
  bind(
    root,
    'friends',
    current(() => people()),
  );
  /** What is on screen can be out of date: someone else used the invite, or changed a role. */
  function current(fn: () => unknown, again: () => unknown = () => people()) {
    return async () => {
      try {
        await fn();
      } catch (e) {
        await renew(e, again);
      }
    };
  }
  async function renew(e: unknown, again: () => unknown) {
    if (!(e instanceof Unavailable) || !account || !state) throw e;
    if (e.account && e.account.role !== account.role) {
      account.role = e.account.role;
      state.session.role = memberRole(account.role);
      await put('server', state);
      await refresh();
      notice('What you can manage here has changed.');
      return;
    }
    await again();
    notice('This was out of date. Here is the latest.');
  }
  const devices = $('#devices', root),
    keys = $('#keys', root),
    box = $('#alerts', root);
  // Not after the lists. A tap must not come before there is something to answer it.
  if (box) alerts(box, account.device_id, state.caps.webPushPublicKey!);
  async function list(el: HTMLElement, path: string, items: Device[], again: () => unknown = refresh) {
    el.innerHTML =
      items
        .map((item, i) =>
          row(
            item.label + (item.current ? ' · This device' : ''),
            item.current ? '' : button('remove' + i, 'Remove'),
          ),
        )
        .join('') || '<p class="quiet">None added.</p>';
    items.forEach((item, i) =>
      bind(el, 'remove' + i, async () => {
        if (
          !confirm(
            'Remove this ' +
              (path.endsWith('grants') ? 'app password' : path.endsWith('passkeys') ? 'passkey' : 'device') +
              '?',
          )
        )
          return;
        await current(async () => {
          await api(path + '/' + item.id, undefined, 'DELETE');
          await again();
        }, again)();
      }),
    );
  }
  await list(devices, 'account/devices', (await api<{ devices: Device[] }>('account/devices')).devices);
  if (keys) await list(keys, 'account/passkeys', await api('account/passkeys'));
  const linked = $('#linked', root);
  if (linked) {
    const grants = await api<Device[]>('account/grants');
    if (grants.length && linked.isConnected) {
      linked.hidden = false;
      await list($('#grants', linked), 'account/grants', grants);
    }
  }
  function connect(selected = '') {
    const choices = [
      ...(ui.showSendToKindle ? [['kindle', 'Kindle']] : []),
      ...(ui.showKoboSync ? [['kobo', 'Kobo']] : []),
      ['books', 'Apple Books'],
      ['koreader', 'KOReader'],
      ...(ui.showOpds ? [['app', 'Other apps']] : []),
    ];
    const name = choices.find((c) => c[0] === selected)?.[1] ?? '';
    root.className = selected ? 'picked' : '';
    root.innerHTML = `<h1 class="display">Connect another device</h1>
 <ul class="tiles">${choices.map(([key, text]) => `<li><button class="tile" data-key="${key}" ${key === selected ? 'aria-current="true"' : ''}>${icon(key === 'koreader' ? 'devices' : key)}${text}</button></li>`).join('')}</ul>
 <section class="guide">${selected ? button('choices', icon('back') + 'Devices') : back}${selected ? `<h2 class="heading">${name}</h2><ol class="steps"><li><div>${selected === 'books' || selected === 'kindle' ? 'Open a book and tap its title. Choose <strong>' + (selected === 'books' ? 'Open in Apple Books' : 'Send to Kindle') + '</strong>.' : selected === 'app' ? 'Add a library in your app. Look for <strong data-app-label>OPDS</strong>.' : selected === 'kobo' ? 'Use this server address on your Kobo.' : 'Open Progress sync and choose a custom server.'}</div></li></ol>` : ''}<div class="stack" id="credentials"></div></section>`;
    bind(root, 'back', refresh);
    bind(root, 'choices', () => connect());
    for (const [key] of choices) bind(root, key, () => connect(key));
    if (!['kobo', 'koreader', 'app'].includes(selected)) return;
    const box = $('#credentials', root);
    box.innerHTML = button('grant', 'Create app password');
    bind(box, 'grant', async () => {
      const protocol = selected === 'app' ? 'opds' : selected;
      const { secret } = await api<{ secret: string }>('account/grants', {
        label: name,
        protocol,
        scopes:
          protocol === 'koreader'
            ? ['progress']
            : protocol === 'opds'
              ? ['browse', 'download']
              : ['browse', 'download', 'progress'],
        library_ids: ['manga', 'webtoon', 'comic', 'epub', 'pdf'],
      });
      box.replaceChildren();
      copy(box, 'Address', location.origin + '/' + protocol + (protocol === 'kobo' ? '/' + secret : ''));
      if (protocol !== 'kobo') {
        copy(box, 'Username', 'reader');
        copy(box, 'App password', secret);
      }
    });
  }
  async function requests() {
    const { requests: items } = await api<{ requests: RequestRow[] }>('requests');
    render(
      'Requests',
      back +
        `<form class="stack"><h2 class="heading">Ask for a title</h2><label>Title<input required maxlength="200"></label><button class="button">Ask for a title</button></form>
 <section>${items.map((r) => row(r.title + (canManageRequests ? ' · ' + r.requestedBy : ''), canManageRequests ? pick(levels, r.status, 'Status') : label(r.status))).join('')}</section>`,
    );
    bind(root, 'back', refresh);
    $('form', root).onsubmit = action(async () => {
      await api('requests', { title: $<HTMLInputElement>('input', root).value.trim() });
      await requests();
    });
    root.querySelectorAll('select').forEach(
      (el, i) =>
        (el.onchange = action(
          current(async () => {
            await api('requests/' + items[i].id, { status: el.value }, 'PATCH');
            await requests();
          }, requests),
        )),
    );
  }
  // `seen` is the list being refreshed on its own. It is left alone once the owner has moved on.
  async function people(seen?: HTMLElement): Promise<void> {
    const [members, invites] = await Promise.all([
      api<Person[]>('owner/accounts'),
      api<Device[]>('owner/invites'),
    ]);
    if (seen && !settled(seen)) return;
    render(
      'Friends & invites',
      back +
        `<form class="stack" novalidate><label>Friend’s name<input required maxlength="50"></label><button class="button">Create invite</button></form>
 <div id="invites"></div><div id="friends"></div>`,
    );
    bind(root, 'back', refresh);
    $('form', root).onsubmit = action(
      current(async () => {
        const input = $<HTMLInputElement>('input', root),
          name = input.value.trim();
        if (!name) {
          notice('Enter a name to create an invite.');
          input.focus();
          return;
        }
        const result = await api<Link>('owner/invites', { label: name });
        await people();
        linkDialog('Invite a friend', result, revisit);
      }),
    );
    const shown = $('#friends', root);
    // Not while the owner is in the middle of something here.
    function settled(el: HTMLElement) {
      const input = $<HTMLInputElement>('form input', root);
      return (
        el.isConnected &&
        !document.querySelector('dialog[open]') &&
        !input.value &&
        document.activeElement !== input
      );
    }
    function revisit() {
      if (!shown.isConnected) {
        document.removeEventListener('visibilitychange', revisit);
        removeEventListener('pageshow', revisit);
      } else if (!document.hidden && !locked && settled(shown))
        void people(shown)
          .catch((e) => {
            if (shown.isConnected) return renew(e, () => {});
          })
          .catch(() => {});
    }
    document.addEventListener('visibilitychange', revisit);
    addEventListener('pageshow', revisit);
    const pending = $('#invites', root);
    pending.innerHTML = invites.map((v, i) => row(v.label, button('cancel' + i, 'Cancel invite'))).join('');
    invites.forEach((v, i) =>
      bind(
        pending,
        'cancel' + i,
        current(async () => {
          await api('owner/invites/' + v.id, undefined, 'DELETE');
          await people();
        }),
      ),
    );
    for (const m of members) {
      if (m.role === 'owner' || (!owner && (m.role !== 'friend' || m.invited_by !== account?.account_id)))
        continue;
      const path = 'owner/accounts/' + m.id;
      const item = document.createElement('section');
      shown.append(item);
      const limits = ['1', '2', '3', '4', '5', ...(owner ? ['unlimited'] : [])];
      item.innerHTML = `<h2 class="heading">${label(m.display_name)}</h2>${row('Device limit', !owner && m.device_limit === null ? 'Unlimited' : pick(limits, String(m.device_limit ?? 'unlimited'), 'Device limit'))}<div class="members"></div><div class="cluster">${owner ? button('recovery', 'Recovery link') + button('role', m.role === 'admin' ? 'Remove admin rights' : 'Make admin') : ''}${button('revoke', 'Revoke access')}</div>`;
      const select = $<HTMLSelectElement>('select', item);
      if (select)
        select.onchange = action(
          current(async () => {
            await api(path + '/limit', { limit: select.value === 'unlimited' ? null : Number(select.value) });
            notice('Device limit saved.');
          }),
        );
      bind(
        item,
        'role',
        current(async () => {
          await api(path + '/role', { role: m.role === 'admin' ? 'friend' : 'admin' });
          await people();
        }),
      );
      bind(
        item,
        'recovery',
        current(async () => linkDialog('Recover account', await api(path + '/recovery', {}), revisit)),
      );
      bind(
        item,
        'revoke',
        current(async () => {
          if (confirm('Revoke access on every device?')) {
            await api(path + '/revoke', {});
            await people();
          }
        }),
      );
      await list($('.members', item), path + '/devices', await api(path + '/devices'), () => people());
    }
  }
}
