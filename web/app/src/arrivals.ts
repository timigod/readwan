// What was asked for and is on its way, and the series someone follows. Only loaded where the server
// can look for books.
import type { UiSurfaceCapabilities } from '../../../packages/core/capabilities-contract.ts';
import { Refused, api, locked, request } from './network';
import {
  FAMILIES,
  POLICIES,
  arrange,
  expected,
  unitName,
  type Arrival,
  type Family,
  type FollowPolicy,
} from './rules';
import { get, put, type Account, type Book } from './storage';
import { $, busy, button, chooser, confirmed, coverOf, esc, label, notice } from './ui';

/** What these screens need from the shelf around them. */
export type Host = {
  ui: UiSurfaceCapabilities;
  account: Account;
  book: (editionId: string) => Book | undefined;
  books: () => Book[];
  open: (book: Book) => unknown;
  find: (query?: string) => unknown;
  requests: () => unknown;
};
export type Follow = {
  id: string;
  workId: string;
  title: string;
  formatFamily: Family;
  policy: FollowPolicy;
  paused: boolean;
};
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
let asked = 0;
let timer = 0;
let latest: Promise<void>;
/** Asks again, and tells every list of requests if something changed. */
export const look = () => (latest = ask());
async function ask(): Promise<void> {
  const token = ++asked;
  const [{ requests }] = await Promise.all([api<{ requests: Arrival[] }>('acquire/requests'), seen]);
  // Whoever asked before has the newer answer too.
  if (token !== asked) return latest;
  if (JSON.stringify(requests) === JSON.stringify(arrivals)) return;
  arrivals = requests;
  window.dispatchEvent(new Event('arrivals'));
}
/** Keeps an eye on what is on its way for as long as someone is here to see it arrive. */
export async function watch() {
  clearTimeout(timer);
  if (locked) return;
  const idle = document.hidden || document.body.dataset.offline || !document.body.matches('.shell');
  if (!idle) await look().catch(() => {});
  clearTimeout(timer);
  const { coming } = arrange(arrivals, Date.now());
  timer = setTimeout(watch, coming.length ? 5_000 : 60_000) as unknown as number;
}
document.addEventListener('visibilitychange', () => void (document.hidden || watch()));

const about = (r: Arrival) => (r.formatFamily === 'book' ? '' : unitName(r.span));
/**
 * Where a book will stand. Until it is here that is the cover a catalogue showed for it, or a small
 * cloth binding with its letter. Then it is the book's own cover.
 */
const place = (r: Arrival, book?: Book) =>
  book
    ? coverOf(book.format, book.title, book.cover)
    : coverOf(
        r.formatFamily,
        r.title,
        art[r.workId],
        `referrerpolicy="no-referrer" data-work="${esc(r.workId)}"`,
      );
/** A cover that does not arrive becomes cloth, and is not asked for again in this visit. */
function mend(root: HTMLElement) {
  root.addEventListener(
    'error',
    (e) => {
      const img = e.target as HTMLImageElement;
      const r = img.tagName === 'IMG' && arrivals.find((r) => r.workId === img.dataset.work);
      if (!r) return;
      delete art[r.workId];
      img.closest('.cover')!.outerHTML = coverOf(r.formatFamily, r.title);
    },
    true,
  );
}
/** A cover that comes in later finds its line by this. */
const of = (book?: Book) => (book ? ` data-edition="${esc(book.editionId)}"` : '');
const TONES: Record<string, string> = { 'Ready to read': 'ready', 'Needs attention': 'stuck' };
const stage = (r: Arrival) =>
  `<b class="tag"${TONES[r.stage] ? ` data-tone="${TONES[r.stage]}"` : ''}>${esc(r.stage)}</b>`;

const FEW = 4;
/** On the page where reading starts: what this person waits for. Nothing at all when that is nothing. */
export function comingShelf(root: HTMLElement, host: Host) {
  const items = expected(
    arrivals,
    host.account.account_id,
    (id) => !!host.book(id)?.progress,
    Date.now(),
  ).filter((r) => !r.editionId || host.book(r.editionId));
  root.hidden = !items.length;
  root.innerHTML = items.length
    ? `<header><h2 class="heading">On the way</h2>${button('requests', items.length > FEW ? `See all ${items.length}` : 'See all', 'text-button')}</header><ul class="coming">${items
        .slice(0, FEW)
        .map((r) => {
          const book = r.editionId ? host.book(r.editionId) : undefined;
          return `<li${of(book)}>${place(r, book)}<div><strong>${label(r.title)}</strong><p>${about(r) && `<span class="quiet num">${about(r)}</span>`}${stage(r)}</p></div>${book ? `<button type="button" class="button line small" data-open="${esc(book.editionId)}">Read<span class="sr"> ${label(book.title)}</span></button>` : ''}</li>`;
        })
        .join('')}</ul>`
    : '';
  if (!root.dataset.mended) mend(root);
  root.dataset.mended = '1';
  root.onclick = (e) => {
    const control = (e.target as Element).closest('button');
    if (control?.dataset.open) void host.open(host.book(control.dataset.open)!);
    else if (control) void host.requests();
  };
}

/** One line for the account: whether someone waits for an answer, or what is on its way. */
export function summary() {
  const { asking, coming } = arrange(arrivals, Date.now());
  if (asking.length) return `${asking.length} waiting for your answer`;
  return coming.length ? `${coming.length} on the way` : '';
}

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
export const follow = (workId: string, policy: FollowPolicy, known?: Follow) =>
  known?.paused
    ? api<Follow>('acquire/follows/' + known.id, { policy }, 'PATCH')
    : api<Follow>('acquire/follows', { ...known, workId, policy });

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
    const mine = !r.accountId || r.accountId === host.account.account_id;
    const who = mine ? '' : names.get(r.accountId!);
    const book = r.editionId ? host.book(r.editionId) : undefined;
    const controls = [
      r.canApprove && button('approve ' + r.id, 'Approve', 'button small'),
      r.canApprove && button('decline ' + r.id, 'Decline', 'button line small'),
      book && button('open ' + r.id, 'Open', 'button line small'),
      r.canRetry && button('retry ' + r.id, 'Try again', 'button line small'),
      r.canCancel && !r.canApprove && button('cancel ' + r.id, 'Cancel'),
    ].filter(Boolean);
    return `<li class="setting arrival"${of(book)}>${place(r, book)}<div><strong>${label(r.title)}</strong><small>${[about(r) || FAMILIES[r.formatFamily], who && 'Asked by ' + label(who)].filter(Boolean).join(' · ')}</small>${r.canApprove ? '' : stage(r)}</div>${controls.length ? `<div class="answers">${controls.join('')}</div>` : ''}</li>`;
  }
  const part = (title: string, items: string[]) => {
    if (!items.length) return '';
    const shown = long.has(title) ? items : items.slice(0, LONG);
    return `<section><h2 class="heading">${title}</h2><div class="card"><ul class="rows">${shown.join('')}</ul>${shown.length < items.length ? `<footer>${button('all ' + title, `Show all ${items.length}`)}</footer>` : ''}</div></section>`;
  };
  function fill() {
    const { asking, coming, earlier } = arrange(arrivals, Date.now());
    const held = (document.activeElement as HTMLElement | null)?.dataset.key;
    box.innerHTML =
      part('Waiting for your answer', asking.map(line)) +
        part('On the way', coming.map(line)) +
        part(
          'Following',
          follows.map(
            (f, i) =>
              `<li class="setting arrival followed"><div><strong>${label(f.title)}</strong><small>${FAMILIES[f.formatFamily]}${f.paused ? ' · Paused' : ''}</small></div><div class="answers">${chooser(
                POLICIES.map(([key, , name]) => [key, name]),
                f.policy,
                `How to follow ${label(f.title)}`,
                'policy' + i,
              )}${button('pause ' + f.id, f.paused ? 'Resume' : 'Pause')}${button('stop ' + f.id, 'Stop following')}</div></li>`,
          ),
        ) +
        part('Earlier', earlier.map(line)) ||
      `<section class="empty"><h2 class="heading">Nothing on the way</h2><p>What you ask for shows here until it is on your shelf.</p>${button('find', 'Find books', 'button')}</section>`;
    follows.forEach((f, i) => {
      const select = $<HTMLSelectElement>('#policy' + i, box);
      // Past the first dozen they are not drawn yet.
      if (select)
        select.onchange = () => {
          const policy = select.value as FollowPolicy;
          select.value = f.policy;
          void change(select, async () => {
            if (policy === 'all_released' && manager && !f.paused && !(await everything())) return;
            await follow(f.workId, policy, f);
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
