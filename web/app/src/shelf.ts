import { resolveUiSurfaceCapabilities } from '../../../packages/core/capabilities-contract.ts';
import { inferFormatFromPath } from '../../../packages/core/bake-contract.ts';
import {
  coverKey,
  coversOf,
  drop,
  fileFor,
  get,
  getBlob,
  put,
  putBlob,
  removeFile,
  saveFile,
  store,
  usualFormat,
  type Snapshot,
  type Book,
} from './storage';
import { GONE, Refused, Unavailable, api, download, locked, request, send, sync } from './network';
import {
  $,
  bind,
  busy,
  button,
  chooser,
  confirmed,
  coverOf,
  deal,
  edge,
  esc,
  icon,
  label,
  link as line,
  list as lines,
  maybe,
  meter,
  notice,
  recover,
  searchField,
  searching,
  sheetDialog,
  closeSheets,
  unsay,
  UNSAVED,
} from './ui';
import { isEpub, statedIn } from './archive';
import { geometry } from './visual';
import { detailsOf } from './details';
import {
  SORTS,
  STATUSES,
  bookDetails,
  cardProgress,
  following,
  hasStatus,
  isStrip,
  namedFile,
  ownTitle,
  pictureFormat,
  placeOf,
  releaseState,
  readState,
  readingNow,
  sortStacks,
  apart,
  inPlace,
  stackCount,
  stackLine,
  stacked,
  tierWords,
  unitName,
  upNext,
  type Arrival,
  type Release,
  type SortKey,
  type Stack,
  type StatusKey,
} from './rules';
import { settings } from './settings';
import { reader } from './reader';
import { pdfAsset, pdfFile, pdfViewer, pdfWorker, prepare, unloadSignal } from './runtime';
import { ensureEnglishPack, holdDictionary } from './dictionary/index.ts';
import { home as dictionaryAccount, startAsking } from './asking';
import type { Host } from './arrivals';

export const names = { epub: 'Book', pdf: 'PDF', manga: 'Manga', comic: 'Comic', webtoon: 'Webtoon' };
/** What the reader is told about the shelf it was opened from. */
type ReaderExtra = {
  origin: string;
  next?: { editionId: string; title: string };
  /** The part after this one, when it is out but not here, and what asks for it. */
  nextUnowned?: { label: string; action?: string };
  onRequestNext?: () => Promise<void>;
  onComplete?: (editionId: string) => void;
  onPageCount?: (
    editionId: string,
    totalPages: number,
    page?: number,
    position?: string,
    screens?: unknown,
  ) => void;
  onManage?: (b: Book) => void;
};
const read = reader as (...args: [...Parameters<typeof reader>, ReaderExtra?]) => ReturnType<typeof reader>;
type Status = StatusKey;
const FORMATS = [
  ['all', 'All'],
  ['book', 'Books'],
  ['manga', 'Manga'],
  ['webtoon', 'Webtoons'],
  ['comic', 'Comics'],
];
const picker = (shared: boolean, look = 'button line small') =>
  `<label class="${look}" title="Stays private on this device.${shared ? ' Never uploaded to the shared library.' : ''}">${icon('file')}<span>Open<span class="long"> on this device</span></span><input type="file" class="sr" multiple accept=".zip,.cbz,.cbr,.epub,.pdf"></label>`;
/** A choice that is one small button on a phone, and says what is chosen where there is room. */
const pick = (key: string, mark: string, name: string, options: string[][], value: string, usual: string) =>
  `<span class="sift" ${value === usual ? '' : 'data-on'}>${icon(mark)}<b aria-hidden="true" data-name="${options.find(([id]) => id === value)?.[1]}"></b><select data-pick="${key}" aria-label="${name}">${options.map(([id, text]) => `<option value="${id}" ${id === value ? 'selected' : ''}>${text}</option>`).join('')}</select></span>`;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** What one part is called beside the others of its series. */
const partName = (b: Book) =>
  b.unitLabel ||
  (b.seriesOrdinal
    ? unitName({
        kind: b.unitKind ?? (b.format === 'comic' ? 'issue' : b.format === 'webtoon' ? 'chapter' : 'volume'),
        start: b.seriesOrdinal,
        end: b.seriesOrdinal,
      })
    : b.title);
const megabytes = (bytes: number) => `${Math.max(1, Math.round(bytes / 1_048_576))} MB`;

export async function shelf(state: Snapshot | undefined, demo: boolean, offline: boolean) {
  const ui = resolveUiSurfaceCapabilities(state?.caps ?? null);
  const originals: Book[] = demo
    ? await (await fetch('/assets/demo/books.json')).json()
    : (state?.items ?? []);
  const local = (await get<Book[]>('local')) ?? [];
  // Added when the name of the file was all there was to go by.
  for (const b of local)
    if (b.described === undefined) Object.assign(b, namedFile(b.title), { described: false });
  const books = [...local, ...originals];
  const keep = () =>
    put(
      'local',
      // The address of a cover ends with this visit. The cover itself is kept beside the book.
      local.filter((b) => b.storage !== 'memory').map((b) => ({ ...b, cover: undefined })),
    );
  void startAsking(state, ui.showCompanion).catch(() => {});
  /** What this device knows about a book that the server does not. */
  const recall = async (b: Book) => {
    const [saved, storedPages] = await Promise.all([
      get<Partial<Book>>('saved:' + b.editionId),
      get<number | { total?: number; page?: number; at?: string }>('pages:' + b.editionId),
    ]);
    const pageInfo =
      typeof storedPages === 'number'
        ? { bookPages: storedPages }
        : storedPages && typeof storedPages === 'object'
          ? {
              ...(storedPages.total ? { bookPages: storedPages.total } : {}),
              ...(storedPages.page ? { bookPage: storedPages.page } : {}),
              ...(storedPages.at ? { bookPageAt: storedPages.at } : {}),
            }
          : undefined;
    return Object.assign(b, saved, pageInfo);
  };
  await Promise.all(books.map(recall));
  if (locked) return;
  const tabNames = {
    reading: 'Reading',
    library: 'Library',
    find: 'Find',
    account: state ? 'Account' : 'Settings',
  };
  type Tab = keyof typeof tabNames;
  const tabOf = (id: string): Tab => Object.hasOwn(tabNames, id) ? (id as Tab) : 'reading';
  let tab: Tab = 'reading',
    filter = 'all',
    query = '',
    sort: SortKey = SORTS.find(([key]) => key === localStorage.getItem('readwan-sort'))?.[0] ?? 'recent',
    status: Status = 'all',
    /** How many books this person keeps off their shelf, as the server counts them. */
    hiddenCount = state?.hiddenCount ?? 0,
    /** What to look for when the page to find books opens. */
    wanted: string | undefined,
    dispose: (() => Promise<void>) | undefined;
  /** Where the page stood when a book was opened. It stands there again after the book is closed. */
  let spot: { tab: Tab; top: number } | undefined;
  let generation = 0;
  let shared: typeof import('./arrivals') | undefined;
  const urls = new Set<string>();
  const release = () => {
    for (const url of urls) URL.revokeObjectURL(url);
    urls.clear();
  };
  const byId = (id?: string) => books.find((b) => b.editionId === id);
  const disconnected = () => offline || !navigator.onLine || !!document.body.dataset.offline;
  const away = (b: Book) => disconnected() && !b.storage && !b.file;
  const connect = 'Connect to open this book.';
  const at = (b: Book) => (b.progress?.completed ? 1 : (b.progress?.resumeLocator.fraction ?? 0));
  const onShelf = () => books.filter((b) => !b.hidden);
  const piles = () => stacked(onShelf(), state?.stacks);
  const connected = () => !!state && !demo && !offline;
  const manages = (b: Book) => connected() && !b.local && state!.account.role !== 'friend';
  const cover = (b: Book) =>
    coverOf(b.format, b.title, b.cover ?? shared?.standIn(b.editionId), '', b.creator);
  const link = (b: Book) =>
    `href="#read" data-book="${esc(b.editionId)}"`;
  const searches = () => ui.showDiscover && !!state && !offline;
  const comes = () => ui.showAcquire && searches();
  // Fetched once a server says it can look for books. No other shelf needs any of it.
  const wait = async () => (shared = await import('./arrivals'));
  const host: Host | undefined = state && {
    ui,
    account: state.account,
    books: () => books,
    book: byId,
    open: (b) => open(b),
    find(words) {
      wanted = words;
      return show('find');
    },
    async requests() {
      await closeSheets();
      history.pushState({ fromTab: tab }, '', '#arrivals');
      return show(tab, 'arrivals');
    },
    releases: (r) => releases(r, byId(r.editionId ?? undefined)),
  };

  /** Copies being saved for reading offline, and how much of each is here. */
  const saving = new Map<string, number>();
  const savingWords = (b: Book) => `Saving ${Math.floor((saving.get(b.editionId) ?? 0) * 100)}%`;
  const caption = (name: string, progress: string) =>
    (name && `<span class="format">${name}</span>`) +
    (progress && `<span class="num progress">${progress}</span>`);
  /** What stands under a title: what it is, and how far someone is. */
  function detail(b: Book, kind = names[b.format]) {
    if (saving.has(b.editionId))
      return `<span class="num" data-saving="${esc(b.editionId)}">${savingWords(b)}</span>`;
    if (away(b)) return 'Not saved';
    const saved = b.storage && b.storage !== 'memory' ? icon('saved') : '';
    return caption(kind, cardProgress(b)) + saved;
  }
  const more = (key: string, name: string) =>
    `<button type="button" class="icon-button manage" data-manage="${esc(key)}" aria-label="Manage ${label(name)}">${icon('more')}</button>`;
  /** Titles break after a slash, so a long one never runs out of its column. */
  const broken = (title: string) => label(title).replace(/&#38;|&#47;|[/_]/g, '$&<wbr>');
  const single = (b: Book) =>
    `<li class="${away(b) ? 'away' : ''}"><a ${link(b)}><span class="pile">${cover(b)}</span><span class="cap"><strong>${broken(b.title)}</strong><span class="book-detail">${detail(b)}</span></span></a>${b.hidden ? `<button type="button" class="text-button again" data-show="${esc(b.editionId)}">Show again<span class="sr"> ${label(b.title)}</span></button>` : more(b.editionId, b.title)}</li>`;
  /** A series: its cover goes on with the part someone is in, and its name opens all of them. */
  const fits = (b: Book) =>
    (filter === 'all' || filter === (b.formatFamily ?? (['epub', 'pdf'].includes(b.format) ? 'book' : b.format))) &&
    (status === 'hidden' || hasStatus(b, status));
  function pile(stack: Stack<Book>) {
    const { books, title, key } = stack;
    if (books.length < 2) return single(books[0]);
    const parts = books.filter(fits);
    const line = status === 'saved'
      ? `${parts.length} of ${books.length} saved`
      : stackLine(parts, (b) => label(partName(b)), caption);
    const next = upNext(parts),
      front = next ?? parts[0],
      unread = parts.filter((b) => readState(b) === 'unread').length;
    const far = next && at(next) ? `<span class="under" style="--at:${at(next)}"></span>` : '';
    const inside = `${cover(front)}${unread ? `<b class="count num" title="${unread} unread">${unread}<span class="sr"> unread</span></b>` : ''}${far}`;
    const all = `href="#series" data-stack="${esc(key)}"`;
    const goes = next && !away(next);
    return `<li class="stack ${parts.every(away) ? 'away' : ''}"><a class="pile" ${goes ? `${link(front)} aria-label="${readState(front) === 'reading' ? 'Continue' : 'Read'} ${label(title)}, ${label(partName(front))}${unread ? `, ${unread} unread` : ''}"` : `${all} data-edition="${esc(front.editionId)}" aria-label="${label(title)}"`}>${inside}</a><a class="cap" ${all}><strong>${broken(title)}</strong><span class="num book-detail">${line}</span></a><button type="button" class="icon-button manage" data-stack="${esc(key)}" aria-label="Manage ${label(title)}">${icon('more')}</button></li>`;
  }
  /** Books that came in while this screen was open. They stay where their place was held. */
  const came = new Set<string>();
  function fill() {
    const box = maybe('#shelf');
    if (!box) return;
    const words = query.toLowerCase().trim();
    const says = (title: string, by?: string | null) =>
      (title + ' ' + (by ?? '')).toLowerCase().includes(words);
    const whole =
      status === 'hidden'
        ? books
            .filter((b) => b.hidden)
            .map((b) => ({ key: 'book ' + b.editionId, title: b.title, creator: b.creator, books: [b] }))
        : piles();
    const found = whole.flatMap((stack) => {
      const parts = stack.books.filter(fits);
      if (!parts.length || says(stack.title, stack.creator)) return parts.length ? [stack] : [];
      // One volume someone asked for by its own name stands alone.
      return parts
        .filter((b) => says(b.title, b.creator))
        .map((b) => ({ key: 'book ' + b.editionId, title: b.title, creator: b.creator, books: [b] }));
    });
    // The hidden ones come when they are asked for.
    if (status === 'hidden' && books.filter((b) => b.hidden).length < hiddenCount) void bringHidden();
    const chosen = filter !== 'all' || status !== 'all';
    // What is on its way has its place here already, in front.
    const asked = comes() ? (shared?.arrivals ?? []) : [];
    for (const el of box.querySelectorAll<HTMLElement>('.arriving')) {
      const r = asked.find(({ id }) => 'r ' + id === el.dataset.card);
      if (r?.editionId && byId(r.editionId)) came.add(r.editionId);
    }
    const places =
      tab === 'library' && status === 'all' && shared && comes()
        ? shared.waitingCards(host!, (r) => (filter === 'all' || filter === r.formatFamily) && says(r.title))
        : [];
    let list = box.querySelector<HTMLElement>('.shelf');
    const stood = [...(list?.children ?? [])].map((li) => (li as HTMLElement).dataset.card);
    const [fresh, others] = apart(sortStacks(found, sort), came);
    const card = (stack: Stack<Book>) => {
      const r = asked.find((r) => stack.books.some((b) => b.editionId === r.editionId));
      return { key: stack.key, html: pile(stack), from: r && 'r ' + r.id };
    };
    const cards = [...inPlace([...places, ...fresh.map(card)], stood), ...others.map(card)];
    if (!cards.length)
      box.innerHTML = `<p class="empty">${words ? 'No matching titles.' : 'Nothing here.'}${chosen ? ` ${button('everything', 'Show all', 'text-button')}` : ''}</p>`;
    else {
      if (!list) box.innerHTML = '<ul class="shelf"></ul>';
      list ??= $('.shelf', box);
      while (list.nextSibling) list.nextSibling.remove();
      deal(list, cards);
    }
    if (words && found.length < 3 && searches())
      box.insertAdjacentHTML(
        'beforeend',
        `<p class="elsewhere"><span>Not on your shelf?</span> ${button('elsewhere', `Search the catalogue for “${label(query.trim())}”`, 'text-button')}</p>`,
      );
  }
  /** What someone is reading now, and what to go on with after it. */
  function home() {
    const stacks = piles(),
      shown = onShelf();
    const now = readingNow(shown, (b) => following(b, stacks));
    const touched = (b: Book) => b.progress?.updatedAt ?? 0;
    const others = shown
      .filter((b) => !now.includes(b) && readState(b) !== 'finished')
      .sort((a, b) => touched(b) - touched(a) || (b.addedAt ?? 0) - (a.addedAt ?? 0));
    const first = now.find((b) => !away(b)) ?? others.find((b) => !away(b)) ?? shown.find((b) => !away(b));
    if (!first) return { title: 'Nothing saved', html: '<section class="now"></section>' };
    const begun = !!touched(first);
    // What is open already, then what follows in the series, then what came in last.
    const after = following(first, stacks);
    const rest = [
      ...new Set([
        ...[...now, ...others.filter(touched)],
        ...(after && readState(after) !== 'finished' ? [after] : []),
        ...others,
      ]),
    ]
      .filter((b) => b !== first)
      .slice(0, 6);
    return {
      title:
        readState(first) === 'reading' || begun
          ? 'Currently reading'
          : now.includes(first)
            ? 'Read next'
            : 'Start reading',
      html: `<section class="now"><article class="hero"><a ${link(first)} tabindex="-1" aria-hidden="true">${cover(first)}</a><div><h2 class="title"><a ${link(first)}>${label(first.title)}</a></h2><p class="quiet by">${label(first.creator)}</p></div><div class="place">${edge(at(first), false)}<div class="row"><p class="far num">${placeOf(first)}<span class="quiet"> · ${names[first.format]}</span></p><a ${link(first)} class="button small">${begun ? 'Continue' : 'Read'}</a></div></div></article>${
        rest.length
          ? `<div class="before"><h2 class="heading">Up next</h2><ul class="also">${rest.map((b) => `<li class="${away(b) ? 'away' : ''}"><a ${link(b)}>${cover(b)}<span><strong>${label(b.title)}</strong>${touched(b) ? edge(at(b), false) : ''}<span class="quiet num">${away(b) ? 'Needs a connection' : [touched(b) ? placeOf(b) : label(b.creator), names[b.format]].filter(Boolean).join(' · ')}</span></span></a></li>`).join('')}</ul></div>`
          : ''
      }</section>`,
    };
  }

  /** Every place a book stands shows the cover it has now. */
  function paintCover(b: Book) {
    const id = CSS.escape(b.editionId);
    document.querySelectorAll(`[data-book="${id}"] .cover, [data-edition="${id}"] .cover`).forEach((el) => {
      const img = el.querySelector('img');
      if (!b.cover || img?.getAttribute('src') !== b.cover) recover(el, cover(b));
    });
  }
  /** Whether these bytes are a picture. What is not one is never shown and never kept. */
  async function picture(blob: Blob) {
    const url = URL.createObjectURL(blob),
      img = new Image();
    img.src = url;
    const fine = await img.decode().then(
      () => img.naturalWidth > 1,
      () => false,
    );
    if (fine && !locked) {
      urls.add(url);
      return url;
    }
    URL.revokeObjectURL(url);
  }
  function wear(b: Book, url: string) {
    const old = b.cover;
    b.cover = url;
    paintCover(b);
    // Whatever still shows the old one has let go of it by then.
    if (old && urls.delete(old)) setTimeout(() => URL.revokeObjectURL(old), 1000);
  }
  /** Which cover each book wears, by the name it is kept under. */
  const worn = new Map<string, string>();
  const fetching = new Map<string, Promise<void>>();
  const leaving = () => locked || unloadSignal().aborted;
  /**
   * Brings the cover of a book to every place it stands. The work belongs to the book and not to
   * the screen that asked, so turning to another screen never loses it.
   */
  function loadCover(b: Book) {
    const key = coverKey(b);
    if (!b.hasCover || worn.get(b.editionId) === key) return Promise.resolve();
    const under = fetching.get(key);
    if (under) return under;
    const run = bringCover(b, key)
      .catch(() => {})
      .finally(() => fetching.delete(key));
    fetching.set(key, run);
    return run;
  }
  async function bringCover(b: Book, key: string) {
    const kept = await getBlob(key).catch(() => undefined);
    if (leaving()) return;
    const held = kept && (await picture(kept));
    if (leaving()) return;
    if (held) {
      worn.set(b.editionId, key);
      return wear(b, held);
    }
    if (kept) await drop(key);
    if (b.local || leaving()) return;
    // The cover from before stays on until the new one is here.
    for (const old of b.cover ? [] : await coversOf(b.editionId)) {
      if (leaving()) return;
      const before = await getBlob(old),
        url = before && (await picture(before));
      if (leaving()) return;
      if (url) {
        wear(b, url);
        break;
      }
    }
    if (offline || leaving()) return;
    const path = `editions/${b.editionId}/cover${b.coverRevision ? '?v=' + b.coverRevision : ''}`;
    for (const again of [true, false]) {
      if (leaving()) return;
      try {
        const blob = await (await request(path, { signal: unloadSignal() })).blob();
        if (leaving()) return;
        const url = await picture(blob);
        if (leaving()) return;
        if (!url) throw Error();
        worn.set(b.editionId, key);
        wear(b, url);
        await putBlob(key, blob).catch(() => {});
        for (const old of await coversOf(b.editionId)) if (old !== key) await drop(old);
        return;
      } catch (e) {
        if (leaving() || !again || e instanceof Unavailable) return;
        await pause(900);
      }
    }
  }
  /** What is on screen first, a few at a time. */
  function loadCovers() {
    const queue = [...books];
    for (let i = 0; i < 4; i++)
      void (async () => {
        while (queue.length && !locked) await loadCover(queue.shift()!);
      })();
  }
  let describing = Promise.resolve();
  /**
   * Reads titles and covers out of the files on this device, one file at a time and once each. The
   * book is on the shelf, and open, before this begins.
   */
  function describe() {
    describing = describing.then(async () => {
      for (const b of local.filter((b) => !b.described))
        if (!leaving() && local.includes(b)) await describeOne(b).catch(() => {});
    });
  }
  async function describeOne(b: Book) {
    // Without what it takes to read a PDF, this waits for the next visit.
    if (b.format === 'pdf') await prepare('pdf');
    // An empty result is conclusive. A failed read stays pending for the next visit.
    const found = await detailsOf(b, await fileFor(b));
    if (leaving() || !local.includes(b)) return;
    const key = coverKey(b);
    if (found.cover) {
      const url = await picture(found.cover);
      if (leaving()) return;
      if (url) {
        worn.set(b.editionId, key);
        wear(b, url);
        if (b.storage !== 'memory')
          b.hasCover = await putBlob(key, found.cover).then(
            () => true,
            () => false,
          );
      }
    }
    // It can be removed while its cover is being written.
    if (!local.includes(b)) return drop(key);
    Object.assign(b, bookDetails(b, found.title, found.creator), { described: true });
    b.pageCount ||= found.pageCount ?? 0;
    await keep();
    if (locked) return;
    if (reading() && history.state.editionId === b.editionId) {
      const title = maybe('.hud .title strong');
      if (title) title.textContent = b.title;
    }
    redraw();
  }
  /** The same shelf again, after a book on it changed. */
  function redraw() {
    const now = maybe('.now');
    if (now) {
      const { title, html } = home();
      const next = document.createElement('div');
      next.innerHTML = html;
      // The same book keeps its cover, so nothing blinks when only a number changed.
      for (const el of next.querySelectorAll<HTMLElement>('[data-book] > .cover')) {
        const id = CSS.escape((el.parentElement as HTMLElement).dataset.book!);
        const old = now.querySelector(`[data-book="${id}"] > .cover`);
        if (old?.innerHTML === el.innerHTML) el.replaceWith(old);
      }
      now.replaceWith(next.firstElementChild!);
      $('.masthead h1').textContent = title;
    }
    fill();
  }
  /**
   * Brings this shelf in step with the server. A book that was here stays the same book, with its
   * cover and its place, whatever else changed about it.
   */
  async function refresh() {
    const reply = await api<{ items: Book[]; stacks?: Snapshot['stacks']; hiddenCount?: number }>(
      'library?group=series',
    );
    if (locked) return;
    const { items } = reply;
    state!.stacks = reply.stacks;
    hiddenCount = state!.hiddenCount = reply.hiddenCount ?? 0;
    // As the server sent it. What this visit adds to a book stays out of what is kept.
    await put('server', { ...state, items });
    const first = !books.length;
    const fresh: Book[] = [];
    for (const item of items) {
      const here = originals.find((b) => b.editionId === item.editionId);
      if (here) Object.assign(here, item, { progress: here.progress ?? item.progress });
      else fresh.push(item);
    }
    // The server leaves hidden books out of its list. One that was shown here stays while there are any.
    for (const gone of originals.filter(
      (b) => !(b.hidden && hiddenCount) && !items.some((item) => item.editionId === b.editionId),
    ))
      forget(gone);
    await Promise.all(fresh.map(recall));
    originals.push(...fresh);
    books.push(...fresh);
    if (first && books.length && document.body.matches('.shell') && tab !== 'account' && tab !== 'find')
      await show();
    else {
      controls();
      redraw();
    }
    loadCovers();
    // Now there is a book to open wherever its request is shown.
    if (fresh.length) window.dispatchEvent(new Event('arrivals'));
  }
  let hiding: Promise<void> | undefined;
  /** Fetches the books this person hid, which the shelf is not told about. */
  function bringHidden() {
    if (hiding || !connected()) return;
    hiding = (async () => {
      const { items } = await api<{ items: Book[] }>('library?status=hidden');
      if (locked) return;
      const fresh: Book[] = [];
      for (const item of items) {
        const here = byId(item.editionId);
        if (here) here.hidden = true;
        else fresh.push({ ...item, hidden: true });
      }
      await Promise.all(fresh.map(recall));
      originals.push(...fresh);
      books.push(...fresh);
      hiddenCount = items.length;
      if (!hiddenCount && status === 'hidden') status = 'all';
      controls();
      redraw();
      loadCovers();
    })()
      .catch(() => {
        if (locked || status !== 'hidden') return;
        status = 'all';
        controls();
        fill();
        notice('Could not load your hidden books. Try again.');
      })
      .finally(() => (hiding = undefined));
  }
  let bringing = Promise.resolve();
  const bring = () => (bringing = bringing.then(refresh).catch(() => {}));
  /** Takes a book off this shelf at once. */
  function forget(b: Book) {
    for (const all of [local, originals, books]) if (all.includes(b)) all.splice(all.indexOf(b), 1);
    worn.delete(b.editionId);
  }
  /** Everything this device kept of a book that is gone. */
  async function sweep(b: Book) {
    if (b.storage)
      await removeFile(
        b,
        books.filter((other) => other !== b),
      ).catch(() => {});
    for (const key of ['saved:' + b.editionId, 'pages:' + b.editionId, ...(await coversOf(b.editionId))])
      await drop(key);
  }
  /** The number on the library: what is on its way to it. */
  function badge() {
    const mark = maybe('nav .badge');
    if (!mark || !shared || !host) return;
    const count = comes() ? shared.comingCount(host) : 0;
    mark.hidden = !count;
    mark.innerHTML = `${count}<span class="sr"> on the way</span>`;
  }
  function coming() {
    const box = maybe('#coming');
    if (box && shared) shared.comingShelf(box, host!);
    else if (tab === 'library' && shared) {
      const list = maybe('#shelf');
      if (list) shared.bindWaiting(list, host!);
      fill();
    }
    badge();
  }
  async function arrived() {
    const { arrivals, landed, mine } = await wait();
    if (arrivals.some((r) => r.editionId && !byId(r.editionId))) await bring();
    if (locked) return;
    coming();
    if (!document.body.matches('.shell')) return;
    const came = landed((r) => !!r.editionId && !!byId(r.editionId)).filter(mine(host!));
    if (!came.length) return;
    const b = byId(came[0].editionId!)!;
    if (came.length > 1)
      notice(`${came.length} new on your shelf.`, { name: 'See them', run: () => leaveFor('library') });
    else notice(`${b.title} is on your shelf.`, { name: 'Read', run: () => leaveFor(b) });
  }
  /** Goes somewhere from a message, past any sheet that is open. */
  function leaveFor(to: Book | Tab) {
    document.querySelectorAll<HTMLDialogElement>('dialog[open]').forEach((el) => el.close());
    if (typeof to !== 'string') return open(to);
    return show(to);
  }

  /**
   * When a book was last read, here or anywhere. One put back to its beginning from the shelf keeps
   * that moment below zero, and is not being read until someone opens it after that.
   */
  const lastRead = (here: number, anywhere: number) =>
    here < 0 ? (anywhere > 60_000 - here ? anywhere : 0) : Math.max(here, anywhere);
  /** Reads back where someone is in every book, as this device knows it. */
  async function places() {
    const snapshot = await store.snapshot();
    await Promise.all(
      books.map(async (b) => {
        const progress = snapshot['progress:' + b.editionId];
        if (progress && 'resumeLocator' in progress)
          b.progress = {
            resumeLocator: progress.resumeLocator,
            completed: progress.completed,
            updatedAt: lastRead((await get<number>('time:' + b.editionId)) ?? 0, b.progress?.updatedAt ?? 0),
          };
      }),
    );
  }
  /** Finished, or not begun. The server is told by name, and what was done offline is sent later. */
  async function mark(list: Book[], completed: boolean) {
    for (const b of list) {
      const told =
        connected() &&
        !b.local &&
        (await api(`editions/${b.editionId}/completion`, {
          completed,
          ...(!completed && { resetProgress: true }),
        }).then(
          () => true,
          (e) => {
            if (e instanceof Refused || locked) throw e;
            return false;
          },
        ));
      if (!told)
        await store.recordProgress(
          b.editionId,
          completed
            ? { canonical: b.progress?.resumeLocator.canonical ?? '', fraction: 1 }
            : { canonical: '', fraction: 0 },
          completed ? { kind: 'explicit_resume', completed } : { kind: 'restart' },
        );
      // What was put back to its beginning from here is not being read.
      await put('time:' + b.editionId, completed ? Date.now() : -Date.now());
    }
    if (connected()) await sync(true).catch(() => {});
    else send();
    await places();
    redraw();
  }
  async function hide(b: Book, hidden: boolean) {
    await api(`editions/${b.editionId}/hide`, { hidden });
    if (!!b.hidden !== hidden) hiddenCount = Math.max(0, hiddenCount + (hidden ? 1 : -1));
    b.hidden = hidden;
    if (!hiddenCount && status === 'hidden') status = 'all';
    state!.hiddenCount = hiddenCount;
    await put('server', { ...state, items: originals.map(({ cover, storage, manifest, ...item }) => item) });
    await afterwards(b);
    if (hidden)
      notice('Hidden from your shelf.', { name: 'Undo', run: () => hide(b, false).catch(() => notice()) });
    else notice(`${b.title} is back on your shelf.`);
  }
  /** Shows the shelf as it is now. From inside the book that left it, that means going back to it. */
  async function afterwards(b: Book, gone = b.hidden) {
    if (reading()) {
      if (gone) await back();
    } else if (books.length) {
      controls();
      redraw();
    } else await show();
  }
  async function saveOffline(b: Book) {
    if (saving.has(b.editionId) || b.storage) return;
    saving.set(b.editionId, 0);
    redraw();
    try {
      const blob = await download(`editions/${b.editionId}/file`, b.byteLength, (part) => {
        const before = savingWords(b);
        saving.set(b.editionId, part);
        const now = savingWords(b);
        if (now !== before)
          document
            .querySelectorAll(`[data-saving="${CSS.escape(b.editionId)}"]`)
            .forEach((el) => (el.textContent = now));
      });
      const { storage } = await saveFile(blob, b.contentHash);
      if (storage !== 'memory') {
        // Saved means it opens without a connection, and that takes more than the file.
        await prepare(b.format);
        if (b.format === 'epub' || b.format === 'pdf')
          await ensureEnglishPack(dictionaryAccount(b)).catch(() => {});
        b.manifest ??= await api<Book['manifest']>(`editions/${b.editionId}/manifest`);
        await put('saved:' + b.editionId, { storage, manifest: b.manifest, contentHash: b.contentHash });
        await navigator.storage?.persist?.().catch(() => false);
      }
      if (locked) return;
      b.storage = storage;
      notice(storage === 'memory' ? UNSAVED : `${b.title} is saved offline.`);
    } catch (e) {
      if (!locked) notice(e instanceof Unavailable ? GONE : 'This could not be saved. Try again.');
    } finally {
      saving.delete(b.editionId);
      if (!locked) redraw();
    }
  }
  /** Asks first, unless it is one tap to have it back. */
  async function remove(b: Book) {
    const rest = books.filter((other) => other.editionId !== b.editionId);
    const inside = reading();
    if (b.local) {
      const sure = await confirmed(
        b.title,
        'This deletes Readwan’s copy, not your original file. Add it again and your place and notes come back.',
        'Remove from device',
      );
      if (!sure) return;
      await leave();
      await removeFile(b, rest);
      const here = byId(b.editionId);
      if (here) forget(here);
      await keep();
      for (const key of await coversOf(b.editionId)) await drop(key);
      if (inside) return back();
      return afterwards(b);
    }
    if (offline) {
      const sure = await confirmed(
        b.title,
        'You are offline. Without this copy, the book opens again once you are connected.',
        'Remove offline copy',
      );
      if (!sure) return;
    }
    // The open book is being read from that copy. It opens again from the server at the same place.
    if (inside) await leave();
    await removeFile(b, rest);
    await drop('saved:' + b.editionId);
    b.storage = undefined;
    const here = byId(b.editionId);
    if (here) here.storage = undefined;
    if (inside) await (offline ? back() : open(b));
    else redraw();
    notice('Offline copy removed.');
  }

  /** Everything that can be done with one book, from its card or from inside it. */
  function manage(b: Book) {
    const done = readState(b) === 'finished',
      saved = !!b.storage && b.storage !== 'memory',
      inside = reading();
    const mark_ = (key: string, name: string, words = '', go = false) => {
      const marks: Record<string, string> = {
        open: 'reading',
        finish: 'done',
        unread: 'unread',
        save: 'saved',
        unsave: 'remove',
        hide: 'hide',
        show: 'show',
        remove: 'remove',
        edit: 'note',
        replace: 'swap',
        pick: 'books',
        delete: 'remove',
      };
      return line(key, marks[key], name, words, go);
    };
    const mine = [
      !inside && !away(b) && mark_('open', readState(b) === 'reading' ? 'Continue' : 'Open'),
      !done && mark_('finish', 'Mark as finished'),
      (done || readState(b) === 'reading') && mark_('unread', 'Mark as unread'),
      !b.local &&
        !b.file &&
        (saved
          ? mark_('unsave', 'Remove offline copy')
          : connected() &&
            !saving.has(b.editionId) &&
            mark_('save', 'Save offline', b.byteLength ? megabytes(b.byteLength) : '')),
      connected() &&
        !b.local &&
        (b.hidden ? mark_('show', 'Show on my shelf') : mark_('hide', 'Hide from my shelf')),
      b.local && mark_('remove', 'Remove from device'),
    ].filter(Boolean);
    const asked = shared?.arrivals.find((r) => r.editionId === b.editionId);
    const everyone = manages(b)
      ? [
          mark_('edit', 'Edit info &amp; cover', '', true),
          mark_('replace', 'Replace copy', 'Looks for a better one. This one stays until it is here.'),
          asked && ui.showAcquire && mark_('pick', 'Pick another release', '', true),
          mark_('delete', 'Delete from library', 'For everyone who reads here'),
        ].filter(Boolean)
      : [];
    const quality = manages(b) && tierWords(b.qualityTier);
    const dialog = sheetDialog(
      b.title,
      `<div class="about-book" data-edition="${esc(b.editionId)}">${cover(b)}<div>${b.creator ? `<p class="by">${label(b.creator)}</p>` : ''}<p class="quiet num">${[names[b.format], placeOf(b)].join(' · ')}</p>${quality ? `<p class="quiet">${quality} copy</p>` : ''}</div></div><div class="card">${lines(mine.join(''))}</div>${everyone.length ? `<h3 class="quiet group-name">For the whole library</h3><div class="card">${lines(everyone.join(''))}</div>` : ''}`,
    );
    dialog.classList.add('managed');
    void loadCover(b);
    /** Closes the sheet and does it. What the server says about it is said where someone looks. */
    const on = (key: string, fn: () => unknown, stay = false) =>
      bind(dialog, key, async () => {
        if (!stay) dialog.close();
        await attempt(fn);
      });
    on('open', () => open(b));
    on('finish', async () => {
      await mark([b], true);
      const next = following(b, piles());
      notice(
        'Marked as finished.',
        next && !inside && !away(next)
          ? { name: `Read ${partName(next)}`, run: () => open(next) }
          : !inside && missing(b)
            ? { name: `Get ${missing(b)!.label}`, run: () => attempt(() => getNext(b)) }
            : undefined,
      );
    });
    on('unread', async () => {
      await mark([b], false);
      notice('Marked as unread.');
    });
    on('save', () => saveOffline(b));
    on('unsave', () => remove(b));
    on('remove', () => remove(b));
    on('hide', () => hide(b, true));
    on('show', () => hide(b, false));
    on('edit', () => edit(b));
    on('pick', () => releases(asked!, b));
    on('replace', async () => {
      if (
        !(await confirmed(
          'Replace this copy?',
          `Readwan looks for another copy of ${b.title}. You can keep reading this one until then.`,
          'Find another copy',
        ))
      )
        return;
      const told = await unchanged(() =>
        api(`owner/editions/${b.editionId}/replace`, {
          reason: 'replaced by hand',
          blacklistCurrent: true,
          ...expecting(b),
        }),
      );
      if (!told) return;
      notice('Looking for another copy.');
      if (ui.showAcquire) await (await wait()).watch();
    });
    on('delete', async () => {
      if (
        !(await confirmed(
          b.title,
          'This deletes the book for everyone who reads here, with its file. Following a series does not bring it back.',
          'Delete from library',
        ))
      )
        return;
      const { expectedRevision } = expecting(b);
      const about = expectedRevision === undefined ? '' : '?expected_revision=' + expectedRevision;
      if (!(await unchanged(() => api(`owner/editions/${b.editionId}${about}`, undefined, 'DELETE')))) return;
      await gone([b]);
      notice('Deleted from the library.');
    });
  }
  /** Which version of a book someone was looking at. The server refuses a change to any other. */
  const expecting = ({ manifestRevision, coverRevision }: Book) => ({
    expectedRevision: manifestRevision ?? coverRevision,
  });
  /** Changes a book, unless someone else did first. Then the shelf shows what holds now. */
  async function unchanged(fn: () => Promise<unknown>) {
    try {
      await fn();
      return true;
    } catch (e) {
      if (!(e instanceof Refused) || e.status !== 409) throw e;
      await bring();
      notice('This book changed elsewhere. Reloaded the latest.');
      return false;
    }
  }
  /** Runs something from a sheet. A refusal comes in words, everything else is said plainly. */
  async function attempt(fn: () => unknown) {
    try {
      await fn();
    } catch (e) {
      if (locked) return;
      notice(
        e instanceof Refused
          ? e.message
          : e instanceof Unavailable
            ? 'You can no longer do this here.'
            : undefined,
      );
    }
  }
  /** Deleted books leave the shelf now. The server is asked what else changed afterwards. */
  async function gone(list: Book[]) {
    const inside = reading() && list.some((b) => b.editionId === history.state.editionId);
    if (inside) await leave();
    for (const b of list) {
      const here = byId(b.editionId) ?? b;
      forget(here);
      await sweep(here);
    }
    if (inside) await back();
    else if (books.length) redraw();
    else await show();
    window.dispatchEvent(new Event('library-changed'));
    void bring();
  }
  function edit(b: Book) {
    const field = (name: string, text: string, value: unknown, attributes = '') =>
      `<label><span>${text}</span><input name="${name}" value="${esc(value)}" autocomplete="off" ${attributes}></label>`;
    const dialog = sheetDialog(
      'Edit info & cover',
      `<form class="edit">${field('title', 'Title', b.title, 'required maxlength="400"')}${field('creator', 'Author', b.creator, 'maxlength="400"')}<div class="pair">${field('series', 'Series', b.seriesTitle ?? b.series, 'maxlength="400"')}${field('seriesOrdinal', 'Number', b.seriesOrdinal, 'inputmode="decimal" pattern="[0-9]*[.]?[0-9]*"')}</div>${
        b.format === 'epub' || b.format === 'pdf'
          ? ''
          : `<label><span>Pages turn</span>${chooser(
              [
                ['ltr', 'Left to right'],
                ['rtl', 'Right to left'],
              ],
              b.defaultDirection === 'rtl' ? 'rtl' : 'ltr',
              'Pages turn',
              'direction',
            )}</label>`
      }<label class="tick"><input type="checkbox" name="refetchCover"><span>Look for a better cover</span></label><p class="refusal" role="status"></p><div class="choices"><button class="button">Save</button></div></form>`,
    );
    const form = $<HTMLFormElement>('form', dialog);
    form.onsubmit = (e) => {
      e.preventDefault();
      void busy($('.choices button', form), async () => {
        const data = new FormData(form),
          text = (name: string) => String(data.get(name) ?? '').trim();
        const number = text('seriesOrdinal');
        const direction = dialog.querySelector<HTMLSelectElement>('#direction')?.value;
        const change = Object.fromEntries(
          [
            ['title', text('title'), b.title],
            ['creator', text('creator'), b.creator ?? ''],
            ['series', text('series'), b.seriesTitle ?? b.series ?? ''],
            ['seriesOrdinal', number ? Number(number) : null, b.seriesOrdinal ?? null],
            ['direction', direction ?? b.defaultDirection, b.defaultDirection],
            ['refetchCover', data.has('refetchCover'), false],
          ]
            .filter(([, now, before]) => now !== before)
            .map(([name, now]) => [name, now]),
        );
        if (Object.keys(change).length) {
          try {
            const body = { ...change, ...expecting(b) };
            if (!(await unchanged(() => api('owner/editions/' + b.editionId, body, 'PATCH')))) {
              dialog.close();
              return;
            }
          } catch (e) {
            if (!(e instanceof Refused)) throw e;
            $('.refusal', form).textContent = e.message;
            return;
          }
          await bring();
          if (reading()) {
            const title = maybe('.hud .title strong');
            if (title) title.textContent = byId(b.editionId)?.title ?? b.title;
          }
          notice('Saved.');
        }
        dialog.close();
      });
    };
  }
  type Candidate = Release & {
    candidateId: string;
    title: string;
    language?: string | null;
    bytes?: number | null;
    tier: string;
    qualityTier?: string;
  };
  /** The other copies that were found of one book, best first. */
  function releases(asked: Arrival, b?: Book) {
    const dialog = sheetDialog(
      'Pick another release',
      '<div id="copies"><div class="card waiting" aria-hidden="true"><i></i><i></i><i></i></div><p class="sr" role="status">Loading</p></div>',
    );
    const box = $('#copies', dialog);
    const draw = async (said = '') => {
      const { revision, candidates } = await api<{ revision: number; candidates: Candidate[] }>(
        `acquire/requests/${asked.id}/candidates`,
      );
      box.innerHTML =
        `<p class="refusal" role="status">${esc(said)}</p>` +
        (candidates.length
          ? `<div class="card"><ul class="rows">${candidates
              .map((one, i) => {
                const { state, why } = releaseState(one);
                const about = [
                  tierWords(one.qualityTier ?? one.tier) && `${tierWords(one.qualityTier ?? one.tier)} (${label(one.tier)})`,
                  one.bytes && megabytes(one.bytes),
                  label(one.language),
                ].filter(Boolean);
                const control =
                  state === 'current'
                    ? '<b class="tag">This copy</b>'
                    : state === 'open'
                      ? `<button type="button" class="button line small" value="${i}">Get<span class="sr"> ${label(one.title)}</span></button>`
                      : '';
                return `<li class="setting" data-state="${state}"><span><strong>${label(one.title.replace(/[._]+/g, ' '))}</strong><small class="num">${about.join(' · ')}</small>${why && `<small class="why">${label(why)}</small>`}</span>${control}</li>`;
              })
              .join('')}</ul></div>`
          : '<p>No other copies were found.</p>');
      box.querySelectorAll<HTMLButtonElement>('.setting button').forEach((el) => {
        el.onclick = () =>
          void busy(el, async () => {
            try {
              const { candidateId } = candidates[+el.value];
              await api(`acquire/requests/${asked.id}/grab`, { candidateId, revision });
            } catch (e) {
              if (!(e instanceof Refused)) throw e;
              // The list was out of date. This is the one that holds now.
              return draw(e.status === 409 ? 'This list changed. Here is the latest.' : e.message);
            }
            dialog.close();
            notice(b ? 'Getting that copy. You can keep reading this one.' : 'Getting that copy.');
            await (await wait()).watch();
          });
      });
    };
    void draw().catch((e) => {
      if (box.isConnected)
        box.innerHTML = `<p role="status">${esc(e instanceof Refused ? e.message : 'Could not load the other copies.')}</p>`;
    });
  }

  /** Every part of a series that is here, in order, and what can be done with all of them. */
  function series(key: string) {
    const found = () => piles().find((stack) => stack.key === key);
    const dialog = sheetDialog(found()!.title, '<div id="series"></div>');
    dialog.classList.add('work', 'series');
    const box = $('#series', dialog);
    let showAll = false;
    function draw() {
      const stack = found();
      if (!stack) return dialog.close();
      const { books, creator, seriesId } = stack;
      const matching = books.filter(fits);
      const parts = showAll ? books : matching;
      if (!parts.length) return dialog.close();
      const next = upNext(parts),
        from = next ? parts.indexOf(next) : parts.length;
      const missed = parts.slice(0, from).filter((b) => readState(b) !== 'finished');
      const unsaved =
        connected() &&
        parts.slice(Math.min(from, parts.length - 1)).find((b) => !b.local && !b.file && !b.storage);
      const unread = parts.filter((b) => readState(b) !== 'finished').length;
      const front = next ?? parts[0];
      const last = parts.at(-1)!,
        beyond = last === books.at(-1) && missing(last);
      box.innerHTML = `<div class="bookplate"><div data-edition="${esc(front.editionId)}">${cover(front)}</div><div class="facts">${creator ? `<p class="by">${label(creator)}</p>` : ''}<p class="quiet num">${parts.length} on your shelf<br>${unread ? `${unread} to read` : 'All finished'}</p>${next && !away(next) ? `<div class="act">${button('next', `${readState(next) === 'reading' ? 'Continue' : 'Read'} ${label(partName(next))}`, 'button')}</div>` : ''}</div></div>
<div class="offers">${matching.length < books.length ? button('all-parts', showAll ? 'Show matching' : 'Show all ' + books.length, 'button line small') : ''}${missed.length ? button('missed', 'Mark previous read', 'button line small') : ''}${unsaved && !saving.has(unsaved.editionId) ? button('save', `Save ${label(partName(unsaved))} offline`, 'button line small') : ''}${beyond ? button('get', `${state!.account.role === 'friend' ? 'Request' : 'Get'} ${label(beyond.label)}`, 'button line small') : ''}</div>
<div class="card"><ul class="rows">${parts
        .map((b) => {
          const name = partName(b);
          return `<li class="part-row ${away(b) ? 'away' : ''}"><a ${link(b)} class="setting">${cover(b)}<span><strong>${label(name)}</strong><small>${[name === b.title ? '' : label(ownTitle(b, stack.title)), detail(b, '' as string)].filter(Boolean).join(' · ')}</small></span></a>${more(b.editionId, b.title)}</li>`;
        })
        .join(
          '',
        )}</ul></div>${seriesId && manages(front) ? `<footer>${button('remove', 'Remove series', 'text-button')}</footer>` : ''}`;
      bind(box, 'next', () => {
        dialog.close();
        return open(next!);
      });
      bind(box, 'all-parts', () => {
        showAll = !showAll;
        draw();
      });
      bind(box, 'missed', () => attempt(() => mark(missed, true).then(draw)));
      bind(box, 'get', () => getNext(last).then(draw));
      bind(box, 'save', () => {
        void saveOffline(unsaved as Book).then(() => box.isConnected && draw());
        draw();
      });
      bind(box, 'remove', () => attempt(() => removeSeries(stack, () => dialog.close())));
      parts.forEach((b) => void loadCover(b));
    }
    box.onclick = (e) => {
      const target = e.target as Element,
        row = target.closest<HTMLElement>('[data-book]'),
        control = target.closest<HTMLElement>('[data-manage]');
      if (row) {
        e.preventDefault();
        dialog.close();
        void open(byId(row.dataset.book)!);
      } else if (control) {
        dialog.close();
        manage(byId(control.dataset.manage)!);
      }
    };
    draw();
  }
  async function removeSeries({ title, books: parts, seriesId }: Stack<Book>, close: () => void) {
    const path = 'owner/series/' + encodeURIComponent(seriesId!);
    // What the server would delete, which can be more than this person sees here.
    const { revision, titles, memberCount } = await api<{
      revision: number;
      titles?: string[];
      memberCount?: number;
    }>(path + '?preview=true', undefined, 'DELETE');
    const count = memberCount ?? titles?.length ?? parts.length;
    const sure = await confirmed(
      count > 1 ? `Remove all ${stackCount(parts, count)} of ${title}?` : `Remove ${title}?`,
      'This removes the series from everyone’s library and deletes the files from the server.',
      'Remove series',
    );
    if (!sure) return;
    await api(path, { revision }, 'DELETE');
    close();
    await gone(parts);
    notice('Removed from the library.');
  }

  /** The part after this one, when it is out, not here, and this person can ask for it. */
  const missing = (b: Book) => (comes() && !b.local && !following(b, piles()) && b.nextUnowned) || undefined;
  /** Asks for the next part of a series. It comes to the shelf while someone reads on. */
  async function getNext(b: Book) {
    const wanted = missing(b);
    if (!wanted) return;
    await api('acquire/requests', { ...wanted, language: (await wait()).LANGUAGE });
    b.nextUnowned = null;
    notice(
      state!.account.role === 'friend' ? `${wanted.label} is requested.` : `${wanted.label} is on the way.`,
    );
    void wait()
      .then(({ watch }) => watch())
      .catch(() => {});
  }

  async function leave() {
    const previous = dispose;
    dispose = undefined;
    if (previous) await previous();
  }
  /** Sort and status, beside the field that looks through the shelf. */
  function controls() {
    const box = maybe('#picks');
    if (!box) return;
    const statuses = STATUSES.filter(([key]) => key !== 'hidden' || hiddenCount || status === 'hidden');
    box.innerHTML =
      pick('sort', 'sort', 'Sort by', SORTS, sort, 'recent') +
      pick('status', 'filter', 'Show', statuses, status, 'all');
  }
  async function show(next: Tab = tab, screen?: 'arrivals' | 'asking') {
    const token = ++generation;
    came.clear();
    await leave();
    if (locked || token !== generation) return;
    tab = next;
    if (tab === 'find' && !searches()) tab = 'library';
    if (screen !== 'arrivals') history.replaceState(null, '', '#' + tab);
    const library = !screen && tab === 'library',
      looking = !screen && tab === 'find';
    // Read before anything is drawn, so the page is whole the first time it is seen.
    if (tab !== 'account' && books.length) await places();
    if (locked || token !== generation) return;
    // Someone who hid every book still has a library to look through.
    const some = onShelf().length > 0 || (library && hiddenCount > 0);
    const front = tab === 'reading' && some ? home() : undefined;
    const title = looking ? 'Find' : library ? 'Library' : some ? front?.title : 'Your shelf is empty';
    const tabs = (Object.keys(tabNames) as Tab[]).filter((id) => id !== 'find' || searches());
    document.body.className = 'shell';
    document.body.innerHTML = `<main class="scroll"><div class="wrap"><header class="masthead">${screen || tab === 'account' ? '' : `<h1 class="${looking ? 'sr' : 'display'}">${title}</h1>`}${offline ? `<span class="stamp">${icon('offline')}Offline</span>` : ''}<div class="tools">${library && some ? picker(!!state) : ''}</div></header><div id="view"></div></div></main>
 <nav aria-label="Main"><a class="wordmark" href="#reading">Readwan</a>${tabs.map((id) => `<a class="tab" href="#${id}" ${tab === id ? 'aria-current="page"' : ''}>${icon(id === 'find' ? 'search' : id === 'account' && !state ? 'settings' : id)}<span>${tabNames[id]}</span>${id === 'library' ? '<b class="badge num" hidden></b>' : ''}</a>`).join('')}</nav>`;
    picks(document.body);
    $('nav').onclick = (e) => {
      const a = (e.target as Element).closest('a');
      if (a) {
        e.preventDefault();
        query = '';
        filter = 'all';
        status = 'all';
        spot = undefined;
        if (a.hash !== location.hash) history.pushState(null, '', a.hash);
        void show(a.hash.slice(1) as Tab);
      }
    };
    badge();
    // Every visit to a screen asks again, and looking goes on from there.
    if (ui.showAcquire && state)
      void wait()
        .then(({ watch }) => watch())
        .catch(() => {});
    const view = $('#view');
    if (screen || tab === 'account') {
      const destination = screen === 'arrivals'
        ? { from: tabNames[tab], back: () => history.back() }
        : screen;
      await settings(view, offline ? undefined : state, ui, host, destination, bring).catch(() => {
        if (!locked && view.isConnected) notice('Could not load everything here.');
      });
      return;
    }
    /** Puts the page back where it stood when the book was opened. */
    const settle = () => {
      if (spot?.tab === tab) $('.scroll').scrollTop = spot.top;
      spot = undefined;
    };
    if (looking) {
      view.innerHTML = '<div id="find"></div>';
      const { find } = await import('./discover').catch(() => ({ find: undefined }));
      if (token !== generation || locked) return;
      if (!find) {
        wanted = undefined;
        notice('Could not open this. Check your connection and try again.');
        return show('library');
      }
      find($('#find'), host!, wanted);
      wanted = undefined;
      return settle();
    }
    const arrivingHere = comes() ? '<section id="coming" hidden></section>' : '';
    if (!some) {
      const looks = searches();
      const stays = `<p>${state ? 'Books you open from this device stay private here. They are never uploaded to the shared library.' : 'Books you open from this device stay on it.'}</p>`;
      view.innerHTML = `${arrivingHere}<section class="empty"><div class="gaps" aria-hidden="true"><i></i><i></i><i></i><i></i></div>${library ? '<h2 class="heading">Your shelf is empty</h2>' : ''}${looks ? `<div class="starts">${button('find', 'Find books', 'button')}${picker(!!state, 'button line')}</div>` + stays : stays + picker(!!state, 'button')}<p class="quiet">EPUB, PDF, CBZ or ZIP</p></section>`;
      picks(view);
      if (looks) $('[data-key=find]', view).onclick = () => void host!.find();
      if (comes()) void arrived().catch(() => {});
      return;
    }
    view.innerHTML = library
      ? `<div class="shelf-head">${searchField('Title or author', 'Search library')}<div class="filters" role="group" aria-label="Formats">${FORMATS.map(([value, name]) => `<button value="${value}" aria-pressed="${value === filter}">${name}</button>`).join('')}</div><div id="picks"></div></div><div id="shelf"></div>`
      : `<div class="front">${front!.html}${arrivingHere}</div>`;
    if (library) {
      searching(view, (words) => {
        query = words;
        fill();
      }).set(query);
      controls();
      view.onchange = (e) => {
        const select = (e.target as Element).closest<HTMLSelectElement>('[data-pick]');
        if (!select) return;
        const { pick: which } = select.dataset;
        if (which === 'sort') {
          sort = select.value as SortKey;
          localStorage.setItem('readwan-sort', sort);
        } else status = select.value as Status;
        controls();
        $(`[data-pick=${which}]`, view).focus({ preventScroll: true });
        fill();
      };
    }
    view.onclick = (e) => {
      const target = e.target as Element,
        anchor = target.closest<HTMLElement>('[data-book]'),
        stack = target.closest<HTMLElement>('[data-stack]'),
        control = target.closest<HTMLButtonElement>('.filters button'),
        managed = target.closest<HTMLButtonElement>('[data-manage]');
      if (target.closest('[data-key=elsewhere]')) void host!.find(query.trim());
      const all = target.closest('[data-key=everything]');
      if (managed) manage(byId(managed.dataset.manage)!);
      const again = target.closest<HTMLButtonElement>('[data-show]');
      if (again) void busy(again, () => hide(byId(again.dataset.show)!, false));
      if (stack) {
        e.preventDefault();
        series(stack.dataset.stack!);
      }
      if (anchor) {
        e.preventDefault();
        void open(byId(anchor.dataset.book)!);
      }
      if (control || all) {
        filter = control?.value ?? 'all';
        if (all) status = 'all';
        view
          .querySelectorAll<HTMLButtonElement>('.filters button')
          .forEach((el) => (el.ariaPressed = String(el.value === filter)));
        controls();
        fill();
      }
    };
    fill();
    coming();
    settle();
    if (comes()) void arrived().catch(() => {});
    loadCovers();
  }
  // One history entry stands for the open book, so the browser's Back returns to the shelf.
  const reading = () => history.state?.readwanView === 'reader';
  let returned: (() => void) | undefined;
  async function back() {
    if (!reading()) return show();
    await closeSheets();
    const shown = new Promise<void>((resolve) => (returned = resolve));
    history.back();
    await shown;
  }
  // Both fragment navigation and Back/Forward change the hash. Sheet-only
  // history entries keep the same hash and are handled by ui.ts.
  async function route(initial = false) {
    if (locked) return;
    const id = location.hash.slice(1);
    if (id === 'arrivals' && comes() && history.state?.fromTab)
      return show(tabOf(history.state.fromTab), 'arrivals');
    if (id.startsWith('read/')) {
      const book = books.find((b) => id === 'read/' + encodeURIComponent(b.editionId));
      if (!book || away(book)) return show('library');
      if (initial) {
        tab = tabOf(history.state?.fromTab ?? 'library');
        // A pasted URL has no shelf behind it. A restored reader already does.
        if (!reading()) {
          history.replaceState(null, '', '#' + tab);
          return open(book);
        }
      }
      return open(book, true);
    }
    const next = tabOf(id);
    if (tab !== next) {
      query = '';
      filter = 'all';
      status = 'all';
      spot = undefined;
    }
    return show(next);
  }
  addEventListener('hashchange', () => {
    const done = returned;
    returned = undefined;
    void route().finally(done);
  });
  async function open(asked: Book, replace = false) {
    // The reader can name the next book without knowing all that this shelf does.
    const b = byId(asked.editionId) ?? asked;
    if (away(b)) return notice(connect);
    // Fetch the EPUB renderer alongside the book and its saved position.
    if (b.format === 'epub') void prepare('epub').catch(() => {});
    const scroll = maybe('.shell > .scroll');
    if (scroll) spot = { tab, top: scroll.scrollTop };
    await closeSheets();
    const entry = { readwanView: 'reader', editionId: b.editionId, fromTab: tab };
    const url = '#read/' + encodeURIComponent(b.editionId);
    if (replace || reading()) history.replaceState(entry, '', url);
    else history.pushState(entry, '', url);
    const token = ++generation;
    await leave();
    if (locked || token !== generation) return;
    const next = following(b, piles());
    const extra: ReaderExtra = {
      origin: tabNames[tab],
      next: next && { editionId: next.editionId, title: next.title },
      nextUnowned: missing(b) && {
        label: missing(b)!.label,
        action: (state?.account.role === 'friend' ? 'Request ' : 'Get ') + missing(b)!.label,
      },
      onRequestNext: missing(b) && (() => getNext(b)),
      onComplete(id) {
        const done = byId(id);
        if (done)
          done.progress = {
            resumeLocator: { canonical: '', fraction: 1 },
            ...done.progress,
            completed: true,
            updatedAt: Date.now(),
          };
      },
      onPageCount(id, pages, page, position, screens) {
        const counted = byId(id);
        if (counted) {
          counted.bookPages = pages;
          if (page) counted.bookPage = page;
          if (position) counted.bookPageAt = position;
        }
        void put('pages:' + id, {
          total: pages,
          ...(page ? { page } : {}),
          ...(position ? { at: position } : {}),
          ...(screens ? { screens } : {}),
        }).catch(() => {});
      },
      onManage: (one) => manage(byId(one.editionId) ?? one),
    };
    try {
      const active = await read(
        b,
        ui,
        back,
        demo ? originals : [],
        open,
        keep,
        remove,
        async () => {
          await back();
          await show('account', 'asking');
        },
        extra,
      );
      if (locked || token !== generation) await active();
      else dispose = active;
    } catch (e) {
      if (leaving() || token !== generation) return;
      await back();
      if (leaving()) return;
      notice(disconnected() && !b.storage ? connect : e instanceof Unavailable ? GONE : 'This file could not be opened.');
    }
  }
  /** A window without a service worker has only this visit to get ready for reading offline. */
  function ready() {
    const saved = books.filter((b) => b.storage);
    for (const format of new Set(saved.map((b) => b.format))) void prepare(format).catch(() => {});
    if (saved.length) void holdDictionary().catch(() => {});
    // Include books saved before offline saves installed the dictionary.
    if (!offline && !locked) {
      const text = saved.filter((b) => b.storage !== 'memory' && (b.format === 'epub' || b.format === 'pdf'));
      for (const account of new Set(text.map(dictionaryAccount)))
        void ensureEnglishPack(account).catch(() => {});
    }
  }
  async function checkPdf(file: File, fallback: string, fileStem: string) {
    const { readablePages } = await pdfViewer();
    const worker = await pdfWorker();
    try {
      return await readablePages(pdfFile(file), worker, pdfAsset, fallback, fileStem);
    } finally {
      worker.terminate();
    }
  }
  async function add(files: File[]) {
    if (!files.length) return;
    unsay();
    const status = document.createElement('div');
    status.className = 'notice sheet checking';
    status.role = 'status';
    document.body.append(status);
    try {
      await importBooks(files, status);
    } finally {
      status.remove();
    }
  }
  async function importBooks(files: File[], status: HTMLElement) {
    let first: Book | undefined,
      unsaved = false;
    const unreadable: string[] = [];
    for (const file of files) {
      if (leaving()) return;
      if (file.name.toLowerCase().endsWith('.cbr')) {
        notice('To read a CBR, add it to the library folder on your server. This browser can open CBZ files directly.');
        continue;
      }
      const inferred = inferFormatFromPath(file.name);
      if (!inferred) throw Error();
      const fileStem = file.name.replace(/\.[^.]+$/, '');
      let credits = namedFile(fileStem);
      status.textContent = `Checking ${credits.title}…`;
      let format = inferred.format;
      let sizes: Book['geometry'];
      let pageCount = 0;
      if (format === 'pdf') {
        try {
          ({ pageCount, ...credits } = await checkPdf(file, credits.title, fileStem));
        } catch {
          if (leaving()) return;
          unreadable.push(file.name);
          continue;
        }
      } else if (await isEpub(file)) format = 'epub';
      else {
        if (format === 'epub') throw Error();
        sizes = await geometry(file);
        pageCount = sizes.length;
        format = pictureFormat(
          isStrip(sizes),
          await statedIn(file).catch(() => undefined),
          usualFormat.get(),
        );
      }
      if (leaving()) return;
      const { hash, storage } = await saveFile(file);
      if (leaving()) return;
      const book: Book = {
        editionId: 'local-' + hash,
        ...credits,
        fileStem,
        described: false,
        format,
        defaultDirection: format === 'manga' ? 'rtl' : 'ltr',
        contentHash: hash,
        local: true,
        geometry: sizes,
        pageCount,
        addedAt: Date.now(),
        storage,
      };
      const existing = local.find((b) => b.editionId === book.editionId);
      if (storage === 'memory') unsaved = true;
      else if (existing) existing.storage = storage;
      if (existing && format === 'epub' && existing.format !== 'epub') {
        // Keep the edition and its notes, but discard the jacket's geometry and picture position.
        await drop('pages:' + existing.editionId);
        await store.recordProgress(existing.editionId, { canonical: '', fraction: 0 }, { kind: 'restart' });
        Object.assign(existing, book, {
          addedAt: existing.addedAt,
          storage: existing.storage ?? storage,
          progress: undefined,
          bookPages: undefined,
          bookPage: undefined,
          bookPageAt: undefined,
          manifest: undefined,
        });
      }
      if (!existing) {
        local.unshift(book);
        books.unshift(book);
      }
      first ??= existing ?? book;
    }
    if (leaving()) return;
    if (first) {
      await keep();
      if (leaving()) return;
      ready();
      await open(first);
      if (leaving()) return;
      if (unsaved) notice(UNSAVED);
      describe();
    }
    if (unreadable.length && !leaving())
      notice(`Could not read ${unreadable.join(', ')}. Try another copy of the PDF.`);
  }
  /** The shelf can be drawn again while someone looks for a file. What they choose still arrives. */
  function picks(root: ParentNode) {
    for (const input of root.querySelectorAll<HTMLInputElement>('input[type=file]'))
      input.onchange = () => {
        if (locked || !input.files) return;
        const files = [...input.files];
        input.value = '';
        void add(files).catch(() => notice('This file could not be added.'));
      };
  }
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    if (!locked && e.dataTransfer)
      void add([...e.dataTransfer.files]).catch(() => notice('This file could not be added.'));
  });
  for (const event of ['online', 'offline', 'connected'])
    addEventListener(event, () => {
      const wasOffline = offline;
      offline = !navigator.onLine || !!document.body.dataset.offline;
      if (wasOffline && !offline && !locked) ready();
      if (!locked && document.body.classList.contains('shell')) void show();
    });
  addEventListener('locked', () => {
    generation++;
    release();
    void leave();
  });
  // A cover borrowed from a catalogue that does not come leaves the printed jacket.
  document.addEventListener(
    'error',
    (e) => {
      const img = e.target as HTMLElement;
      const holder = img.tagName === 'IMG' && img.closest<HTMLElement>('[data-book], [data-edition]');
      const b = holder && byId(holder.dataset.book ?? holder.dataset.edition);
      if (b && !b.cover) img.closest('.cover')!.outerHTML = coverOf(b.format, b.title, null, '', b.creator);
    },
    true,
  );
  if (ui.showAcquire && state) addEventListener('arrivals', () => void arrived().catch(() => {}));
  // Discard transient dialogs, but retain the reader entry and the shelf behind it.
  await closeSheets();
  await route(true);
  ready();
  describe();
}
