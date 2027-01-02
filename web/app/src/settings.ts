import type { UiSurfaceCapabilities } from '../../../packages/core/capabilities-contract.ts';
import { put, usualFormat, type Snapshot, type Account } from './storage';
import { Unavailable, api, lock, locked } from './network';
import { alertState, memberRole } from './rules';
import type { Host } from './arrivals';
import { canPromptInstall, openInstallPrompt } from './install';
import { known, learn, refreshAsking, refused, watchAsking } from './asking';
import {
  listOwnerCompanionFriends,
  setOwnerFriendGrant,
  setOwnerShareNewFriends,
  type FriendGrants,
} from './companion/api.ts';
import {
  $,
  action,
  bind,
  button,
  chooser,
  confirmed,
  copied,
  copy,
  esc,
  icon,
  label,
  link,
  list,
  notice,
  paint,
  row,
  sheetDialog,
  theme,
} from './ui';
type Device = { id: string; label: string; current?: boolean; kind?: string; last_seen_at?: number };
type Person = Pick<Account, 'role' | 'display_name'> & {
  id: string;
  invited_by: string;
  device_limit: number | null;
};
type Link = { url: string; qr_svg: string };
type RequestRow = { id: string; title: string; status: string; requestedBy: string };
const section = (title: string, body: string, extra = '') =>
  `<section class="part" ${extra}><h2 class="heading">${title}</h2><div class="card">${body}</div></section>`;
const READERS = 'E-readers &amp; apps';
const REQUESTS = { pending: 'Waiting', approved: 'Approved', declined: 'Declined', fulfilled: 'Added' };
const ALERTS = {
  'signed-out': 'Set a password and sign in to turn on notifications on this device.',
  unavailable: 'Notifications are not available in this browser.',
  blocked: 'Notifications are blocked in this browser.',
  on: 'Notifications are on.',
  off: 'Notifications are off.',
};
const day = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
/** Someone reading in a browser or from the Home Screen, not an app with a password of its own. */
const person = ({ kind = 'browser' }: Device) => ['browser', 'pwa'].includes(kind);
/** Which of these is still in use, for someone deciding what to take out. */
const used = (at?: number) =>
  at ? 'last used ' + day.format(-Math.floor(Math.max(0, Date.now() - at) / 86_400_000), 'day') : '';
/** The server says "Safari · iPhone". The machine comes first here, because that is what people look for. */
function machine(name: string, seen?: number) {
  const [browser, system] = name.split(' · ');
  const app = browser === 'App' ? 'Home Screen app' : browser;
  return {
    name: system ?? app,
    detail: [system && app, used(seen)].filter(Boolean).join(', '),
    mark: /iPhone|iPad|Android/.test(name) ? 'phone' : 'computer',
  };
}
/** A link that opens Readwan for one person, once. */
function linkDialog(title: string, words: string, result: Link, closed = () => {}) {
  if (locked) return;
  const share = !!navigator.share;
  const dialog = sheetDialog(
    title,
    `<img alt="Scan to open on another device"><p>${words}</p><div class="choices">${share ? button('share', 'Share link', 'button') : ''}${button('copy', 'Copy link', share ? 'button line' : 'button')}</div>`,
    closed,
  );
  dialog.classList.add('qr');
  $<HTMLImageElement>('img', dialog).src =
    'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(result.qr_svg);
  const control = $('[data-key=copy]', dialog);
  control.onclick = action(() => copied(control, result.url));
  bind(dialog, 'share', () =>
    navigator.share({ url: result.url }).catch((e: Error) => {
      // Closing the share sheet is an answer, not a failure.
      if (e.name !== 'AbortError') throw e;
    }),
  );
}
// Some browsers expose push support even when the system service never answers.
async function pushTimeout<T>(request: Promise<T>, ms = 1500): Promise<T> {
  let timer: number | undefined;
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(Error()), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Always says how things stand, and every tap changes the words or the state. */
function alerts(box: HTMLElement, device: string | null | undefined, key: string) {
  const words = $('p', box);
  const act = (name: string, text: string) =>
    $('.card', box).insertAdjacentHTML('beforeend', button(name, text, 'button line small'));
  const supported = 'PushManager' in window && 'Notification' in window && !!navigator.serviceWorker;
  let sub: PushSubscription | null = null;
  let permission: NotificationPermission = supported ? Notification.permission : 'default';
  const look = () => alertState(device, supported, permission, !!sub);
  const state = look();
  if (state === 'unavailable' && canPromptInstall()) {
    words.textContent = 'Add Readwan to your Home Screen to turn on notifications.';
    return;
  }
  words.textContent = ALERTS[state];
  if (state === 'signed-out' || state === 'unavailable') return;
  act('push', 'Turn on notifications');
  const push = $('button', box);
  const show = () => {
    words.textContent = ALERTS[look()];
    push.textContent = sub ? 'Turn off notifications' : 'Turn on notifications';
  };
  let attempt = 0;
  // WebKit can block synchronously inside getSubscription before returning a promise.
  // There cannot be an active subscription without permission.
  if (permission === 'granted') {
    void pushTimeout(
      navigator.serviceWorker.ready.then((worker) => worker.pushManager.getSubscription()),
    )
      .then((found) => {
        if (attempt || !push.isConnected) return;
        sub = found;
        show();
      })
      .catch(() => {});
  }
  /** Registers the worker again if that failed at the start. `ready` alone would wait forever. */
  async function manager() {
    await navigator.serviceWorker.register('/sw.js');
    const worker = await navigator.serviceWorker.ready;
    return worker.pushManager;
  }
  push.onclick = action(async () => {
    const mine = ++attempt;
    const current = () => mine === attempt && push.isConnected;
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
    if (!current()) return;
    words.textContent = 'Turning on notifications…';
    let pending: Promise<PushSubscription> | undefined;
    let subscription: PushSubscription;
    try {
      // On first use the worker installs its offline files before it becomes ready.
      const service = await pushTimeout(manager(), 3500);
      if (!current()) return;
      pending = service.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      subscription = await pushTimeout(pending);
      if (!current()) return;
    } catch {
      if (current()) words.textContent = ALERTS.unavailable;
      // A retry can return the very same endpoint. Never cancel a newer subscription.
      void pending
        ?.then(async (late) => {
          if (push.isConnected && (attempt === mine || (sub && sub.endpoint !== late.endpoint))) {
            await late.unsubscribe();
          }
        })
        .catch(() => {});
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
/** What each device or app needs, one thing at a time. The box is where the password appears. */
const PASSWORD = '<div id="credentials"></div>';
const GUIDES: Record<string, string[]> = {
  kindle: ['Open a book and tap its title.', 'Choose <strong>Send to Kindle</strong>.'],
  books: ['Open a book and tap its title.', 'Choose <strong>Open in Apple Books</strong>.'],
  koreader: [
    'Create a password for KOReader.' + PASSWORD,
    'In KOReader, open <strong>Progress sync</strong> and choose a custom server.',
    'Enter the address, username and password.',
  ],
  kobo: ['Create an address for your Kobo.' + PASSWORD, 'Use it as the server address on your Kobo.'],
  app: [
    'Create a password for the app.' + PASSWORD,
    'In the app, add a library. Look for <strong data-app-label>OPDS</strong>.',
    'Enter the address, username and password.',
  ],
};
export async function settings(
  root: HTMLElement,
  state: Snapshot | undefined,
  ui: UiSurfaceCapabilities,
  host?: Host,
  screen?: { from: string; back: () => void } | 'asking',
  onRescan?: () => Promise<void>,
) {
  const account = state?.account,
    owner = account?.role === 'owner',
    canManageRequests = owner || account?.role === 'admin',
    friends = state && ui.showFriendsAdmin;
  const canManage = friends && canManageRequests;
  const scroller = root.closest('.scroll');
  /** Every screen behind this one starts at its top, with the same way back above its name. */
  const refresh = () => settings(root, state, ui, host, undefined, onRescan);
  const open = (title: string, body: string, from = 'Account', back: () => unknown = refresh) => {
    root.className = 'account inner';
    root.innerHTML = `${button('back', icon('back') + from, 'return')}<h1 class="display">${title}</h1>${body}`;
    scroller?.scrollTo(0, 0);
    bind(root, 'back', () => {
      scroller?.scrollTo(0, 0);
      return back();
    });
  };
  if (typeof screen === 'object' && ui.showAcquire && host && account) {
    open('On the way &amp; tracked series', '<div id="requests"></div>', screen.from, screen.back);
    const box = $('#requests', root);
    const { requestsScreen } = await import('./arrivals');
    return requestsScreen(box, host, current);
  }
  const installable = canPromptInstall();
  const readers = [
    ui.showSendToKindle && 'Kindle',
    ui.showKoboSync && 'Kobo',
    'Apple Books',
    'KOReader',
    ui.showOpds && 'other apps',
  ]
    .filter(Boolean)
    .join(', ');
  const shelves =
    (ui.showCompanion ? link('asking', 'ask', 'Asking') : '') +
    (canManage ? link('friends', 'friends', 'Friends & invites') : '') +
    // Asking for a title in words is for a server that cannot look for it.
    (ui.showAcquire
      ? link('arrivals', 'request', 'On the way &amp; tracked series')
      : ui.showRequests
        ? link('requests', 'request', 'Requests')
        : '') +
    (owner ? link('scan', 'scan', 'Rescan library', '', false) : '');
  root.className = 'account';
  root.innerHTML = `<header class="part"><h1 class="display">${account ? 'Account' : 'Settings'}</h1>${
    account
      ? `<form class="nameplate"><label>Display name<input required name="name" maxlength="50" autocomplete="off" value="${label(account.display_name)}"></label><button class="button small" hidden>Save name</button></form>`
      : ''
  }</header>${
    account
      ? section(
          'Devices',
          list('', 'devices') +
            list(
              (friends
                ? link(
                    'pair',
                    'plus',
                    'Add a device',
                    'Open Readwan on another phone, tablet or computer',
                    false,
                  )
                : '') +
                (installable
                  ? link(
                      'install',
                      'add',
                      'Add to Home Screen',
                      'Read full screen and keep books offline',
                      false,
                    )
                  : ''),
            ),
        ) +
        section(
          READERS,
          list(link('connect', 'kindle', 'Connect an e-reader or app', readers)) + list('', 'grants'),
        ) +
        (shelves && section('Library', list(shelves)))
      : ''
  }${section(
    'Appearance',
    `<div class="swatches">${['paper', 'warm', 'sepia', 'oled-dark'].map((value, i) => `<button type="button" value="${value}" aria-pressed="${theme() === value}"><i data-theme="${value}">Aa</i>${['Paper', 'Warm', 'Sepia', 'Dark'][i]}</button>`).join('')}</div><ul class="rows"><li class="setting">${icon('reading')}<span><strong>New comics open as</strong><small>If the file does not say</small></span>${chooser(
      [
        ['comic', 'Comic'],
        ['manga', 'Manga'],
      ],
      usualFormat.get(),
      'Default for new comic files',
      'comics',
    )}</li></ul>`,
  )}${
    account
      ? (ui.showPushNotifications
          ? section('Notifications', `${icon('bell')}<p role="status"></p>`, 'id="alerts"')
          : '') +
        (friends || account.device_id
          ? section(
              'Sign-in',
              (friends ? list('', 'keys') : '') +
                (account.device_id ? list(link('logout', 'leave', 'Sign out', '', false)) : ''),
            )
          : '')
      : ''
  }`;
  root.querySelectorAll<HTMLButtonElement>('.swatches button').forEach(
    (el) =>
      (el.onclick = () => {
        paint(el.value);
        localStorage.setItem('readwan-theme', el.value);
        root.querySelectorAll('.swatches button').forEach((e) => (e.ariaPressed = String(e === el)));
      }),
  );
  const comics = $<HTMLSelectElement>('#comics', root);
  comics.onchange = () => usualFormat.set(comics.value);
  if (!account || !state) return;
  const form = $('form', root),
    name = $<HTMLInputElement>('input', form),
    save = $('button', form);
  name.oninput = () => (save.hidden = name.value.trim() === account.display_name);
  form.onsubmit = action(async () => {
    const display_name = name.value.trim();
    await api('account/name', { display_name });
    account.display_name = display_name;
    save.hidden = true;
    name.blur();
    notice('Name saved.');
  });
  bind(root, 'scan', async () => {
    const report = await api<{ imported?: unknown[]; quarantined?: unknown[] }>('owner/import-now', {});
    await onRescan?.();
    const added = report.imported?.length ?? 0;
    const failed = report.quarantined?.length ?? 0;
    notice(
      added
        ? `Library checked. Added ${added} ${added === 1 ? 'book' : 'books'}.`
        : failed
          ? `Library checked. ${failed} ${failed === 1 ? 'file' : 'files'} could not be imported.`
          : 'Library checked. Nothing new.',
    );
  });
  bind(root, 'logout', async () => {
    await api('account/logout', {});
    await lock();
  });
  bind(root, 'pair', async () =>
    linkDialog(
      'Add a device',
      'Scan this with the other device, or open the link there. It works once, for 10 minutes.',
      await api('account/add-device', {}),
    ),
  );
  bind(root, 'install', () => openInstallPrompt(ui.showPushNotifications));
  bind(root, 'connect', () => connect());
  bind(root, 'requests', requests);
  if (host) bind(root, 'arrivals', host.requests);
  bind(root, 'asking', () => asking());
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
  if (screen === 'asking' && ui.showCompanion) return asking();
  const answers = $('[data-key=asking] span', root);
  if (answers) void answering(answers);
  const waiting = $('[data-key=arrivals] span', root);
  if (waiting) void count(waiting);
  const devices = $('#devices', root),
    keys = $('#keys', root),
    grants = $('#grants', root),
    box = $('#alerts', root);
  // Not after the lists. A tap must not come before there is something to answer it.
  if (box) alerts(box, account.device_id, state.caps.webPushPublicKey!);
  /** What was added before, each with a way to take it out again. */
  function fill(el: HTMLElement, path: string, items: Device[], again: () => unknown = refresh) {
    const kind = path.split('/').pop();
    const shown = items.map((item) =>
      kind === 'grants' || !person(item)
        ? { name: item.label, detail: 'App password', mark: 'key' }
        : kind === 'passkeys'
          ? { name: 'Passkey', detail: item.label.split(' · ').reverse().join(', '), mark: 'key' }
          : machine(item.label, item.last_seen_at),
    );
    el.innerHTML = shown
      .map(({ mark, name, detail }, i) =>
        row(
          mark,
          name,
          detail,
          items[i].current ? '<b class="tag">This device</b>' : button('remove' + i, 'Remove'),
        ),
      )
      .join('');
    if (!items.length && kind === 'devices') {
      const empty =
        el === devices && owner && !friends && !account?.device_id
          ? 'No password is set, so devices are not listed.'
          : 'No signed-in devices.';
      el.innerHTML = `<li class="setting quiet">${empty}</li>`;
    }
    items.forEach((item, i) =>
      bind(el, 'remove' + i, async () => {
        const { name } = shown[i];
        const sure =
          kind === 'grants'
            ? confirmed(`Remove ${name}?`, 'It will need a new app password to connect again.', 'Remove')
            : kind === 'passkeys'
              ? confirmed('Remove this passkey?', 'It can no longer be used to sign in.', 'Remove')
              : confirmed(
                  `Remove ${name}?`,
                  'It is signed out, and books saved on it are cleared.',
                  'Remove',
                );
        if (!(await sure)) return;
        await current(async () => {
          await api(path + '/' + item.id, undefined, 'DELETE');
          await again();
        }, again)();
      }),
    );
  }
  // Each list is shown as it arrives. One that fails does not hold back the others.
  await Promise.all([
    api<{ devices: Device[] }>('account/devices').then((found) =>
      // Apps with a password of their own are listed with the e-readers.
      fill(
        devices,
        'account/devices',
        found.devices.filter(person).sort((a, b) => Number(b.current) - Number(a.current)),
      ),
    ),
    keys && api<Device[]>('account/passkeys').then((found) => fill(keys, 'account/passkeys', found)),
    api<Device[]>('account/grants').then((found) => fill(grants, 'account/grants', found)),
  ]);
  function connect(selected = '') {
    const choices = [
      ...(ui.showSendToKindle ? [['kindle', 'Kindle', 'Send a book or PDF']] : []),
      ...(ui.showKoboSync ? [['kobo', 'Kobo', 'Read your library and keep your place']] : []),
      ['books', 'Apple Books', 'Open a book or PDF'],
      ['koreader', 'KOReader', 'Keep your place on both'],
      ...(ui.showOpds ? [['app', 'Other apps', 'Browse and download your library']] : []),
    ];
    if (!selected) {
      open(
        READERS,
        `<div class="card">${list(choices.map(([key, text, use]) => link(key, key, text, use)).join(''))}</div>`,
      );
      for (const [key] of choices) bind(root, key, () => connect(key));
      return;
    }
    const name = choices.find((c) => c[0] === selected)![1];
    open(
      name,
      `<div class="card"><ol class="steps">${GUIDES[selected].map((step) => `<li><div>${step}</div></li>`).join('')}</ol></div>`,
      READERS,
      () => connect(),
    );
    const box = $('#credentials', root);
    if (!box) return;
    box.innerHTML = button('grant', 'Create app password', 'button small');
    bind(box, 'grant', async () => {
      const protocol = selected === 'app' ? 'opds' : selected;
      const { secret } = await api<{ secret: string }>('account/grants', {
        label: selected === 'app' ? 'Reading app' : name,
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
      box.insertAdjacentHTML('beforeend', '<p class="quiet">Copy it now. It is only shown once.</p>');
    });
  }
  /** Says beside its name what is on its way, for as long as that line is on screen. */
  async function count(line: HTMLElement) {
    const { summary } = await import('./arrivals');
    const say = () => {
      if (!line.isConnected) removeEventListener('arrivals', say);
      $('small', line)?.remove();
      const words = summary();
      if (words) line.insertAdjacentHTML('beforeend', `<small>${words}</small>`);
    };
    addEventListener('arrivals', say);
    say();
  }
  /** Asking, with its own screens. They are only needed by someone who opens them. */
  async function asking(at?: 'friends-model') {
    const { askingScreens } = await import('./companion-settings');
    const screens = await askingScreens(root, open, refresh, owner, canManage ? () => people() : undefined);
    if (at) await screens?.model('friends', 'Friends & invites', () => people());
    else screens?.first();
  }
  async function answering(line: HTMLElement) {
    const { askingNow } = await import('./companion-settings');
    const say = () => {
      $('small', line)?.remove();
      if (known.status) line.insertAdjacentHTML('beforeend', `<small>${esc(askingNow())}</small>`);
    };
    watchAsking(root, line, say);
    say();
  }
  async function requests() {
    const { requests: items } = await api<{ requests: RequestRow[] }>('requests');
    open(
      'Requests',
      `<form class="ask"><label>Title<input required maxlength="200" autocomplete="off"></label><button class="button">Ask for a title</button></form>${
        items.length
          ? `<div class="card">${list(
              items
                .map((r) =>
                  row(
                    '',
                    r.title,
                    canManageRequests ? 'Asked by ' + r.requestedBy : '',
                    canManageRequests
                      ? chooser(Object.entries(REQUESTS), r.status, 'Status')
                      : `<b class="tag">${REQUESTS[r.status as keyof typeof REQUESTS] ?? label(r.status)}</b>`,
                  ),
                )
                .join(''),
            )}</div>`
          : ''
      }`,
    );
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
  /** What everyone who asks through this library has in common. */
  function askers({ friendsModelSummary }: typeof import('./companion-settings')) {
    const shared = known.status?.ownerSharing;
    if (!shared) return '';
    return `<section id="askers"><div class="card"><header><h2 class="heading">Asking</h2></header>${list(
      link('friends-model', 'ask', 'Model for friends', esc(friendsModelSummary(shared))) +
        row(
          'friends',
          'Share with new friends',
          '',
          `<button type="button" class="switch" role="switch" aria-label="Share with new friends" aria-checked="${shared.shareWithNewFriends}" data-key="new-friends"></button>`,
        ),
    )}</div><p class="quiet hint">You see how many questions a friend asks, not what they say.</p></section>`;
  }
  const questions = (n: number) => (n === 1 ? '1 question' : `${n} questions`);
  type Grant = FriendGrants['friends'][number];
  const asker = ({ enabled, questionCount }: Grant) =>
    `<li class="setting">${icon('ask')}<span><strong>Asking</strong><small class="num">${questions(questionCount)}</small></span><button type="button" class="switch" role="switch" aria-label="Asking" aria-checked="${enabled}" data-key="asks"></button></li>`;
  // `seen` is the list being refreshed on its own. It is left alone once the owner has moved on.
  async function people(seen?: HTMLElement): Promise<void> {
    const [members, invites] = await Promise.all([
      api<Person[]>('owner/accounts'),
      api<Device[]>('owner/invites'),
    ]);
    const theirs = members.filter(
      (m) => m.role !== 'owner' && (owner || (m.role === 'friend' && m.invited_by === account?.account_id)),
    );
    const showSharing = owner && ui.showCompanion;
    const [held, grants, companion] = await Promise.all([
      Promise.all(theirs.map((m) => api<Device[]>('owner/accounts/' + m.id + '/devices'))),
      // Who may ask is for the owner alone.
      showSharing ? listOwnerCompanionFriends().catch(() => undefined) : undefined,
      showSharing ? import('./companion-settings') : undefined,
      showSharing ? refreshAsking().catch(() => {}) : undefined,
    ]);
    const sharing = grants && companion ? askers(companion) : '';
    if (locked || (seen && !settled(seen))) return;
    // A change to one friend leaves the list where it was.
    const top = $('#friends', root) ? scroller?.scrollTop : 0;
    open(
      'Friends & invites',
      `<form class="ask" novalidate><label>Friend’s name<input required maxlength="50" autocomplete="off"></label><button class="button">Create invite</button></form><div id="invites"></div>${sharing}<div id="friends"></div>`,
    );
    if (sharing && companion) {
      const section = $('#askers', root);
      const update = () => {
        const shared = known.status?.ownerSharing;
        if (!section.isConnected || !shared) return;
        $('[data-key=friends-model] small', section).textContent = companion.friendsModelSummary(shared);
        $('[data-key=new-friends]', section).ariaChecked = String(shared.shareWithNewFriends);
      };
      watchAsking(root, section, update);
      bind(root, 'friends-model', () => asking('friends-model'));
      bind(root, 'new-friends', async () => {
        const on = !known.status?.ownerSharing?.shareWithNewFriends;
        await learn({ status: await setOwnerShareNewFriends(on).catch(refused) });
      });
    }
    $('form', root).onsubmit = action(
      current(async () => {
        const input = $<HTMLInputElement>('form input', root),
          name = input.value.trim();
        if (!name) {
          notice('Enter a name to create an invite.');
          input.focus();
          return;
        }
        const result = await api<Link>('owner/invites', { label: name });
        await people();
        linkDialog(
          'Invite a friend',
          `Send this link to ${label(name)}. It works once, for 7 days.`,
          result,
          revisit,
        );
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
    if (invites.length)
      pending.innerHTML = `<div class="card">${list(
        invites
          .map((v, i) => row('account', v.label, 'Has not joined yet', button('cancel' + i, 'Cancel invite')))
          .join(''),
      )}</div>`;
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
    for (const [n, m] of theirs.entries()) {
      const path = 'owner/accounts/' + m.id;
      const item = document.createElement('section');
      item.className = 'card';
      shown.append(item);
      const limits = ['1', '2', '3', '4', '5'].map((v) => [v, v === '1' ? '1 device' : v + ' devices']);
      if (owner) limits.push(['unlimited', 'No limit']);
      const admin = m.role === 'admin';
      const grant = grants?.friends.find((one) => one.accountId === m.id);
      item.innerHTML = `<header><h2 class="heading">${label(m.display_name)}</h2></header>${list('')}<ul class="rows"><li class="setting">${icon('devices')}<span><strong>Device limit</strong></span>${
        !owner && m.device_limit === null
          ? 'No limit'
          : chooser(limits, String(m.device_limit ?? 'unlimited'), 'Device limit')
      }</li>${owner ? `<li class="setting">${icon('friends')}<span><strong>Admin</strong><small>Can invite friends and answer requests</small></span><button type="button" class="switch" role="switch" aria-label="Admin" aria-checked="${admin}" data-key="role"></button></li>` : ''}${grant ? asker(grant) : ''}</ul><footer>${owner ? button('recovery', 'Recovery link') : ''}${button('revoke', 'Revoke access')}</footer>`;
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
          await api(path + '/role', { role: admin ? 'friend' : 'admin' });
          await people();
        }),
      );
      bind(item, 'asks', async () => {
        const next = await setOwnerFriendGrant(m.id, !grant!.enabled).catch(refused);
        Object.assign(
          grant!,
          next.friends.find((one) => one.accountId === m.id),
        );
        $('[data-key=asks]', item).ariaChecked = String(grant!.enabled);
        $('[data-key=asks]', item).parentElement!.querySelector('small')!.textContent = questions(
          grant!.questionCount,
        );
      });
      bind(
        item,
        'recovery',
        current(async () =>
          linkDialog(
            'Recover account',
            `Send this link to ${label(m.display_name)} to make a new passkey. It works once, for a day.`,
            await api(path + '/recovery', {}),
            revisit,
          ),
        ),
      );
      bind(
        item,
        'revoke',
        current(async () => {
          if (
            await confirmed(
              `Revoke access for ${m.display_name}?`,
              'They are signed out on every device, and books saved there are cleared.',
              'Revoke access',
            )
          ) {
            await api(path + '/revoke', {});
            await people();
          }
        }),
      );
      fill($('.rows', item), path + '/devices', held[n], () => people());
    }
    if (top) scroller?.scrollTo(0, top);
  }
}
