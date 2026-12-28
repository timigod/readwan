import { resolveUiSurfaceCapabilities } from '../../../packages/core/capabilities-contract.ts';
import { inferFormatFromPath } from '../../../packages/core/bake-contract.ts';
import {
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
import { GONE, Unavailable, api, locked, request } from './network';
import { $, button, confirmed, coverOf, edge, icon, label, maybe, notice, UNSAVED } from './ui';
import { statedIn } from './archive';
import { geometry } from './visual';
import { blobsWork } from './bytes';
import { detailsOf } from './details';
import { bookDetails, isStrip, namedFile, pageIndex, pictureFormat } from './rules';
import { settings } from './settings';
import { reader } from './reader';
import { prepare } from './runtime';
import { ensureEnglishPack, holdDictionary } from './dictionary/index.ts';
import { maybePromptInstall } from './install';
import { home as dictionaryAccount, startAsking } from './asking';
import type { Host } from './arrivals';

export const names = { epub: 'Book', pdf: 'PDF', manga: 'Manga', comic: 'Comic', webtoon: 'Webtoon' };
const picker = (shared: boolean, look = 'button line small') =>
  `<label class="${look}" title="Stays private on this device.${shared ? ' Never uploaded to the shared library.' : ''}">${icon('file')}<span>Open<span class="long"> on this device</span></span><input type="file" class="sr" multiple accept=".zip,.cbz,.epub,.pdf"></label>`;
const named = (name: string, format: Book['format']) => namedFile(name, !['epub', 'pdf'].includes(format));
export async function shelf(state: Snapshot | undefined, demo: boolean, offline: boolean) {
  const ui = resolveUiSurfaceCapabilities(state?.caps ?? null);
  const originals: Book[] = demo
    ? await (await fetch('/assets/demo/books.json')).json()
    : (state?.items ?? []);
  const local = (await get<Book[]>('local')) ?? [];
  // Added when the name of the file was all there was to go by.
  for (const b of local)
    if (b.described === undefined) Object.assign(b, named(b.title, b.format), { described: false });
  const books = [...local, ...originals];
  const keep = () =>
    put(
      'local',
      // The address of a cover ends with this visit. The cover itself is kept beside the book.
      local.filter((b) => b.storage !== 'memory').map((b) => ({ ...b, cover: undefined })),
    );
  void startAsking(state, ui.showCompanion).catch(() => {});
  await Promise.all(
    originals.map(async (book) => Object.assign(book, await get<Book>('saved:' + book.editionId))),
  );
  if (locked) return;
  const tabNames = { reading: 'Reading', library: 'Library', account: state ? 'Account' : 'Settings' };
  type Tab = keyof typeof tabNames;
  const initial = state && location.hash.slice(1);
  let tab: Tab = initial === 'account' || initial === 'library' ? initial : 'reading',
    filter = 'all',
    query = '',
    // The other half of the library: what is not on the shelf yet.
    finding = false,
    wanted: string | undefined,
    dispose: (() => Promise<void>) | undefined;
  let generation = 0;
  const urls = new Set<string>();
  const release = () => {
    for (const url of urls) URL.revokeObjectURL(url);
    urls.clear();
  };
  const away = (b: Book) => offline && !b.storage && !b.file;
  const at = (b: Book) => b.progress?.resumeLocator.fraction ?? 0;
  const place = (b: Book) =>
    // What a server counts in a book of flowing text are its chapters.
    b.pageCount && !['webtoon', 'epub'].includes(b.format)
      ? `Page ${pageIndex(b.progress?.resumeLocator, b.pageCount) + 1} of ${b.pageCount}`
      : `${Math.round(at(b) * 100)}% read`;
  const cover = (b: Book) => coverOf(b.format, b.title, b.cover);
  const link = (b: Book) =>
    away(b) ? 'aria-disabled="true"' : `href="#read" data-book="${books.indexOf(b)}"`;
  const searches = () => ui.showDiscover && !!state && !offline;
  const comes = () => ui.showAcquire && searches();
  // Fetched once a server says it can look for books. No other shelf needs any of it.
  const wait = () => import('./arrivals');
  const host: Host | undefined = state && {
    ui,
    account: state.account,
    books: () => books,
    book: (id) => books.find((b) => b.editionId === id),
    open: (b) => open(b),
    find(words) {
      finding = true;
      wanted = words;
      return show('library');
    },
    requests: () => show('account', 'arrivals'),
  };
  /** The two halves of the library, side by side. */
  const halves = () =>
    searches()
      ? `<div class="seg halves" role="group" aria-label="Library">${['On your shelf', 'Find more'].map((name, i) => `<button type="button" value="${i}" aria-pressed="${finding === !!i}">${name}</button>`).join('')}</div>`
      : '';
  function fill() {
    const words = query.toLowerCase().trim();
    const found = books.filter(
      (b) =>
        (filter === 'all' ||
          filter === b.format ||
          (filter === 'book' && ['epub', 'pdf'].includes(b.format))) &&
        (b.title + ' ' + (b.creator ?? '')).toLowerCase().includes(words),
    );
    $('#shelf').innerHTML = found.length
      ? `<ul class="shelf">${found.map((b) => `<li class="${away(b) ? 'away' : ''}"><a ${link(b)}>${cover(b)}<span class="cap"><strong>${label(b.title).replace(/&amp;|[/_]/g, '$&<wbr>')}</strong><span>${away(b) ? 'Needs a connection' : names[b.format] + (b.storage && b.storage !== 'memory' ? icon('saved') : '')}</span></span></a>${b.local ? `<button class="icon-button manage" value="${books.indexOf(b)}" aria-label="Manage ${label(b.title)}">${icon('more')}</button>` : ''}</li>`).join('')}</ul>`
      : '<p class="empty">No matching titles.</p>';
    if (words && found.length < 3 && searches())
      $('#shelf').insertAdjacentHTML(
        'beforeend',
        `<p class="elsewhere"><span>Not on your shelf?</span> ${button('elsewhere', `Search the catalogue for “${label(query.trim())}”`, 'text-button')}</p>`,
      );
  }
  function home() {
    const sorted = [...books].sort((a, b) => (b.progress?.updatedAt ?? 0) - (a.progress?.updatedAt ?? 0));
    const first = sorted.find((b) => !away(b));
    const list = sorted.filter((b) => b !== first).slice(0, 3);
    return first
      ? `<h1 class="display">${first.progress ? 'Currently reading' : 'Start reading'}</h1><section class="now"><article class="hero"><a ${link(first)} tabindex="-1" aria-hidden="true">${cover(first)}</a><div><h2 class="title">${label(first.title)}</h2><p class="quiet by">${label(first.creator)}</p></div><div class="place">${edge(at(first), first.defaultDirection === 'rtl')}<div class="row"><p class="far num">${place(first)}<br><span class="quiet">${names[first.format]}</span></p><a ${link(first)} class="button">${first.progress ? 'Continue' : 'Read'}</a></div></div></article>
 <ul class="also">${list.map((b) => `<li class="${away(b) ? 'away' : ''}"><a ${link(b)}>${cover(b)}<span><strong>${label(b.title)}</strong>${edge(at(b), b.defaultDirection === 'rtl')}<span class="quiet num">${away(b) ? 'Needs a connection' : place(b) + ' · ' + names[b.format]}</span></span></a></li>`).join('')}</ul></section>`
      : '<h1 class="display">No books saved offline</h1>';
  }
  function picture(b: Book, blob: Blob) {
    b.cover = URL.createObjectURL(blob);
    urls.add(b.cover);
  }
  async function loadCover(b: Book, token: number) {
    if (!b.hasCover || b.cover) return;
    const key = 'cover:' + b.editionId;
    try {
      let blob = await getBlob(key);
      if (!blob && !offline && !b.local) {
        blob = await (await request('editions/' + b.editionId + '/cover')).blob();
        await putBlob(key, blob).catch(() => {});
      }
      if (!blob || locked || token !== generation) return;
      picture(b, blob);
      document
        .querySelectorAll(
          `[data-book="${books.indexOf(b)}"] .cover, [data-edition="${CSS.escape(b.editionId)}"] .cover`,
        )
        .forEach((el) => (el.outerHTML = cover(b)));
    } catch {}
  }
  let describing = Promise.resolve();
  /**
   * Reads titles and covers out of the files on this device, one file at a time and once each. The
   * book is on the shelf, and open, before this begins.
   */
  function describe() {
    describing = describing.then(async () => {
      for (const b of local.filter((b) => !b.described))
        if (!locked && local.includes(b)) await describeOne(b).catch(() => {});
    });
  }
  async function describeOne(b: Book) {
    // Without what it takes to read a PDF, this waits for the next visit.
    if (b.format === 'pdf') await prepare('pdf');
    const found = await fileFor(b)
      .then((blob) => detailsOf(b, blob))
      .catch(() => undefined);
    if (!found && !(await blobsWork())) return;
    if (locked || !local.includes(b)) return;
    const key = 'cover:' + b.editionId;
    if (found?.cover) {
      picture(b, found.cover);
      if (b.storage !== 'memory')
        b.hasCover = await putBlob(key, found.cover).then(
          () => true,
          () => false,
        );
    }
    // It can be removed while its cover is being written.
    if (!local.includes(b)) return drop(key);
    Object.assign(b, bookDetails(b, found?.title, found?.creator), { described: true });
    b.pageCount ||= found?.pageCount ?? 0;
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
      const fresh = document.createElement('template');
      fresh.innerHTML = home();
      now.replaceWith($('.now', fresh.content));
    }
    if (maybe('#shelf')) fill();
  }
  /** Puts what just came into the library on this shelf too, without a visit to it. */
  async function bring() {
    const { items } = await api<{ items: Book[] }>('library');
    const fresh = items.filter((item) => !originals.some((b) => b.editionId === item.editionId));
    if (!fresh.length || locked) return;
    // As the server sent it. What this visit adds to a book stays out of what is kept.
    await put('server', { ...state, items });
    await Promise.all(fresh.map(async (b) => Object.assign(b, await get<Book>('saved:' + b.editionId))));
    const first = !books.length;
    originals.push(...fresh);
    books.push(...fresh);
    if (first && document.body.matches('.shell') && tab !== 'account' && !finding) await show();
    else redraw();
    for (const b of fresh) void loadCover(b, generation);
    // Now there is a book to open wherever its request is shown.
    window.dispatchEvent(new Event('arrivals'));
  }
  let bringing = Promise.resolve();
  async function arrived() {
    const { arrivals, comingShelf } = await wait();
    if (arrivals.some((r) => r.editionId && !host!.book(r.editionId)))
      await (bringing = bringing.then(bring).catch(() => {}));
    const coming = maybe('#coming');
    if (coming && !locked) comingShelf(coming, host!);
  }
  /** Asks first, unless it is one tap to have it back. */
  async function remove(b: Book) {
    const rest = books.filter((other) => other !== b);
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
      local.splice(local.indexOf(b), 1);
      books.splice(books.indexOf(b), 1);
      await keep();
      await drop('cover:' + b.editionId);
      if (inside) return back();
      const { scrollTop } = $('.scroll');
      await show();
      $('.scroll').scrollTop = scrollTop;
      return;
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
    await leave();
    await removeFile(b, rest);
    await drop('saved:' + b.editionId);
    b.storage = undefined;
    await (offline ? back() : open(b));
    notice('Offline copy removed.');
  }
  async function leave() {
    const previous = dispose;
    dispose = undefined;
    if (previous) await previous();
  }
  async function show(next: Tab = tab, screen?: 'arrivals' | 'asking') {
    const token = ++generation;
    await leave();
    tab = next;
    if (locked || token !== generation) return;
    document.body.className = 'shell';
    document.body.innerHTML = `<main class="scroll"><div class="wrap"><header class="masthead"><span class="wordmark">Readwan</span>${offline ? `<span class="stamp">${icon('offline')}Offline</span>` : ''}<div class="tools">${tab !== 'account' && books.length ? picker(!!state) : ''}</div></header><div id="view"></div></div></main>
 <nav aria-label="Main"><a class="wordmark" href="#reading">Readwan</a>${(Object.keys(tabNames) as Tab[]).map((id) => `<a class="tab" href="#${id}" ${tab === id ? 'aria-current="page"' : ''}>${icon(id === 'account' && !state ? 'settings' : id)}${tabNames[id]}</a>`).join('')}</nav>`;
    $('nav').onclick = (e) => {
      const a = (e.target as Element).closest('a');
      if (a) {
        e.preventDefault();
        query = '';
        filter = 'all';
        finding = false;
        void show(a.hash.slice(1) as Tab);
      }
    };
    // Every visit to a screen asks again, and looking goes on from there.
    if (ui.showAcquire && state)
      void wait()
        .then(({ watch }) => watch())
        .catch(() => {});
    const view = $('#view');
    if (tab === 'account') {
      await settings(view, offline ? undefined : state, ui, host, screen).catch(() => {
        if (!locked && view.isConnected) notice('Could not load everything here.');
      });
      return;
    }
    const library = tab === 'library';
    if (!searches()) finding = false;
    view.onclick = (e) => {
      const half = (e.target as Element).closest<HTMLButtonElement>('.halves button');
      if (half && finding !== !!+half.value) {
        finding = !finding;
        void show();
      }
    };
    if (library && finding) {
      view.innerHTML = `<div class="shelf-head"><h1 class="display">Library</h1>${halves()}</div><div id="find"></div>`;
      const { find } = await import('./discover').catch(() => ({ find: undefined }));
      if (token !== generation || locked) return;
      if (!find) {
        finding = false;
        wanted = undefined;
        notice('Could not open this. Check your connection and try again.');
        return show();
      }
      find($('#find'), host!, wanted);
      wanted = undefined;
      return;
    }
    if (!books.length) {
      const looks = searches();
      const heads = library && looks;
      const stays = `<p>${state ? 'Books you open from this device stay private here. They are never uploaded to the shared library.' : 'Books you open from this device stay on it.'}</p>`;
      view.innerHTML = `${heads ? `<div class="shelf-head"><h1 class="display">Library</h1>${halves()}</div>` : ''}${comes() ? '<section id="coming" hidden></section>' : ''}<section class="empty"><div class="gaps" aria-hidden="true"><i></i><i></i><i></i></div><${heads ? 'h2 class="heading"' : 'h1 class="display"'}>Your shelf is empty</${heads ? 'h2' : 'h1'}>${looks ? `<div class="starts">${button('find', 'Find books', 'button')}${picker(!!state, 'button line')}</div>` + stays : stays + picker(!!state, 'button')}<p class="quiet">EPUB, PDF, CBZ or ZIP</p></section>`;
      if (looks) $('[data-key=find]', view).onclick = () => void host!.find();
      if (comes()) void arrived().catch(() => {});
      return;
    }
    const snapshot = await store.snapshot();
    if (token !== generation || locked) return;
    for (const b of books) {
      const progress = snapshot['progress:' + b.editionId];
      if (progress && 'resumeLocator' in progress)
        b.progress = {
          resumeLocator: progress.resumeLocator,
          updatedAt: Math.max((await get<number>('time:' + b.editionId)) ?? 0, b.progress?.updatedAt ?? 0),
        };
    }
    if (locked || token !== generation) return;
    view.innerHTML = `${library ? '' : home() + (comes() ? '<section id="coming" hidden></section>' : '')}<div class="shelf-head">${library ? `<h1 class="display">Library</h1>${halves()}<label class="search">${icon('search')}<input type="search" placeholder="Title or author" aria-label="Search library"></label>` : '<h2 class="heading">On your shelf</h2>'}
 <div class="filters">${[
   ['all', 'All'],
   ['book', 'Books'],
   ['manga', 'Manga'],
   ['webtoon', 'Webtoons'],
   ['comic', 'Comics'],
 ]
   .map(([value, name]) => `<button value="${value}" aria-pressed="${value === filter}">${name}</button>`)
   .join('')}</div></div><div id="shelf"></div>`;
    if (library) {
      const input = $<HTMLInputElement>('input[type=search]');
      input.value = query;
      input.oninput = () => {
        query = input.value;
        fill();
      };
    }
    const switched = view.onclick;
    view.onclick = (e) => {
      switched?.call(view, e);
      const target = e.target as Element,
        anchor = target.closest<HTMLElement>('[data-book]'),
        button = target.closest<HTMLButtonElement>('.filters button'),
        manage = target.closest<HTMLButtonElement>('.manage');
      if (target.closest('[data-key=elsewhere]')) void host!.find(query.trim());
      if (manage) void remove(books[+manage.value]).catch(() => !locked && notice());
      if (anchor) {
        e.preventDefault();
        void open(books[+anchor.dataset.book!]);
      }
      if (button) {
        filter = button.value;
        view.querySelectorAll('.filters button').forEach((el) => (el.ariaPressed = String(el === button)));
        fill();
      }
    };
    fill();
    if (comes()) void arrived().catch(() => {});
    const queue = [...books];
    for (let i = 0; i < 4; i++)
      void (async () => {
        while (queue.length && token === generation && !locked) await loadCover(queue.shift()!, token);
      })();
  }
  // One history entry stands for the open book, so the browser's Back returns to the shelf.
  const reading = () => history.state?.readwanView === 'reader';
  let returned: (() => void) | undefined;
  async function back() {
    if (!reading()) return show();
    const shown = new Promise<void>((resolve) => (returned = resolve));
    history.back();
    await shown;
  }
  addEventListener('popstate', () => {
    const done = returned;
    returned = undefined;
    const book = reading() && books.find((b) => b.editionId === history.state.editionId);
    if (locked || (!book && document.body.classList.contains('shell'))) done?.();
    else void (book ? open(book) : show()).finally(done);
  });
  async function open(b: Book) {
    const entry = { readwanView: 'reader', editionId: b.editionId };
    if (reading()) history.replaceState(entry, '');
    else history.pushState(entry, '');
    const token = ++generation;
    await leave();
    if (locked || token !== generation) return;
    try {
      const active = await reader(b, ui, back, demo ? originals : [], open, keep, remove, async () => {
        await back();
        await show('account', 'asking');
      });
      if (locked || token !== generation) await active();
      else dispose = active;
    } catch (e) {
      if (locked || token !== generation) return;
      await back();
      notice(e instanceof Unavailable ? GONE : 'This file could not be opened.');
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
      for (const account of new Set(text.map(dictionaryAccount))) void ensureEnglishPack(account).catch(() => {});
    }
  }
  async function add(files: FileList) {
    let first: Book | undefined,
      unsaved = false;
    for (const file of files) {
      const inferred = inferFormatFromPath(file.name);
      if (!inferred) throw Error();
      const sizes = ['epub', 'pdf'].includes(inferred.format) ? undefined : await geometry(file);
      const format = sizes
        ? pictureFormat(
            file.name,
            isStrip(sizes),
            await statedIn(file).catch(() => undefined),
            usualFormat.get(),
          )
        : inferred.format;
      const { hash, storage } = await saveFile(file);
      const book: Book = {
        editionId: 'local-' + hash,
        ...named(file.name.replace(/\.[^.]+$/, ''), format),
        described: false,
        format,
        defaultDirection: format === 'manga' ? 'rtl' : 'ltr',
        contentHash: hash,
        local: true,
        geometry: sizes,
        pageCount: sizes?.length ?? 0,
        storage,
      };
      const existing = local.find((b) => b.editionId === book.editionId);
      if (storage === 'memory') unsaved = true;
      else if (existing) existing.storage = storage;
      if (!existing) {
        local.unshift(book);
        books.unshift(book);
      }
      first ??= existing ?? book;
    }
    await keep();
    ready();
    if (first) await open(first);
    if (unsaved && !locked) notice(UNSAVED);
    describe();
  }
  document.addEventListener('change', (e) => {
    const input = e.target as HTMLInputElement;
    if (!locked && input.files) void add(input.files).catch(() => notice('This file could not be added.'));
  });
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    if (!locked && e.dataTransfer)
      void add(e.dataTransfer.files).catch(() => notice('This file could not be added.'));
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
  if (ui.showAcquire && state) addEventListener('arrivals', () => void arrived().catch(() => {}));
  await show();
  ready();
  describe();
  // Reloading a page with a book open starts on the shelf, so step off the book's entry.
  if (reading()) history.back();
  if (state && !demo && !offline && !locked) maybePromptInstall(ui.showPushNotifications);
}
