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
import { GONE, Unavailable, locked, request } from './network';
import { $, confirmed, edge, icon, label, maybe, notice, UNSAVED } from './ui';
import { statedIn } from './archive';
import { geometry } from './visual';
import { blobsWork } from './bytes';
import { detailsOf } from './details';
import { bookDetails, isStrip, namedFile, pageIndex, pictureFormat } from './rules';
import { settings } from './settings';
import { reader } from './reader';
import { prepare } from './runtime';
import { maybePromptInstall } from './install';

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
  await Promise.all(
    originals.map(async (book) => Object.assign(book, await get<Book>('saved:' + book.editionId))),
  );
  if (locked) return;
  const tabNames = { reading: 'Reading', library: 'Library', account: state ? 'Account' : 'Settings' };
  type Tab = keyof typeof tabNames;
  let tab: Tab = 'reading',
    filter = 'all',
    query = '',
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
    b.pageCount && b.format !== 'webtoon'
      ? `Page ${pageIndex(b.progress?.resumeLocator, b.pageCount) + 1} of ${b.pageCount}`
      : `${Math.round(at(b) * 100)}% read`;
  const cover = (b: Book) =>
    `<span class="cover" data-format="${b.format}">${b.cover ? `<img src="${b.cover}" alt="">` : `<span class="cloth"><span><b>${label(b.title)}</b></span></span>`}</span>`;
  const link = (b: Book) =>
    away(b) ? 'aria-disabled="true"' : `href="#read" data-book="${books.indexOf(b)}"`;
  function fill() {
    const found = books.filter(
      (b) =>
        (filter === 'all' ||
          filter === b.format ||
          (filter === 'book' && ['epub', 'pdf'].includes(b.format))) &&
        (b.title + ' ' + (b.creator ?? '')).toLowerCase().includes(query),
    );
    $('#shelf').innerHTML = found.length
      ? `<ul class="shelf">${found.map((b) => `<li class="${away(b) ? 'away' : ''}"><a ${link(b)}>${cover(b)}<span class="cap"><strong>${label(b.title).replace(/&amp;|[/_]/g, '$&<wbr>')}</strong><span>${away(b) ? 'Needs a connection' : names[b.format] + (b.storage && b.storage !== 'memory' ? icon('saved') : '')}</span></span></a>${b.local ? `<button class="icon-button manage" value="${books.indexOf(b)}" aria-label="Manage ${label(b.title)}">${icon('more')}</button>` : ''}</li>`).join('')}</ul>`
      : '<p class="empty">No matching titles.</p>';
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
        .querySelectorAll(`[data-book="${books.indexOf(b)}"] .cover`)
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
    const now = maybe('.now');
    if (now) {
      const fresh = document.createElement('template');
      fresh.innerHTML = home();
      now.replaceWith($('.now', fresh.content));
    }
    if (maybe('#shelf')) fill();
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
  async function show(next: Tab = tab) {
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
        void show(a.hash.slice(1) as Tab);
      }
    };
    const view = $('#view');
    if (tab === 'account') {
      await settings(view, offline ? undefined : state, ui).catch(() => {
        if (!locked && view.isConnected) notice('Could not load everything here.');
      });
      return;
    }
    if (!books.length) {
      view.innerHTML = `<section class="empty"><div class="gaps" aria-hidden="true"><i></i><i></i><i></i></div><h1 class="display">Your shelf is empty</h1><p>${state ? 'Books you open from this device stay private here. They are never uploaded to the shared library.' : 'Books you open from this device stay on it.'}</p>${picker(!!state, 'button')}<p class="quiet">EPUB, PDF, CBZ or ZIP</p></section>`;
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
    const library = tab === 'library';
    view.innerHTML = `${library ? '' : home()}<div class="shelf-head">${library ? `<h1 class="display">Library</h1><label class="search">${icon('search')}<input type="search" placeholder="Title or author" aria-label="Search library"></label>` : '<h2 class="heading">On your shelf</h2>'}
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
        query = input.value.toLowerCase().trim();
        fill();
      };
    }
    view.onclick = (e) => {
      const target = e.target as Element,
        anchor = target.closest<HTMLElement>('[data-book]'),
        button = target.closest<HTMLButtonElement>('.filters button'),
        manage = target.closest<HTMLButtonElement>('.manage');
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
    const queue = [...books];
    for (let i = 0; i < 4; i++)
      void (async () => {
        while (queue.length && token === generation && !locked) await loadCover(queue.shift()!, token);
      })();
  }
  // One history entry stands for the open book, so the browser's Back returns to the shelf.
  const reading = () => history.state?.readwanView === 'reader';
  let arrived: (() => void) | undefined;
  async function back() {
    if (!reading()) return show();
    const shown = new Promise<void>((resolve) => (arrived = resolve));
    history.back();
    await shown;
  }
  addEventListener('popstate', () => {
    const done = arrived;
    arrived = undefined;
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
      const active = await reader(b, ui, back, demo ? originals : [], open, keep, remove);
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
    for (const format of new Set(books.filter((b) => b.storage).map((b) => b.format)))
      void prepare(format).catch(() => {});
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
      offline = !navigator.onLine || !!document.body.dataset.offline;
      if (!locked && document.body.classList.contains('shell')) void show();
    });
  addEventListener('locked', () => {
    generation++;
    release();
    void leave();
  });
  await show();
  ready();
  describe();
  // Reloading a page with a book open starts on the shelf, so step off the book's entry.
  if (reading()) history.back();
  if (state && !demo && !offline && !locked) maybePromptInstall(ui.showPushNotifications);
}
