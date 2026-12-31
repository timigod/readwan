// What was asked for and is on its way, and the series someone follows. Only loaded where the server
// can look for books.
import type { UiSurfaceCapabilities } from '../../../packages/core/capabilities-contract.ts';
import { Refused, api, locked, request } from './network';
import {
  FAMILIES,
  POLICIES,
  arrange,
  expected,
  onlyMoved,
  reasonOf,
  transferOf,
  unitName,
  type Arrival,
  type Family,
  type FollowPolicy,
} from './rules';
import { get, put, type Account, type Book } from './storage';
import {
  $,
  busy,
  button,
  chooser,
  confirmed,
  coverOf,
  deal,
  esc,
  label,
  meter,
  notice,
  type Card,
} from './ui';

/** What these screens need from the shelf around them. */
export type Host = {
  ui: UiSurfaceCapabilities;
  account: Account;
  book: (editionId: string) => Book | undefined;
  books: () => Book[];
  open: (book: Book) => unknown;
  find: (query?: string) => unknown;
  requests: () => unknown;
  /** The other copies that were found for a request. */
  releases: (request: Arrival) => unknown;
};
export type Follow = {
  id: string;
  workId: string;
  title: string;
  formatFamily: Family;
  policy: FollowPolicy;
  paused: boolean;
  workKey?: string | null;
  unitKind?: 'volume' | 'issue' | 'chapter' | null;
};
/** The language books are looked for and asked for in. The app speaks one. */
export const LANGUAGE = 'en';
/** An owner or admin answers requests. Everyone else waits for one of them. */
export const answers = ({ role }: Account) => role !== 'friend';

export let arrivals: Arrival[] = [];
/** Covers this device has seen in a catalogue, by title. What is on its way borrows them. */
let art: Record<string, string> = {};
const seen = get<Record<string, string>>('art')
  .then((kept) => (art = { ...kept, ...art }))
  .catch(() => {});
export function picture(workId?: string | null, url?: string | null) {
  if (!workId || !url || art[workId] === url) return;
  const rest = Object.entries(art).filter(([id]) => id !== workId);
  art = Object.fromEntries([...rest.slice(-199), [workId, url]]);
  void put('art', art).catch(() => {});
}
/** The cover a book was found under. It stands in until the book's own cover is here. */
export function standIn(editionId: string) {
  const r = arrivals.find((r) => r.editionId === editionId);
  return r && (art[r.workId] ?? r.coverUrl ?? undefined);
}
/** What this visit saw on its way. When one of them is ready, that is news. */
const awaited = new Set<string>();
let ready: Arrival[] = [];
/** What arrived since this was last asked. `here` says whether its book is on the shelf. */
export function landed(here: (r: Arrival) => boolean) {
  const found = ready.filter(here);
  ready = ready.filter((r) => !found.includes(r));
  return found;
}
/** Tells every list of requests what changed: that something moved on, or only how far it is. */
function take(next: Arrival[]) {
  for (const r of next) if (r.unitKind && r.unitStart != null && r.unitEnd != null)
    r.span = {kind:r.unitKind,start:r.unitStart,end:r.unitEnd};
  const before = arrivals;
  if (JSON.stringify(next) === JSON.stringify(before)) return;
  arrivals = next;
  for (const r of next)
    if ((r.stageCode ?? r.phase) !== 'ready') awaited.add(r.id);
    else if (awaited.delete(r.id)) ready.push(r);
  window.dispatchEvent(new Event(onlyMoved(before, next) ? 'transfer' : 'arrivals'));
}
let asked = 0;
let timer = 0;
let latest: Promise<void>;
/** What the server said by itself while it was being asked. That is newer than its answer. */
let heard = new Map<string, Arrival>();
/** Asks again, and tells every list of requests if something changed. */
export const look = () => (latest = ask());
async function ask(): Promise<void> {
  const token = ++asked,
    newer = (heard = new Map<string, Arrival>());
  const [{ requests }] = await Promise.all([api<{ requests: Arrival[] }>('acquire/requests'), seen]);
  // Whoever asked before has the newer answer too.
  if (token !== asked) return latest;
  const known = new Set(requests.map(({ id }) => id));
  take([
    ...[...newer.values()].filter(({ id }) => !known.has(id)),
    ...requests.map((r) => newer.get(r.id) ?? r),
  ]);
}

let stream: EventSource | undefined;
/** Whether the server tells what happens by itself. Until it does, it is asked. */
let live = false;
/** A server that does not know how is not asked to again for a while. */
let restAt = 0;
function hush() {
  stream?.close();
  stream = undefined;
  live = false;
}
function listen() {
  if (stream || Date.now() < restAt || typeof EventSource === 'undefined') return;
  const source = (stream = new EventSource('/api/acquire/requests/events'));
  const on = (name: string, fn: (data: { requests: Arrival[]; request: Arrival }) => void) =>
    source.addEventListener(name, (e) => {
      if (source === stream && !locked) fn(JSON.parse((e as MessageEvent).data));
    });
  on('snapshot', ({ requests }) => {
    if (!live) {
      live = true;
      later();
    }
    for (const r of requests) heard.set(r.id, r);
    take(requests);
  });
  on('update', ({ request }) => {
    heard.set(request.id, request);
    const at = arrivals.findIndex(({ id }) => id === request.id);
    take(at < 0 ? [request, ...arrivals] : arrivals.with(at, request));
  });
  source.onerror = () => {
    if (source !== stream) return;
    live = false;
    if (source.readyState === EventSource.CLOSED) {
      stream = undefined;
      restAt = Date.now() + 60_000;
    }
    // Asking also finds out whether this person was shut out.
    void watch();
  };
}
const idle = () => document.hidden || !!document.body.dataset.offline || !document.body.matches('.shell');
function later() {
  clearTimeout(timer);
  const { coming } = arrange(arrivals, Date.now());
  timer = setTimeout(watch, coming.length && !live ? 4_000 : 60_000) as unknown as number;
}
/** Keeps an eye on what is on its way for as long as someone is here to see it arrive. */
export async function watch() {
  clearTimeout(timer);
  if (locked) return hush();
  if (idle()) hush();
  else {
    listen();
    await look().catch(() => {});
  }
  if (locked) return hush();
  later();
}
addEventListener('locked', hush);
addEventListener('pagehide', hush);
document.addEventListener('visibilitychange', () => (document.hidden ? hush() : void watch()));

/** How far a request is: the words beside it, and a bar. Nothing once it is not on its way. */
export function progress(r: Arrival) {
  const moving = transferOf(r);
  return moving
    ? `<div class="transfer" data-transfer="${esc(r.id)}"><small class="num">${moving.detail}</small>${meter(moving.at, `${r.title}: ${moving.words}`)}</div>`
    : '';
}
/** Bars and covers fill where they stand. Nothing around them is drawn again. */
addEventListener('transfer', () => {
  document.querySelectorAll<HTMLElement>('[data-transfer]').forEach((el) => {
    const r = arrivals.find(({ id }) => id === el.dataset.transfer);
    const moving = r && transferOf(r);
    if (!moving) return;
    const bar = $('[role=progressbar]', el),
      far = el.querySelector('.veil b');
    if (far) far.textContent = percent(moving.at);
    $('small', el).textContent = far ? under(r) : moving.detail;
    if (moving.at === undefined) {
      bar.removeAttribute('aria-valuenow');
      bar.removeAttribute('style');
    } else {
      bar.ariaValueNow = String(moving.at);
      bar.style.setProperty('--at', String(moving.at / 100));
    }
  });
});
/** Which part it is, and how long it still takes. */
const under = (r: Arrival) => [about(r), transferOf(r)?.left].filter(Boolean).join(' · ');
const percent = (at?: number) => (at === undefined ? '' : at + '%');

const about = (r: Arrival) => (r.formatFamily === 'book' ? '' : unitName(r.span));
/**
 * Where a book will stand. Until it is here that is the cover a catalogue showed for it, or a small
 * cloth binding with its letter. Then it is the book's own cover.
 */
const place = (r: Arrival, book?: Book) =>
  book
    ? coverOf(book.format, book.title, book.cover ?? standIn(book.editionId), '', book.creator)
    : coverOf(
        r.formatFamily,
        r.title,
        art[r.workId] ?? r.coverUrl,
        `referrerpolicy="no-referrer" data-work="${esc(r.workId)}"`,
      );
/** A cover that does not arrive becomes cloth, and is not asked for again in this visit. */
export function mend(root: HTMLElement) {
  if (root.dataset.mended) return;
  root.dataset.mended = '1';
  root.addEventListener(
    'error',
    (e) => {
      const img = e.target as HTMLImageElement;
      const r = img.tagName === 'IMG' && arrivals.find((r) => r.workId === img.dataset.work);
      if (!r) return;
      delete art[r.workId];
      r.coverUrl = null;
      img.closest('.cover')!.outerHTML = coverOf(r.formatFamily, r.title);
    },
    true,
  );
}
/** A cover that comes in later finds its line by this. */
const of = (book?: Book) => (book ? ` data-edition="${esc(book.editionId)}"` : '');
const TONES: Record<string, string> = { ready: 'ready', needs_attention: 'stuck' };
const stage = (r: Arrival) =>
  `<b class="tag"${TONES[r.stageCode ?? r.phase ?? ''] ? ` data-tone="${TONES[r.stageCode ?? r.phase ?? '']}"` : ''}>${esc(r.stage)}</b>`;

/** Whether a request is this person's own. */
export const mine = (host: Host) => (r: Arrival) => !r.accountId || r.accountId === host.account.account_id;
/**
 * The place on the shelf of a book that is not here yet. Its cover takes on colour from the foot up
 * as the book comes in, and the card becomes the book when all of it is here.
 */
export function kept(r: Arrival, book?: Book): Card {
  const moving = transferOf(r);
  const veil = book
    ? ''
    : `<span class="veil" ${moving ? `role="progressbar" aria-label="${esc(`${r.title}: ${moving.words}`)}" aria-valuemin="0" aria-valuemax="100"${moving.at === undefined ? '' : ` aria-valuenow="${moving.at}" style="--at:${moving.at / 100}"`}` : ''}><b class="num">${percent(moving?.at)}</b></span>`;
  const why = book ? '' : reasonOf(r);
  const inside = `<span class="pile">${place(r, book)}${veil}</span><span class="cap"><strong>${label(r.title)}</strong><span>${esc(r.stage)}</span>${why ? `<small class="why">${label(why)}</small>` : ''}<small class="num">${under(r)}</small></span>`;
  return {
    key: 'r ' + r.id,
    html: book
      ? `<li${of(book)}><div>${inside}</div><button type="button" class="text-button" data-open="${esc(book.editionId)}">Read<span class="sr"> ${label(book.title)}</span></button></li>`
      : `<li class="arriving"${moving ? ` data-transfer="${esc(r.id)}"` : ''}><a href="#account" data-requests>${inside}</a></li>`,
  };
}
/** What this person waits for that has no book yet, in the order it is shown. */
export const awaiting = (host: Host) => expected(arrivals, host.account.account_id, () => true, Date.now());

const MOST = 12;
/** On the page where reading starts: what this person waits for. Nothing at all when that is nothing. */
export function comingShelf(root: HTMLElement, host: Host) {
  const items = expected(
    arrivals,
    host.account.account_id,
    (id) => !!host.book(id)?.progress,
    Date.now(),
  ).filter((r) => !r.editionId || host.book(r.editionId));
  root.hidden = !items.length;
  if (!root.firstChild)
    root.innerHTML = `<header><h2 class="heading">Requests</h2>${button('requests', 'See all', 'text-button')}</header><ul class="coming"></ul>`;
  $('[data-key=requests]', root).textContent = items.length > MOST ? `See all ${items.length}` : 'See all';
  deal(
    $('ul', root),
    items.slice(0, MOST).map((r) => kept(r, r.editionId ? host.book(r.editionId) : undefined)),
  );
  mend(root);
  root.onclick = (e) => {
    const control = (e.target as Element).closest<HTMLElement>('button, a');
    if (!control) return;
    e.preventDefault();
    if (control.dataset.open) void host.open(host.book(control.dataset.open)!);
    else void host.requests();
  };
}

/** One line for the account: whether someone waits for an answer, or what is on its way. */
export function summary() {
  const { asking, attention, coming } = arrange(arrivals, Date.now());
  return [
    asking.length && `${asking.length} waiting for your answer`,
    attention.length && `${attention.length} ${attention.length === 1 ? 'needs' : 'need'} attention`,
    coming.length && `${coming.length} on the way`,
  ].filter(Boolean).join(' · ');
}

/** How many are on their way for this person, for the mark on the library. */
export const comingCount = (host: Host) => arrange(arrivals.filter(mine(host)), Date.now()).coming.length;

/** All of a series at once is a lot to start with one tap. */
export const everything = () =>
  confirmed(
    'Get every release?',
    'Everything that is out and not in the library yet is added.',
    'Get every release',
  );
/**
 * Follows a series, or changes how. Following again also starts on what the new choice brings. A
 * change on its own leaves that until someone reads on, which is right while it is paused.
 */
export const follow = (
  what: Partial<Pick<Follow, 'workId' | 'workKey' | 'unitKind'>>,
  policy: FollowPolicy,
  known?: Follow,
) =>
  known?.paused
    ? api<Follow>('acquire/follows/' + known.id, { policy }, 'PATCH')
    : // The server names one setting twice in what it says, and takes it only once.
      api<Follow>('acquire/follows', {
        ...known,
        upgrade: undefined,
        ...what,
        policy,
        language: LANGUAGE,
      });

const LONG = 12;
export async function requestsScreen(
  root: HTMLElement,
  host: Host,
  draw: (body: string) => void,
  /** Settles what the server says when this person may no longer do something. */
  current: (fn: () => unknown, again: () => unknown) => () => Promise<void>,
) {
  const manager = answers(host.account);
  const names = new Map<string, string>();
  const [follows] = await Promise.all([
    api<{ follows: Follow[] }>('acquire/follows').then((r) => r.follows),
    look(),
    manager &&
      host.ui.showFriendsAdmin &&
      api<{ id: string; display_name: string }[]>('owner/accounts')
        .then((people) => people.forEach((p) => names.set(p.id, p.display_name)))
        .catch(() => {}),
  ]);
  draw('<div id="requests"></div>');
  const box = $('#requests', root);
  mend(box);
  const long = new Set<string>();
  const again = async () => {
    const [latest] = await Promise.all([api<{ follows: Follow[] }>('acquire/follows'), look()]);
    follows.splice(0, follows.length, ...latest.follows);
    fill();
  };
  function line(r: Arrival) {
    const who = mine(host)(r) ? '' : names.get(r.accountId!);
    const book = r.editionId ? host.book(r.editionId) : undefined;
    const controls = [
      r.canApprove && button('approve ' + r.id, 'Approve', 'button small'),
      r.canApprove && button('decline ' + r.id, 'Decline', 'button line small'),
      book && button('open ' + r.id, 'Open', 'button line small'),
      r.canRetry && button('retry ' + r.id, 'Try again', 'button line small'),
      r.canRetry &&
        !r.editionId &&
        manager &&
        button('pick ' + r.id, 'Pick another release', 'button line small'),
      r.canCancel && !r.canApprove && button('cancel ' + r.id, 'Cancel'),
    ].filter(Boolean);
    return `<li class="setting arrival"${of(book)}>${place(r, book)}<div><strong>${label(r.title)}</strong><small>${[about(r) || FAMILIES[r.formatFamily], who && 'Asked by ' + label(who)].filter(Boolean).join(' · ')}</small>${r.canApprove ? '' : stage(r) + (reasonOf(r) ? `<p class="why">${label(reasonOf(r))}</p>` : '') + progress(r)}</div>${controls.length ? `<div class="answers">${controls.join('')}</div>` : ''}</li>`;
  }
  const part = (title: string, items: string[], hint = '') => {
    if (!items.length) return '';
    const shown = long.has(title) ? items : items.slice(0, LONG);
    return `<section><h2 class="heading">${title}</h2>${hint ? `<p class="quiet hint">${hint}</p>` : ''}<div class="card"><ul class="rows">${shown.join('')}</ul>${shown.length < items.length ? `<footer>${button('all ' + title, `Show all ${items.length}`)}</footer>` : ''}</div></section>`;
  };
  function fill() {
    const { asking, attention, coming, earlier } = arrange(arrivals, Date.now());
    const held = (document.activeElement as HTMLElement | null)?.dataset.key;
    box.innerHTML =
      part('Waiting for your answer', asking.map(line), 'Books friends asked to add to this library.') +
        part('Needs attention', attention.map(line)) +
        part('On the way', coming.map(line), 'Books and issues Readwan is getting for you right now.') +
        part(
          'Tracked series',
          follows.map(
            (f, i) =>
              `<li class="setting arrival followed"><div><strong>${label(f.title)}</strong><small>${FAMILIES[f.formatFamily]}${f.paused ? ' · Paused' : ''}</small></div><div class="answers">${chooser(
                POLICIES.map(([key, , name]) => [key, name]),
                f.policy,
                `How to follow ${label(f.title)}`,
                'policy' + i,
              )}${button('pause ' + f.id, f.paused ? 'Resume' : 'Pause')}${button('stop ' + f.id, 'Stop following')}</div></li>`,
          ),
          'Ongoing series where Readwan automatically fetches the next volume or new releases.',
        ) +
        part('Earlier', earlier.map(line)) ||
      `<section class="empty"><h2 class="heading">Nothing on the way</h2><p>Books you add and series you track show here while Readwan gets them for your shelf.</p>${button('find', 'Find books', 'button')}</section>`;
    follows.forEach((f, i) => {
      const select = $<HTMLSelectElement>('#policy' + i, box);
      // Past the first dozen they are not drawn yet.
      if (select)
        select.onchange = () => {
          const policy = select.value as FollowPolicy;
          select.value = f.policy;
          void change(select, async () => {
            if (policy === 'all_released' && manager && !f.paused && !(await everything())) return;
            await follow({}, policy, f);
          });
        };
    });
    if (held) box.querySelector<HTMLElement>(`[data-key="${CSS.escape(held)}"]`)?.focus();
  }
  /** Runs one answer, then shows where everything stands now. */
  function change(control: HTMLElement, fn: () => Promise<unknown>) {
    const run = current(async () => {
      try {
        await fn();
      } catch (e) {
        if (!(e instanceof Refused)) throw e;
        notice(e.message);
      }
      await again();
    }, again);
    return busy(control, run);
  }
  box.onclick = (e) => {
    const control = (e.target as Element).closest<HTMLElement>('[data-key]');
    if (!control) return;
    const [verb, ...rest] = control.dataset.key!.split(' ');
    const id = rest.join(' ');
    const path = 'acquire/requests/' + id;
    if (verb === 'find') void host.find();
    else if (verb === 'pick') host.releases(arrivals.find((r) => r.id === id)!);
    else if (verb === 'all') {
      long.add(id);
      fill();
    } else if (verb === 'open') {
      const r = arrivals.find((r) => r.id === id);
      const book = r?.editionId && host.book(r.editionId);
      if (book) void host.open(book);
    } else if (verb === 'pause') {
      const { paused } = follows.find((f) => f.id === id)!;
      void change(control, () => api('acquire/follows/' + id, { paused: !paused }, 'PATCH'));
    } else if (verb === 'stop') void change(control, () => api('acquire/follows/' + id, undefined, 'DELETE'));
    else if (verb === 'cancel') void change(control, () => api(path, undefined, 'DELETE'));
    // Trying again is only accepted, with nothing to read in the reply.
    else void change(control, () => request(path + '/' + verb, { method: 'POST' }));
  };
  fill();
  const heard = () => {
    if (!box.isConnected) removeEventListener('arrivals', heard);
    // Not under someone's finger: a list that is open, or an answer on its way.
    else if (!box.querySelector('[aria-busy=true], select:focus')) fill();
  };
  addEventListener('arrivals', heard);
}
