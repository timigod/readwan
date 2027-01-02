import './reader.css';
import {
  resolveReaderRuntimePlan,
  type UiSurfaceCapabilities,
} from '../../../packages/core/capabilities-contract.ts';
import {
  resolveGesture,
  resolveNightInkMode,
  type InteractionContext,
} from '../../../packages/core/interaction-contract.ts';
import type { CompanionAnchor } from '../../../packages/core/companion-contract.ts';
import type { ProgressLocator } from '../../../packages/core/sync-contract.ts';
import { PagedReader } from '../../../packages/reader-visual/engine/paged.ts';
import { StripReader } from '../../../packages/reader-visual/engine/strip.ts';
import { Probe } from '../../../packages/reader-visual/engine/probe.ts';
import { inEdgeGutter, tapZone } from '../../../packages/reader-visual/rules/gestures.ts';
import { framePanel } from '../../../packages/reader-visual/rules/camera.ts';
import { confidentPanels, placeView, WHOLE_PAGE } from '../../../packages/reader-visual/rules/views.ts';
import type { VisualPage } from '../../../packages/reader-visual/manifest.ts';
import type { ThemeSettings, TocEntry } from '../../../packages/reader-literary/bridge.ts';
import type { PdfViewer, PdfSource } from '../../../packages/reader-literary/pdf-viewer.ts';
import { device } from './device';
import { bytesOf } from './bytes';
import { pdfSource, searchBook } from './reader-search';
import { epub } from './epub';
import { holdsPdfAssets, pdfAsset, pdfFile, pdfViewer, pdfWorker, prepare, remotePdf } from './runtime';
import DecodeWorker from './decode.worker.ts?worker&inline';
import { pageResponse, onRefused } from './archive';
import { backCorner, readerKey, MIN_ZOOM, MAX_ZOOM } from '../../../packages/core/reader-input.ts';
import { source, displayPage, releaseArchive, archiveFor } from './visual';
import {
  aheadBy,
  furtherAhead,
  HAPPENS,
  markName,
  paperWidth,
  pdfOpeningPage,
  printed,
  openingView,
  pageIndex,
  sameBox,
  SAYS,
  SO_FAR,
  subjectOf,
  type PageView,
  ownKeys,
} from './rules';
import { asks, canAsk, home, known as asked } from './asking';
import { readingLimit } from './companion/reading-limit.ts';
import { brace, margin, type Margin, type Pages } from './companion-ui';
import { camera } from './camera';
import { picking, type Picked, type Sheet } from './pick';
import { place as placeBeside, popover, type AskAbout, type Popover, type Words } from './popover';
import { cfiOf, paperPages, picturePages, type PdfWords } from './evidence';
import { paper } from './paper';
import { ensureEnglishPack, loadPack, type Lexicon } from './dictionary/index.ts';
import { api, locked, request, send, sync } from './network';
import { store, readingProgress, fileFor, saveFile, get, put, type Book } from './storage';
import { sheetHistory, $, action, edge, esc, icon, label, maybe, notice, paint, theme, UNSAVED } from './ui';
import { names } from './shelf';

interface SeriesBook extends Book {
  nextEditionId?: string | null;
  nextTitle?: string | null;
  seriesId?: string | null;
  seriesTitle?: string | null;
}
export async function reader(
  b: Book,
  ui: UiSurfaceCapabilities,
  back: () => Promise<void>,
  demo: Book[],
  open: (b: Book) => Promise<void>,
  keep: () => Promise<void>,
  remove: (b: Book) => Promise<void>,
  /** Leaves the book for the place where asking is set up. */
  connect: () => Promise<void>,
  extra?: {
    origin?: string;
    next?: { editionId: string; title: string };
    nextUnowned?: { label: string; action?: string } | string;
    onRequestNext?: () => void | Promise<void>;
    onComplete?: (editionId: string) => void;
    onPageCount?: (
      editionId: string,
      totalPages: number,
      page?: number,
      position?: string,
      screens?: unknown,
    ) => void;
    onManage?: (b: Book) => void;
  },
) {
  // A saved PDF may predate conversion of the same edition. Preserve access
  // to that copy offline. Online, use the current archive and its page index.
  if (b.storage && !b.local && !b.file && b.format !== 'pdf' && b.format !== 'epub') {
    const savedPdf = b.manifest
      ? b.manifest.format === 'pdf'
      : new TextDecoder().decode(await bytesOf(await fileFor(b), 0, 1024)).includes('%PDF-');
    if (savedPdf)
      b = navigator.onLine && !document.body.dataset.offline
        ? { ...b, manifest: undefined }
        : { ...b, format: 'pdf' };
  }
  const { editionId: id, format } = b;
  const series: SeriesBook = b;
  const remote = !b.local && !b.file;
  const hardware = device();
  const plan = resolveReaderRuntimePlan(format, format === 'webtoon' ? 'scroll' : 'paged', hardware);
  const paged = plan.engine === 'gpu-canvas',
    strip = plan.engine === 'native-webtoon-strip';
  const path = 'editions/' + id + '/';
  // Appearance is per device. Panel direction is per format and offset per edition.
  const settingsKey = 'readwan-reader';
  const settings: Record<string, string | number | boolean> = (() => {
    try {
      return { ...JSON.parse(localStorage.getItem(settingsKey) ?? '{}') };
    } catch {
      return {};
    }
  })();
  function saveSettings() {
    Object.assign(settings, { face, size, scrolled, night, spread, crop, zoom, ['offset:' + id]: shifted });
    localStorage.setItem(settingsKey, JSON.stringify(settings));
  }
  let rtl = b.defaultDirection === 'rtl',
    guided = false,
    spread = settings.spread !== false,
    night = settings.night !== false,
    crop = settings.crop === true,
    zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number(settings.zoom) || 1));
  let index = 0,
    count = b.pageCount,
    here: ProgressLocator = { canonical: 'p:0', fraction: 0 },
    previous = here;
  let returning: ProgressLocator | undefined,
    turns = 0,
    jumping = false;
  const pageLabels = new Map<string, number>();
  let comic: PagedReader | undefined,
    scroll: StripReader | undefined,
    pdf: PdfViewer | undefined,
    book: Awaited<ReturnType<typeof epub>> | undefined;
  let pages: VisualPage[] = [],
    toc: TocEntry[] = [],
    blob: Blob | undefined;
  const urls: string[] = [],
    events = new AbortController();
  let ready = false,
    /** Whether a PDF has an outline. */
    outlined = false,
    disposed = false,
    viewing = false,
    timer = 0;
  let reconfiguring = false;
  let panelChanged = () => {},
    lastPanel: number | null = null;
  // What is written in the margin of this book, and the ways to choose what to write about.
  let side: Margin | undefined,
    pick: ReturnType<typeof picking> | undefined,
    pop: Pick<Popover<Words>, 'dismiss' | 'writing' | 'writingForm'> | undefined,
    lexicon: Lexicon | undefined;
  let landed: (() => void)[] = [];
  const origin = esc(extra?.origin ?? 'Library');
  const viewKey = 'readwan-view-' + format + (format === 'pdf' ? '-' + hardware.deviceClass : '');
  const defaultView = (known: boolean, aspect?: number) => openingView(
    format, known, typeof settings[viewKey] === 'string' ? settings[viewKey] : localStorage.getItem(viewKey),
    aspect, hardware.deviceClass,
  );
  let guideAfterCover = false;
  const faces = ['literata', 'newsreader', 'atkinson', 'inter'] as const;
  const readingFace = (value: unknown) => faces.find((face) => face === value) ?? 'literata';
  let face = readingFace(settings.face ?? localStorage.getItem('face')),
    size = Number(settings.size ?? localStorage.getItem('size') ?? 19);
  let shifted = Boolean(settings['offset:' + id] ?? localStorage.getItem('shift:' + id) === 'true');
  let scrolled = Boolean(settings.scrolled ?? localStorage.getItem('flow') === 'scrolled');
  const choices = {
    spacing: ['Compact', 'Normal', 'Relaxed'],
    gap: ['Narrow', 'Medium', 'Wide'],
    alignment: ['Left', 'Justified'],
  };
  type Choice = keyof typeof choices;
  const chosen = (key: Choice, fallback: number) => {
    const saved = settings[key];
    if (typeof saved === 'number' && choices[key][saved]) return saved;
    const value = choices[key].indexOf(localStorage.getItem('reader-' + key) ?? '');
    return value < 0 ? fallback : value;
  };
  const style = (): ThemeSettings => ({
    flow: scrolled ? 'scrolled' : 'paginated',
    spacing: [1.3, 1.55, 1.85][chosen('spacing', 1)],
    gap: [4, 7, 12][chosen('gap', 1)],
    alignment: chosen('alignment', 0) ? 'justify' : 'left',
    name: theme(),
    fontSize: size,
    fontFamily: face,
  });

  document.body.className = 'reader' + (demo.length ? ' has-demo' : '');
  document.body.dataset.format = format;
  document.body.innerHTML = `
 ${demo.length ? `<header class="demo"><div class="seg">${demo.map((item, i) => `<button value="${i}" aria-pressed="${item === b}">${names[item.format]}</button>`).join('')}</div></header>` : ''}
 <main id="stage" data-engine="${plan.engine}"></main><section id="end" tabindex="-1" hidden></section><div class="busy" role="status">Opening…</div>
 <button class="reveal">Show controls</button><div class="ribbon" hidden></div>
 ${format === 'epub' ? '<div class="folio"></div>' : ''}
 <header class="hud top"><div><button id="back" class="icon-button back-button" aria-label="Back to ${origin.toLowerCase()}">${icon('back')}<span>${origin}</span></button></div>
 <button class="title" aria-label="Contents"><strong>${label(b.title)}</strong><span>Contents</span></button>
 <div class="tools">${paged || strip ? '' : `<button class="icon-button" id="find" aria-label="Search in book">${icon('search')}</button>`}<button class="icon-button" id="mark" aria-label="Bookmark">${icon('bookmark')}</button><button class="icon-button aa" aria-label="Appearance">Aa</button></div></header>
 <footer class="hud bottom"><div class="views setting" hidden><span class="views-label">Guided view</span><button id="guided" class="switch" role="switch" aria-label="Guided view" aria-checked="false"></button></div><div class="scrub">${edge(0, rtl)}<input type="range" min="0" max="1000" value="0" aria-label="Reading position"></div><div class="scrub-label num"><span></span><button class="way" hidden></button><span></span></div></footer>
 <div class="float"><div id="start"></div><div id="ahead" class="chip" hidden></div><div class="turns"></div></div><section class="sheet panel" role="dialog" hidden></section><div id="pop" class="sheet pop bar" hidden></div>`;
  const host = $('#stage'),
    panel = $('.panel'),
    slider = $<HTMLInputElement>('.scrub input'),
    floating = $('.float .turns'),
    offer = $('#ahead');
  const views = $('.views'),
    viewsLabel = $('.views-label'),
    guide = $<HTMLButtonElement>('#guided'),
    way = $<HTMLButtonElement>('.scrub-label .way'),
    end = $('#end');
  // Held, because a resize can still report a page while this screen is being taken away.
  const [spotted, remaining] = host.parentElement!.querySelectorAll<HTMLElement>('.scrub-label span');
  Object.assign($('#back').style, {
    display: 'inline-flex',
    width: 'auto',
    minHeight: '44px',
    minWidth: '44px',
    alignItems: 'center',
  });
  $('.hud.top').style.gridTemplateColumns = 'auto minmax(0, 1fr) auto';
  const marksKey = 'bookmarks:' + id;
  type Bookmark = ProgressLocator & { name?: string; ids?: string[] };
  const savedMarks = await get<Bookmark[]>(marksKey);
  let marks: Bookmark[] = remote ? await store.listBookmarks(id) : (savedMarks ?? []);
  if (!savedMarks) {
    const legacy = await get<ProgressLocator>('bookmark:' + id);
    if (legacy && !marks.some((mark) => mark.canonical === legacy.canonical)) {
      if (remote) {
        await store.addBookmark(id, legacy, Math.round(legacy.fraction * 100) + '%');
        marks = await store.listBookmarks(id);
        send();
      } else marks = [legacy];
    }
  }
  if (remote || !savedMarks) await put(marksKey, marks);
  const markChannel = new BroadcastChannel('readwan-bookmarks:' + store.account);
  markChannel.onmessage = async ({ data }) => {
    if (data !== id || locked || disposed) return;
    marks = remote ? await store.listBookmarks(id) : ((await get<Bookmark[]>(marksKey)) ?? []);
    if (ready && !disposed && host.isConnected) {
      draw();
      if (!panel.hidden && panel.ariaLabel === 'Bookmarks') bookmarks();
    }
  };
  let chapter = '',
    minutes = 0,
    totalReported = 0;
  let search: AbortController | undefined;
  let openingTimer = 0;
  let userScroll = false;
  let completedHere = false;
  function controls(visible: boolean) {
    clearTimeout(openingTimer);
    document.body.classList.toggle('controls', visible);
    book?.frame.send({ type: 'chrome', visible });
  }
  // Match the Show controls target over EPUB and strips. Allow a finger to
  // land just below the corner, including on a tablet with a safe-area inset.
  const topBar = $('.hud.top');
  function revealAtTop({ clientX, clientY }: MouseEvent) {
    const safeTop = topBar.offsetTop + topBar.offsetHeight - 50;
    if (!backCorner(clientX, clientY - safeTop)) return false;
    if (document.body.classList.contains('controls')) $('#back').click();
    else controls(true);
    return true;
  }
  let releasePicture: (() => void) | undefined;
  let releaseSheet: (() => void) | undefined;
  function hidePanel() {
    panel.hidden = true;
    releaseSheet?.();
    releaseSheet = undefined;
  }
  function scrolling() {
    userScroll = true;
    if (document.body.classList.contains('controls')) controls(false);
  }
  if (strip || format === 'pdf') {
    for (const kind of ['touchmove', 'wheel', 'keydown'])
      host.addEventListener(kind, scrolling, { signal: events.signal, passive: true });
    addEventListener('resize', () => (userScroll = false), { signal: events.signal });
  }
  const { progress, stage, commit } = await readingProgress(b);
  const resume = progress?.resumeLocator;
  if (resume) here = resume;
  // Everything up to here was read on this screen, or is already on offer.
  let furthest = readingLimit(here, undefined, progress?.furthestLocator),
    ahead = progress && furtherAhead(progress, await get<number>('ahead:' + id));
  function toggle() {
    if (!panel.hidden) {
      hidePanel();
      return;
    }
    controls(!document.body.classList.contains('controls'));
  }
  const percent = (loc: ProgressLocator) => `${Math.round(loc.fraction * 100)}%`;
  const place = (loc: ProgressLocator) =>
    pageLabels.has(loc.canonical)
      ? 'p. ' + pageLabels.get(loc.canonical)
      : format === 'epub' || strip
        ? percent(loc)
        : `p. ${pageIndex(loc, count) + 1}`;
  let detection: ReturnType<typeof import('./pdf-panels').pdfPanels> | undefined;
  let pdfPanel: number | null = null;
  const panelsOn = (i: number) =>
    (detection ? detection.boxes(i) : confidentPanels(pages[i]?.panels ?? null))?.length ?? 0;
  const currentPanel = () => comic?.panel ?? pdfPanel;
  /** Quiets the page around the panel in view, which the engine always holds in the middle. */
  const shades = document.createElement('div');
  shades.className = 'shades';
  shades.innerHTML = '<i></i>'.repeat(4);
  function shade() {
    const panel = comic?.panel;
    const box = panel == null ? undefined : confidentPanels(pages[index]?.panels ?? null)?.[panel];
    const { clientWidth: w, clientHeight: h } = host;
    const [at] = box ? placeView([index], pages, crop, 'ltr', w, h) : [];
    shades.classList.toggle('on', !!at);
    if (!box || !at) return;
    const { z } = framePanel(box, at, w, h);
    spotlight((box.w / at.source.w) * at.rect.w * z, (box.h / at.source.h) * at.rect.h * z);
  }
  function spotlight(width: number, height: number) {
    shades.style.setProperty('--across', width * 0.5 + 1 + 'px');
    shades.style.setProperty('--down', height * 0.5 + 1 + 'px');
  }
  /** The chapter of a PDF is in its outline. A book says its own. */
  const chapterHere = () =>
    book ? chapter : pdf && outlined ? (toc.findLast((item) => Number(item.href) <= index)?.label ?? '') : '';
  /** The page, and the panel on it when that is how it is being read. */
  const spot = () => {
    const page = format === 'epub' ? pageLabels.get(here.canonical) : strip ? undefined : index + 1;
    const panel = currentPanel();
    const noPanels = guided && !panelsOn(index);
    return [
      page ? `Page ${page} of ${count}` : percent(here),
      panel != null
        ? `Panel ${panel + 1} of ${panelsOn(index)}`
        : noPanels
          ? 'No panels on this page'
          : chapterHere(),
    ]
      .filter(Boolean)
      .join(' · ');
  };
  let furthestView: readonly number[] = [];
  let shown: ProgressLocator | undefined;
  function drawOffer() {
    // One page is a different fraction on every shape of screen, and two can be open at once.
    const facing = paged && spread && !guided && hardware.deviceClass !== 'phone' ? 1 : 0;
    const by = ahead && aheadBy(format, ahead, here, count, facing);
    if (!by) ahead = undefined;
    const words =
      ahead &&
      'Further ahead · ' +
        (by === 'page'
          ? 'Page ' + (pageIndex(ahead, count) + 1)
          : by === 'percent'
            ? percent(ahead)
            : place(ahead));
    // Drawn once, so scrolling cannot swap a button out from under a finger. Only the words follow.
    if (shown === ahead) {
      const now = $('span', offer);
      if (words && now.textContent !== words) now.textContent = words;
      return;
    }
    shown = ahead;
    offer.hidden = !ahead;
    if (!ahead) return;
    const to = ahead;
    offer.innerHTML = `<span>${words}</span><button><u>Jump</u></button><button aria-label="Dismiss">${icon('close')}</button>`;
    const [go, dismiss] = offer.querySelectorAll('button');
    go.onclick = action(async () => {
      ahead = undefined;
      jump(to, true, true);
      here = to;
      if (format !== 'epub' && !strip) index = pageIndex(to, count);
      draw();
      await record('explicit_resume');
      // Another device may have moved in the meantime. This is the later choice.
      await sync(true).catch(() => {});
      if (disposed || locked) return;
      if ((await store.getProgress(id))?.resumeLocator.fraction !== here.fraction)
        await record('explicit_resume');
    });
    dismiss.onclick = action(async () => {
      ahead = undefined;
      drawOffer();
      await put('ahead:' + id, to.fraction);
    });
  }
  function syncGuide() {
    if (views.hidden) return;
    const hasPanels = panelsOn(index) > 0;
    guide.disabled = !pdf && !hasPanels;
    guide.ariaChecked = String(guided && (!!pdf || hasPanels));
    viewsLabel.textContent = hasPanels ? 'Guided view' : 'Guided view · No panels on this page';
  }
  function draw() {
    slider.dir = rtl ? 'rtl' : 'ltr';
    slider.value = String(Math.round(here.fraction * 1000));
    const line = $('.scrub .edge');
    line.dir = slider.dir;
    line.style.setProperty('--at', String(here.fraction));
    const pageNumber = pageLabels.get(here.canonical);
    if (format === 'epub') $('.folio').textContent = pageNumber ? pageNumber + ' of ' + count : '';
    spotted.textContent = spot();
    syncGuide();
    // A strip says how far along it is in place of a page, and once is enough.
    remaining.textContent = strip ? '' : (minutes ? minutes + ' min left · ' : '') + percent(here);
    const on = marks.some((mark) => mark.canonical === here.canonical);
    $('.ribbon').hidden = !on;
    $('#mark').classList.toggle('on-mark', on);
    $('#mark').ariaPressed = String(on);
    host.dataset.page = String(index);
    host.dataset.fraction = String(here.fraction);
    way.hidden = !returning;
    if (returning) {
      const words = `Back to ${pdf && pageIndex(returning, count) === index ? percent(returning) : place(returning)}`;
      const goBack = () => {
        const to = returning!;
        returning = undefined;
        floating.replaceChildren();
        const arrival = arrived();
        jump(to, false, true);
        void arrival.then(() => side?.resume());
      };
      // With the controls up it stands among them, and at rest in the margin under the page.
      way.innerHTML = icon('return') + words;
      floating.innerHTML = `<button class="chip">${icon('return')}${words}</button>`;
      way.onclick = $('button', floating).onclick = goBack;
    } else if (ready) floating.replaceChildren();
    if (ready) drawOffer();
    if (comic && here === furthest) furthestView = comic.view;
    side?.readingChanged();
  }
  let saving = Promise.resolve();
  function record(kind?: 'restart' | 'explicit_resume') {
    clearTimeout(timer);
    timer = 0;
    if (locked) return saving;
    // Stage synchronously, including when pagehide flushes the timer.
    const staged = stage(here, completedHere, kind);
    const run = saving.then(async () => {
      if (locked) return;
      await commit(staged);
      send();
    });
    saving = run.catch(() => {});
    return run;
  }
  /** What comes after the last page: the way on, and the way back. */
  function endPlate() {
    const next =
      extra?.next ??
      (series.nextEditionId ? { editionId: series.nextEditionId, title: series.nextTitle } : undefined);
    const offer = extra?.nextUnowned;
    const unowned = typeof offer === 'string' ? offer : offer?.label;
    const action_ = (typeof offer === 'object' && offer.action) || 'Get ' + unowned;
    const request = !next && unowned && extra?.onRequestNext;
    const primary = next ? (next.title ? 'Continue to ' + next.title : 'Continue') : request ? action_ : '';
    const card = document.createElement('section');
    card.className = 'fin';
    card.ariaLabel = 'End of book';
    card.innerHTML = `<p class="quiet">The end</p><h2>${label(b.title)}</h2>
      ${primary ? `<button class="button" id="continue">${label(primary)}</button>` : ''}
      <button class="button ${primary ? 'line' : ''}" id="back-to-library">Back to ${origin}</button>`;
    const go = card.querySelector<HTMLButtonElement>('#continue'),
      library = card.querySelector<HTMLButtonElement>('#back-to-library')!;
    library.onclick = action(back);
    if (go && request)
      go.onclick = action(async () => {
        await request();
        if (!go.isConnected) return;
        go.remove();
        library.classList.remove('line');
      });
    else if (go && next)
      go.onclick = action(async () => {
        const items = demo.length
          ? demo
          : b.local
            ? await get<Book[]>('local')
            : (await get<{ items: Book[] }>('server'))?.items;
        let target = items?.find((item) => item.editionId === next.editionId);
        if (!target && remote && navigator.onLine) {
          const latest = await api<{ items: Book[] }>('library');
          target = latest.items.find((item) => item.editionId === next.editionId);
        }
        if (!target || target.editionId === id) return notice('The next title is unavailable.');
        if (!target.local && !target.file) Object.assign(target, await get('saved:' + target.editionId));
        if (!navigator.onLine && !target.storage && !target.file)
          return notice('Connect to open the next title.');
        if (!disposed && !locked) await open(target);
      });
    // A press on it is about the button, not about the page above.
    for (const kind of ['pointerdown', 'pointerup', 'click'])
      card.addEventListener(kind, (e) => (e.target as Element).closest('button') && e.stopPropagation());
    return card;
  }
  /** Where the pages scroll it follows the last one. */
  const putEnd = (scroller: HTMLElement) => scroller.append(endPlate());
  /** Where they turn it is a page of its own. */
  function pastEnd() {
    if (!ready || disposed || locked || !end.hidden) return;
    finish();
    void record().catch(() => {});
    side?.close();
    controls(false);
    end.replaceChildren(endPlate());
    end.hidden = false;
    end.focus({ preventScroll: true });
  }
  function leaveEnd() {
    if (end.hidden) return false;
    end.hidden = true;
    end.replaceChildren();
    return true;
  }
  let pressed: PointerEvent | undefined;
  end.onpointerdown = (e) => (pressed = e.isPrimary ? e : undefined);
  end.onpointerup = (e) => {
    if (!pressed || !e.isPrimary) return;
    const across = (e.clientX - pressed.clientX) * (rtl ? -1 : 1);
    const zone = tapZone(e.clientX, innerWidth);
    pressed = undefined;
    if (across > 40 || (Math.abs(across) < 10 && zone === (rtl ? 'right' : 'left'))) leaveEnd();
    else if (Math.abs(across) < 10 && zone === 'center') toggle();
  };
  function finish() {
    if (completedHere || !ready || disposed || reconfiguring || locked) return;
    completedHere = true;
    returning = undefined;
    extra?.onComplete?.(id);
  }
  /** `there` is false where the same words were only laid out again, on the way to somewhere else. */
  function move(next: ProgressLocator, reading = false, there = true) {
    // The shelf can be back on screen before this reader is told to close.
    if (disposed || locked || !host.isConnected) return;
    previous = here;
    here = next;
    furthest = readingLimit(here, returning, furthest);
    if (format !== 'epub' && !strip) index = pageIndex(here, count);
    if (there) for (const tell of landed.splice(0)) tell();
    if (!ready || (previous.canonical === here.canonical && previous.fraction === here.fraction)) return;
    if (returning && !jumping && previous.canonical !== here.canonical && ++turns >= 3) {
      returning = undefined;
      side?.forget();
    }
    jumping = false;
    $('#start').replaceChildren();
    if (reading || (paged && !reconfiguring)) controls(false);
    if (here.fraction < 1) {
      completedHere = false;
      leaveEnd();
    } else if (
      reading &&
      previous.fraction < 1 &&
      (currentPanel() == null || currentPanel() === panelsOn(index) - 1)
    )
      finish();
    stage(here, completedHere);
    draw();
    clearTimeout(timer);
    timer = window.setTimeout(() => void record().catch(() => {}), strip || pdf ? 180 : 40);
  }
  /** Settles once the page has moved, or was there already. */
  const arrived = () =>
    new Promise<void>((resolve) => {
      landed.push(resolve);
      setTimeout(resolve, 1000);
    });
  function remember(loc: ProgressLocator) {
    userScroll = false;
    returning ??= loc;
    turns = 0;
    jumping = true;
    draw();
  }
  // A place someone was at, down to the line. A page picked from a list has no such offset.
  function resumePdf(loc: ProgressLocator) {
    if (zoom <= 1.01 && loc.canonical.startsWith('p:')) return pdf!.goTo(pageIndex(loc, count) + 1);
    pdf!.goToFraction(loc.fraction);
    // On a screen of another shape the same fraction can fall on a neighbouring page.
    if (!loc.canonical.startsWith('koreader:') && pdf!.getPosition().page !== pageIndex(loc, count) + 1)
      pdf!.goTo(pageIndex(loc, count) + 1);
  }
  function jump(loc: ProgressLocator, rememberPlace = true, exact = false) {
    userScroll = false;
    if (rememberPlace) remember(here);
    if (comic) comic.goTo(pageIndex(loc, count));
    if (scroll) scroll.goTo(loc.fraction);
    if (pdf) {
      if (exact) resumePdf(loc);
      else pdf.goTo(pageIndex(loc, count) + 1);
    }
    if (book)
      book.frame.send({
        type: 'go-to',
        target:
          loc.canonical && !loc.canonical.startsWith('koreader:')
            ? { position: loc.canonical }
            : { fraction: loc.fraction },
      });
    hidePanel();
  }
  function page(i: number) {
    return { canonical: 'p:' + i, fraction: i / Math.max(1, count - 1) };
  }
  slider.oninput = () => $('.scrub .edge').style.setProperty('--at', String(+slider.value / 1000));
  slider.onchange = () => {
    const f = +slider.value / 1000;
    jump(strip || book ? { canonical: '', fraction: f } : page(Math.round(f * (count - 1))));
  };
  async function changeMark(loc: ProgressLocator) {
    const found = marks.find((mark) => mark.canonical === loc.canonical);
    const words = book?.text.opened()?.view.lastLocation?.range?.toString().replaceAll('\u00ad', '');
    const name = markName(place(loc).replace('p. ', 'Page '), chapterHere(), words);
    let next: Bookmark[];
    if (remote) {
      if (found) await Promise.all(found.ids!.map((key) => store.deleteHighlight(key)));
      else await store.addBookmark(id, loc, name);
      next = await store.listBookmarks(id);
      send();
    } else {
      next = found
        ? marks.filter((mark) => mark !== found)
        : [...marks, { ...loc, name }].sort((a, b) => a.fraction - b.fraction);
    }
    await put(marksKey, next);
    if (disposed || locked) return;
    marks = next;
    markChannel.postMessage(id);
    draw();
    if (!panel.hidden && panel.ariaLabel === 'Bookmarks') bookmarks();
  }
  $('#mark').onclick = action(() => changeMark(here));
  $('#back').onclick = action(back);
  $('.reveal').onclick = toggle;
  document
    .querySelectorAll<HTMLButtonElement>('.demo button')
    .forEach((button) => (button.onclick = action(() => open(demo[+button.value]))));
  const toggleChip = () => {
    floating.innerHTML = `<button class="chip">Reading ${rtl ? 'right to left' : 'left to right'} · <u>Change</u></button>`;
    $('button', floating).onclick = action(changeDirection);
  };
  async function changeDirection() {
    rtl = !rtl;
    if (b.local) {
      // On this device the two go together: manga reads from the right, a comic from the left.
      b.format = rtl ? 'manga' : 'comic';
      b.defaultDirection = rtl ? 'rtl' : 'ltr';
      await keep();
    }
    await pictures();
    draw();
    // The way back to an earlier page has the same spot, and is not offered again.
    if (!returning) toggleChip();
  }
  /** Kept for the next comic too, on this device. */
  function chooseView(view: PageView) {
    if (reconfiguring) return;
    guided = view === 'panels';
    if (pdf) {
      zoom = 1;
      pdf.setZoom(1);
      void pdf.setCropping(!guided && crop);
      showPdfPanel(0);
      $('#pdf').focus({ preventScroll: true });
    }
    guideAfterCover = false;
    settings[viewKey] = view;
    saveSettings();
    guide.ariaChecked = String(guided);
    host.dataset.guided = String(guided);
    comic?.guide(guided);
    panelChanged();
    draw();
  }
  guide.onclick = () => chooseView(guided ? 'page' : 'panels');
  const isCover = (i: number) => !i && count > 1 && !panelsOn(0);
  const pageSource = {
    worker: DecodeWorker,
    archiveFor,
    load: pageResponse,
    onRefused,
    onFailed: () => notice('This page could not be loaded.'),
  };
  async function pictures() {
    const kind = b.format as 'manga' | 'comic' | 'webtoon';
    const manifest = {
      id: kind,
      format: kind,
      // A cover is a picture, also when it has no colour: it gets dimmer at night, and is never turned.
      pages: pages.map((p, i) => ({ ...p, isGreyscale: p.isGreyscale && night && !isCover(i) })),
      direction: rtl ? ('rtl' as const) : ('ltr' as const),
    };
    if (strip) {
      scroll = new StripReader(
        host,
        manifest,
        {
          device: hardware.deviceClass,
          ...pageSource,
          pageUrl: (page) => displayPage(page, Math.ceil(innerWidth * devicePixelRatio)),
          startPage: 0,
          onBackCorner: revealAtTop,
          onToggleChrome: toggle,
          onProgress(anchor, _chapter, fraction, forward) {
            index = anchor.index;
            if (scroll && fraction !== undefined)
              move({ canonical: 'p:' + index, fraction }, forward && userScroll);
          },
        },
        new Probe(false),
      );
      if (resume) scroll.goTo(resume.fraction);
      putEnd(scroll.scroller);
      return;
    }
    if (reconfiguring) return;
    reconfiguring = true;
    // Another theme or margin is not another place.
    const startPanel = comic?.panel ?? null;
    try {
      await comic?.dispose();
      comic = undefined;
      if (disposed || locked) return;
      comic = await PagedReader.open(
        host,
        manifest,
        {
          device: spread ? hardware.deviceClass : 'phone',
          guided,
          crop,
          theme: theme(),
          backend: 'auto',
          enhance: plan.memoryBudget.allowSettledEnhancement,
          ...pageSource,
          pageUrl: displayPage,
          startPage: index,
          startPanel,
          ownsKey: (e) => e.target instanceof Element && !!e.target.closest(ownKeys(e.code)),
          onRest: drawArt,
          shifted,
          onToggleChrome: toggle,
          onDrag: () => controls(false),
          onGuidedChange: (on) => {
            guided = on;
            host.dataset.guided = String(guided);
            guide.ariaChecked = String(guided && panelsOn(index) > 0);
            if (comic) {
              panelChanged();
              draw();
            }
          },
          onPastEnd: pastEnd,
          onBackCorner: revealAtTop,
          onPanelTurn: (forward) => {
            controls(false);
            if (forward && index === count - 1 && comic?.panel === panelsOn(index) - 1) {
              finish();
              draw();
              void record().catch(() => {});
            }
          },
          onProgress: (n, total, forward) => {
            index = n;
            if (guideAfterCover && n > 0 && comic) {
              guideAfterCover = false;
              guided = true;
              host.dataset.guided = 'true';
              comic.guide(true);
            }
            const loc = page(n);
            if (comic?.view.includes(total - 1)) loc.fraction = 1;
            move(loc, forward);
            panelChanged();
          },
        },
        new Probe(false),
      );
      host.append(shades);
      host.dataset.guided = String(guided);
      const reportPanel = () => {
        const current = comic?.panel ?? null;
        host.dataset.panel = String(current);
        shade();
        if (disposed || locked) return;
        drawArt();
        spotted.textContent = spot();
        syncGuide();
        // The first step past it answers the chip.
        if (ready && current !== lastPanel && !returning) floating.replaceChildren();
        lastPanel = current;
      };
      lastPanel = comic.panel;
      host.onpointerup = reportPanel;
      // A second finger is a pinch, which leaves the panels.
      host.onpointerdown = (e) => {
        if (!e.isPrimary) shades.classList.remove('on');
      };
      // They are drawn again where the page comes to rest.
      host.onpointermove = (e) => {
        if (e.buttons && !side?.open) clearArt();
      };
      panelChanged = reportPanel;
      reportPanel();
      if (disposed) await comic.dispose();
    } finally {
      reconfiguring = false;
    }
  }
  async function documentFile() {
    if (blob) return blob;
    blob = b.storage
      ? await fileFor(b)
      : await (await (b.file ? fetch(b.file) : request(path + 'file'))).blob();
    return blob;
  }
  let pdfBytes: Promise<PdfSource> | undefined;
  const pdfDocument = () => pdfBytes ??= b.storage || b.file
    ? documentFile().then(pdfFile)
    : remotePdf(path + 'file', b.byteLength, events.signal);

  async function save() {
    const { storage, temporary } = await saveFile(await documentFile(), b.contentHash);
    const kept = storage !== 'memory';
    if (kept) {
      // Saved means it opens without a connection, and that takes more than the file.
      await prepare(format);
      if (format === 'epub' || format === 'pdf') await ensureEnglishPack(home(b)).catch(() => {});
      await put('saved:' + id, { storage, manifest: b.manifest, contentHash: b.contentHash });
    }
    b.storage = storage;
    await navigator.storage?.persist?.().catch(() => false);
    if (!disposed && !locked) {
      notice(
        !kept
          ? UNSAVED
          : temporary
            ? 'Saved for now. Private browsing forgets saved books when you close it.'
            : 'Saved on this device.',
      );
      if (!panel.hidden && panel.ariaLabel === 'Contents') contents();
    }
  }
  async function share(kindle: boolean) {
    const file = new File([await documentFile()], b.title + '.' + format, {
      type: format === 'pdf' ? 'application/pdf' : 'application/epub+zip',
    });
    if (navigator.canShare?.({ files: [file] })) await navigator.share({ files: [file], title: b.title });
    else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(file);
      urls.push(a.href);
      a.download = file.name;
      a.click();
      notice(kindle ? 'Choose the downloaded file in Send to Kindle.' : 'Open the downloaded file in Books.');
    }
  }
  function sheet(title: string, html: string, heading = title) {
    releaseSheet ??= sheetHistory(hidePanel);
    clearTimeout(openingTimer);
    side?.close();
    panel.classList.toggle('left', title !== 'Appearance');
    panel.dataset.kind = title;
    panel.hidden = false;
    panel.ariaLabel = title;
    panel.innerHTML = `<header><h2 class="heading">${heading}</h2><button class="icon-button" aria-label="Close">${icon('close')}</button></header>${html}`;
    $('header button', panel).onclick = hidePanel;
  }
  /** The contents and everything in the margin share a sheet. */
  const tabs = (now: string) =>
    `<div class="seg" role="group" aria-label="Show">${['Contents', 'Bookmarks', 'Margin'].map((name) => `<button type="button" data-tab="${name}" aria-pressed="${name === now}">${name}</button>`).join('')}</div>`;
  function bindTabs() {
    $('[data-tab=Contents]', panel).onclick = contents;
    $('[data-tab=Bookmarks]', panel).onclick = bookmarks;
    $('[data-tab=Margin]', panel).onclick = action(marginTab);
  }
  function bookmarks() {
    const marked = marks.some((mark) => mark.canonical === here.canonical);
    sheet(
      'Bookmarks',
      `${tabs('Bookmarks')}<div class="actions"><button id="mark-here">${icon('bookmark')}${marked ? 'Remove bookmark' : 'Bookmark this page'}</button></div>
      <div class="toc">${marks
        .map(
          (mark, i) => `<div class="mark-row">
      <button data-go="${i}"><span>${label(mark.name ?? place(mark))}</span></button>
      <button class="icon-button" data-delete="${i}" aria-label="Remove bookmark ${i + 1}">${icon('remove')}</button></div>`,
        )
        .join('')}</div>`,
      label(b.title),
    );
    bindTabs();
    $('#mark-here').onclick = action(() => changeMark(here));
    for (const el of panel.querySelectorAll<HTMLElement>('[data-go]'))
      el.onclick = () => jump(marks[Number(el.dataset.go)], true, true);
    for (const el of panel.querySelectorAll<HTMLElement>('[data-delete]'))
      el.onclick = action(() => changeMark(marks[Number(el.dataset.delete)]));
  }
  let searchPanel: HTMLElement | undefined;
  function find() {
    sheet('Search in book', '');
    if (searchPanel) {
      panel.append(searchPanel);
      $('input', searchPanel).focus();
      return;
    }
    searchPanel = document.createElement('section');
    searchPanel.style.display = 'contents';
    searchPanel.innerHTML = `<label class="search">${icon('search')}<input type="search" maxlength="240" autocomplete="off" aria-label="Search in book"></label><p role="status"></p><div class="toc"></div>`;
    panel.append(searchPanel);
    const input = $<HTMLInputElement>('input', panel);
    const status = $('[role=status]', panel),
      results = $('.toc', panel);
    const source = book
      ? book.search()
      : pdfSource(
          count,
          (n) => pdf!.pageText(n),
          (i) => (outlined ? toc.findLast((item) => Number(item.href) <= i)?.label : undefined),
        );
    input.focus();
    input.oninput = () => {
      search?.abort();
      const { signal } = (search = new AbortController());
      const query = input.value.trim();
      results.replaceChildren();
      status.textContent = query ? 'Searching…' : '';
      if (!query) return;
      const delay = window.setTimeout(async () => {
        try {
          const { hits, searchable, skipped } = await searchBook(source, query, signal, (hit) => {
            const button = document.createElement('button');
            button.className = 'hit';
            button.innerHTML = `<strong>${label(hit.label)}</strong><span>${esc(hit.before)}<mark>${esc(hit.match)}</mark>${esc(hit.after)}</span>`;
            button.onclick = async () => {
              const arrival = arrived();
              controls(false);
              returning = undefined;
              jump(
                typeof hit.target === 'number'
                  ? page(hit.target)
                  : { canonical: hit.target, fraction: here.fraction },
              );
              if (typeof hit.target === 'number') pdf?.showMatch(hit.target + 1, hit.start, hit.end);
              else {
                await arrival;
                if (!disposed) book?.showMatch(hit.target);
              }
            };
            results.append(button);
          });
          if (!signal.aborted)
            status.textContent = skipped
              ? 'Some pages could not be searched.'
              : !searchable && pdf
                ? 'This PDF has no searchable text'
                : hits === 200
                  ? 'First 200 matches'
                  : hits
                    ? hits + (hits === 1 ? ' match' : ' matches')
                    : 'No matches';
        } catch {
          if (!signal.aborted) status.textContent = 'Search is unavailable.';
        }
      }, 240);
      signal.addEventListener('abort', () => clearTimeout(delay), { once: true });
    };
  }
  async function marginTab() {
    await numberNotes();
    if (disposed || !side || panel.hidden || panel.ariaLabel === 'Appearance') return;
    sheet('Margin', tabs('Margin'), label(b.title));
    bindTabs();
    side.fillList(panel);
  }
  /** The entry of the list that this page is under. */
  function tocHere() {
    if (!book) return outlined ? toc.findLastIndex((item) => Number(item.href) <= index) : index;
    const item = book.text.opened()?.view.lastLocation?.tocItem;
    const same = toc.findIndex(({ href, label }) => href === item?.href && label === item?.label);
    return same < 0 ? toc.findIndex(({ href }) => href === item?.href) : same;
  }
  function contents() {
    const kept = b.storage && b.storage !== 'memory';
    const soFar = canAsk(b);
    const current = tocHere();
    sheet(
      'Contents',
      `${tabs('Contents')}<div class="toc">${toc.map((item, i) => `<button value="${i}" style="--depth:${Math.min(3, item.depth)}" ${i === current ? 'aria-current="true"' : ''}><span>${label(item.label)}</span></button>`).join('')}</div>
 <div class="actions">${soFar ? `<button id="so-far">${icon('ask')}${SO_FAR}</button>` : ''}${remote ? `<button id="save" ${kept ? 'disabled' : ''}>${icon('saved')}${kept ? 'Saved offline' : 'Save offline'}</button>` : ''}
 ${extra?.onManage && !demo.length ? `<button id="manage">${icon('note')}Manage</button>` : ''}
 ${book || pdf ? `${ui.showSendToKindle ? `<button id="kindle">${icon('kindle')}Send to Kindle</button>` : ''}<button id="apple">${icon('books')}Open in Apple Books</button>` : ''}
 <button id="restart">${icon('scan')}Start over</button>
 ${b.local || (remote && kept) ? `<button id="remove">${icon('remove')}${b.local ? 'Remove from device' : 'Remove offline copy'}</button>` : ''}</div>`,
      label(b.title),
    );
    const list = $('.toc', panel),
      now = list.querySelector<HTMLElement>('[aria-current]');
    if (now) list.scrollTop = now.offsetTop - (list.clientHeight - now.offsetHeight) / 2;
    bindTabs();
    if (soFar)
      $('#so-far').onclick = () => {
        hidePanel();
        side?.soFar({ editionHash: b.contentHash, format });
      };
    if (remote) $('#save').onclick = action(save);
    if ($('#remove')) $('#remove').onclick = action(() => remove(b));
    if ($('#apple')) $('#apple').onclick = action(() => share(false));
    if ($('#kindle')) $('#kindle').onclick = action(() => share(true));
    if ($('#manage')) $('#manage').onclick = () => extra!.onManage!(b);
    $('#restart').onclick = action(async () => {
      returning = undefined;
      jump({ canonical: '', fraction: 0 }, false);
      here = page(0);
      index = 0;
      if (book) here.canonical = '';
      ahead = undefined;
      furthest = here;
      furthestView = [];
      draw();
      completedHere = false;
      await Promise.all([record('restart'), put('ahead:' + id, 0)]);
    });
    panel.querySelectorAll<HTMLButtonElement>('.toc button').forEach(
      (button) =>
        (button.onclick = () => {
          const i = Number(button.value);
          if (book) {
            remember(here);
            book.frame.send({ type: 'go-to', target: { href: toc[i].href } });
            hidePanel();
          } else if (scroll) {
            // Parts differ in height, so only the measured layout knows where one begins.
            remember(here);
            scroll.goTo({ index: i, fraction: 0 });
            hidePanel();
          } else jump(page(pdf ? Number(toc[i].href) : i));
        }),
    );
  }
  const setting = (id: string, text: string, on: boolean) =>
    `<div class="setting">${text}<button id="${id}" class="switch" role="switch" aria-label="${text}" aria-checked="${on}"></button></div>`;
  const choice = (key: Choice, title: string, fallback: number) =>
    `<div class="setting"><span>${title}</span><div class="seg" role="group" aria-label="${title}">${choices[
      key
    ]
      .map(
        (text, i) =>
          `<button value="${i}" data-setting="${key}" aria-pressed="${i === chosen(key, fallback)}">${text}</button>`,
      )
      .join('')}</div></div>`;
  function refreshBookTheme() {
    if (!book) return;
    book.frame.send({ type: 'set-theme', theme: style() });
    book.tint();
    for (const { id: key, color, anchor } of side?.highlights ?? [])
      if (anchor.includes('cfiRange')) book.surface.draw(key, color, JSON.parse(anchor));
    drawMargins();
  }
  function appearance() {
    const flows = book && !book.text.opened()?.view.isFixedLayout;
    sheet(
      'Appearance',
      `<div class="group swatches">${['paper', 'warm', 'sepia', 'oled-dark'].map((name, i) => `<button value="${name}" aria-pressed="${theme() === name}"><i data-theme="${name}">Aa</i>${['Paper', 'Warm', 'Sepia', 'Dark'][i]}</button>`).join('')}</div>
 ${book ? `<div class="faces group">${['Literata', 'Newsreader', 'Atkinson', 'Inter'].map((name) => `<button data-face="${name.toLowerCase()}" aria-pressed="${face === name.toLowerCase()}">${name}</button>`).join('')}</div>` : ''}
 ${book || pdf ? `<div class="setting">${book ? 'Text size' : 'Zoom'}<div class="stepper"><button aria-label="Smaller">A</button><output>${book ? size : Math.round(zoom * 100) + '%'}</output><button aria-label="Larger">A</button></div></div>` : ''}
 ${flows ? choice('spacing', 'Line spacing', 1) + choice('gap', 'Margins', 1) + choice('alignment', 'Alignment', 0) + setting('scroll', 'Continuous scroll', scrolled) : ''}
 ${paged ? `${hardware.deviceClass !== 'phone' && !guided ? setting('spread', 'Two pages in landscape', spread) + setting('shift', 'Offset two-page spread', shifted) : ''}${setting('rtl', 'Right to left', rtl)}${theme() === 'oled-dark' && pages[index]?.isGreyscale ? setting('night', 'Night ink', night) : ''}` : ''}
 ${paged || pdf ? setting('crop', 'Trim margins', crop) : ''}`,
    );
    const update = async () => {
      saveSettings();
      if (paged) await pictures();
      if (book) {
        document.body.dataset.face = face;
        document.body.classList.toggle('scrolled', scrolled);
        // Laid out anew, every page has another number.
        pageLabels.clear();
        numbered.clear();
        refreshBookTheme();
      }
      if (pdf) {
        userScroll = false;
        pdf.setZoom(zoom);
        await pdf.setCropping(!guided && crop);
      }
      appearance();
    };
    for (const el of panel.querySelectorAll<HTMLButtonElement>('[data-setting]'))
      el.onclick = action(() => {
        settings[el.dataset.setting!] = Number(el.value);
        return update();
      });
    panel.querySelectorAll<HTMLButtonElement>('.swatches button').forEach(
      (el) =>
        (el.onclick = action(() => {
          paint(el.value);
          localStorage.setItem('readwan-theme', el.value);
        })),
    );
    panel.querySelectorAll<HTMLButtonElement>('.faces button').forEach(
      (el) =>
        (el.onclick = action(() => {
          face = readingFace(el.dataset.face);
          return update();
        })),
    );
    panel.querySelectorAll<HTMLButtonElement>('.stepper button').forEach(
      (el, i) =>
        (el.onclick = action(() => {
          const diff = i ? 1 : -1;
          if (book) {
            size = Math.max(14, Math.min(36, size + diff));
          } else {
            if (pdf && guided) chooseView('page');
            zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom + diff * 0.25));
          }
          return update();
        })),
    );
    for (const el of panel.querySelectorAll<HTMLButtonElement>('.switch'))
      el.onclick = action(() => {
        switch (el.id) {
          case 'rtl':
            return changeDirection().then(appearance);
          case 'scroll':
            scrolled = !scrolled;
            break;
          case 'shift':
            shifted = !shifted;
            break;
          case 'spread':
            spread = !spread;
            break;
          case 'night':
            night = !night;
            break;
          case 'crop':
            crop = !crop;
            break;
        }
        return update();
      });
  }

  /* ---------- the margin ---------- */

  const own = { editionHash: b.contentHash, format };
  const art = picturePages({
    get pages() {
      return pages;
    },
    strip,
    panel: (i) => (comic && comic.page === i ? comic.panel : null),
    viewport: () => (scroll ? scroll.scroller.clientHeight * scroll.layout.dpr : 0),
  });
  const papers = paperPages(
    async () => {
      const file = await pdfDocument();
      const [{ openPages }, worker] = await Promise.all([pdfViewer(), pdfWorker()]);
      return openPages(file, worker, pdfAsset);
    },
    () => count,
  );
  let sheetsOfPaper: ReturnType<typeof paper> | undefined, paperPop: Popover<PdfWords> | undefined;
  const direction = () => (rtl ? ('rtl' as const) : ('ltr' as const));
  const inView = camera(
    host,
    () => (comic && { comic, pages, crop, direction: direction() }) || undefined,
    events.signal,
  );
  function sheets(): Sheet[] {
    if (comic) return inView();
    const { clientHeight: height } = host;
    if (scroll) {
      const { boundaries, dpr, widthPx, leftPx } = scroll.layout;
      const top = scroll.scroller.scrollTop;
      return pages
        .map((_, i) => ({
          page: i,
          left: leftPx / dpr,
          top: boundaries[i] / dpr - top,
          width: widthPx / dpr,
          height: (boundaries[i + 1] - boundaries[i]) / dpr,
        }))
        .filter((one) => one.top < height && one.top + one.height > 0);
    }
    const around = host.getBoundingClientRect();
    return (pdf?.visiblePages() ?? [])
      .map(({ sheet: el, number }) => {
        const i = number - 1;
        const { left, top, width, height } = el.getBoundingClientRect();
        return { page: i, left: left - around.left, top: top - around.top, width, height };
      })
      .filter((one) => one.top < height && one.top + one.height > 0);
  }
  /** How much of the book has been on the screen up to there, to the end of the page. */
  function seen(at: ProgressLocator, near: number[]) {
    if (scroll) {
      const { boundaries, dpr } = scroll.layout;
      const { pageIndex: i, normRect } = art.visible(scroll.scroller.scrollTop * dpr, boundaries);
      return Math.max(at.fraction, (i + Math.min(1, normRect!.y + normRect!.h)) / count);
    }
    if (book)
      return at === here
        ? (book.text.opened()?.view.lastLocation?.fraction ?? at.fraction)
        : at.fraction + 1 / Math.max(1, count);
    return (Math.max(...near) + 1) / count;
  }
  /** A saved place may be in a chapter this screen has never laid out. */
  async function labelLimit() {
    const { canonical } = furthest;
    if (!book || !canonical.startsWith('epubcfi(') || pageLabels.has(canonical)) return;
    const page = await book.text.page({ ...own, locator: canonical }).catch(() => undefined);
    if (page && !disposed && !pageLabels.has(canonical)) {
      pageLabels.set(canonical, page);
      side?.readingChanged();
    }
  }
  function reading() {
    const at = readingLimit(here, returning, furthest);
    const i = pageIndex(at, count);
    const near =
      format === 'epub'
        ? [(pageLabels.get(at.canonical) ?? 0) - 1]
        : comic && at === here
          ? [...comic.view]
          : comic && furthestView.includes(i)
            ? [...furthestView]
            : [i];
    const page = strip ? undefined : format === 'epub' ? pageLabels.get(at.canonical) : Math.max(...near) + 1;
    return { currentPage: format === 'epub' ? pageLabels.get(here.canonical) : index + 1, canonical: at.canonical, page, near, fraction: at.fraction, seen: seen(at, near), label: place(at) };
  }
  const labelOf = (i: number) => (strip ? '' : 'p. ' + (i + 1));
  const panelAnchor = ({ page, box }: Picked): CompanionAnchor => {
    const { x, y, w, h } = box;
    return { ...own, pageIndex: page, normRect: { x, y, w, h }, placeLabel: labelOf(page) };
  };
  /** Two pages can be in view, so a passage of a book is asked for its own. */
  const wordsAnchor = async (words: Words): Promise<CompanionAnchor> => {
    const at =
      'page' in words
        ? (words.page as number)
        : await book!.text
            .page({ ...own, locator: JSON.stringify(words) })
            .catch(() => pageLabels.get(here.canonical));
    return {
      ...own,
      locator: JSON.stringify(words),
      quote: words.exactQuote,
      ...(at ? { pageIndex: at - 1 } : {}),
      placeLabel: at ? 'p. ' + at : place(here),
    };
  };
  const askAbout = <W extends Words>(): AskAbout<W> | undefined =>
    asks(b)
      ? (words, key, question) =>
          void wordsAnchor(words).then((anchor) => {
            if (disposed) return;
            if (question) side?.ask(anchor, key, question);
            else side?.about(anchor, key);
          })
      : undefined;
  /** Notes made as highlights say where they are only in their own way. */
  const numbered = new Map<string, number>();
  async function numberNotes() {
    if (!book) return;
    for (const one of side?.highlights ?? [])
      if (one.body && !numbered.has(one.id)) {
        const page = await book.text.page({ ...own, locator: one.anchor }).catch(() => undefined);
        if (page) numbered.set(one.id, page);
      }
  }
  function whereIs({ normRect, pageIndex: i, quote, locator }: CompanionAnchor) {
    if (normRect) return pick?.rect({ page: i!, box: normRect });
    if (comic && i !== undefined) return pick?.rect({ page: i, box: WHOLE_PAGE });
    if (!quote) return;
    if (book) return book.where(cfiOf({ ...own, locator }));
    return sheetsOfPaper?.surface.where(JSON.parse(locator!));
  }
  /** What fills the screen is not framed. There is nothing around it. */
  const framed = (anchor?: CompanionAnchor) => {
    const height = anchor?.normRect && whereIs(anchor)?.height;
    return anchor && height && (!strip || height < host.clientHeight * 0.95)
      ? { page: anchor.pageIndex!, box: anchor.normRect! }
      : undefined;
  };
  const clearArt = () => {
    host.querySelectorAll(':scope > .brace').forEach((one) => one.remove());
  };
  const keptHere = () => (side?.threads ?? []).filter((thread) => thread.turns.length);
  /** A brace at the outer edge of each panel something is written about. */
  function drawArt() {
    clearArt();
    if (!comic || !keptHere().some(({ anchor }) => anchor.normRect)) return;
    if (disposed || !comic.settled) return;
    for (const sheet of sheets())
      for (const { anchor } of keptHere()) {
        if (anchor.pageIndex !== sheet.page || !anchor.normRect) continue;
        const { x, y, w, h } = anchor.normRect,
          outer = x + w > 0.9 && x > 0.1;
        const look = `kept ${inverted(sheet.page) ? 'night-ink' : 'on-art'} ${outer ? 'flip' : ''}`;
        host.insertAdjacentHTML('beforeend', brace(look));
        Object.assign((host.lastElementChild as SVGElement).style, {
          left: sheet.left + (outer ? x + w + 0.008 : x - 0.03) * sheet.width + 'px',
          top: sheet.top + y * sheet.height + 'px',
          width: 0.022 * sheet.width + 'px',
          height: h * sheet.height + 'px',
        });
      }
  }
  const inverted = (i: number) =>
    night &&
    paged &&
    !isCover(i) &&
    resolveNightInkMode(format, !!pages[i]?.isGreyscale, theme()) === 'invert';
  /** Draws what is kept beside the text, and highlights that only came with their conversation. */
  function drawMargins() {
    if (!side) return;
    drawArt();
    const { highlights } = side;
    const surface = book?.surface ?? sheetsOfPaper?.surface;
    if (!surface) return;
    const kept = keptHere().filter(({ anchor }) => anchor.quote && anchor.locator);
    for (const { id: key, color, anchor } of kept)
      if (!highlights.some((one) => one.id === key))
        surface.draw(key, color ?? 'straw', JSON.parse(anchor.locator!));
    const noted = [
      ...kept.map(({ id: key, anchor }) => ({ key, words: JSON.parse(anchor.locator!) })),
      ...highlights
        .filter((one) => one.body && !kept.some((thread) => thread.id === one.id))
        .map((one) => ({ key: one.id, words: JSON.parse(one.anchor) })),
    ];
    book?.braces(noted.map(({ key, words }) => ({ id: key, cfi: words.cfiRange })));
    sheetsOfPaper?.braces(noted.map(({ words }) => words));
  }
  const bookSide: Pages = {
    reading,
    direction: () => (rtl || b.defaultDirection === 'rtl' ? 'rtl' : 'ltr'),
    evidence(about) {
      const { canonical, page, fraction } = reading();
      if (book) {
        const known = canonical && !canonical.startsWith('koreader:');
        return book.text.evidence(
          about,
          known ? canonical : book.text.opened()!.view.lastLocation!.cfi,
          page,
        );
      }
      if (pdf) return papers.evidence(about, { page: page ?? 1 }, canSee());
      return art.evidence(about, { page: page ?? 1, fraction });
    },
    where: whereIs,
    async go(anchor) {
      const { pageIndex: i = 0, normRect, locator, quote } = anchor;
      const at = whereIs(anchor);
      const seen = at && at.right > 0 && at.left < innerWidth && at.top >= 0 && at.top < innerHeight;
      hidePanel();
      if (seen || (comic && comic.view.includes(i))) return;
      const arrival = arrived();
      if (book) jump({ canonical: cfiOf(anchor), fraction: here.fraction });
      else if (scroll) {
        remember(here);
        scroll.goTo({ index: i, fraction: normRect?.y ?? 0 }, 80);
      } else if (pdf) {
        remember(here);
        const y = normRect?.y ?? (quote ? (JSON.parse(locator!) as PdfWords).rects[0][1] : 0);
        pdf.goTo(i + 1, Math.max(0, y - 0.1));
      } else jump(page(i));
      await arrival;
    },
    cite(n) {
      if (!book) return jump(page(Math.min(count, n) - 1));
      remember(here);
      book.frame.send({ type: 'go-to', target: book.text.target(n) });
    },
    picture: async (anchor) => (await (pdf ? papers : art).crop(anchor)).dataUrl,
    inverted: ({ pageIndex: i }) => inverted(i ?? 0),
    panelOf({ pageIndex: i = 0, normRect }) {
      const at = normRect && (pages[i]?.panels?.boxes ?? []).findIndex((box) => sameBox(box, normRect));
      return at === undefined || at < 0 ? undefined : at;
    },
    mark: async (anchor, color) =>
      ((book?.pop as Popover<Words> | undefined) ?? (paperPop as Popover<Words> | undefined))?.mark(
        JSON.parse(anchor.locator!),
        color,
      ),
    draw: ({ locator }, key, color) =>
      (book?.surface ?? sheetsOfPaper?.surface)?.draw(key, color, JSON.parse(locator!)),
    erase: (key) => (book?.surface ?? sheetsOfPaper?.surface)?.erase(key),
    frame(anchor) {
      if (anchor) hidePanel();
      const at = framed(anchor);
      maybe('#pop')?.toggleAttribute('hidden', true);
      if (anchor) (book?.surface ?? sheetsOfPaper?.surface)?.unselect();
      pick?.show(at);
    },
    anchorOf(highlight) {
      const words = JSON.parse(highlight.anchor);
      const at: number | undefined = words.page ?? numbered.get(highlight.id);
      return {
        ...own,
        locator: highlight.anchor,
        quote: highlight.quote,
        ...(at ? { pageIndex: at - 1, placeLabel: 'p. ' + at } : {}),
      };
    },
    edit: ({ id: key, anchor }) =>
      void ((book?.pop as Popover<Words> | undefined) ?? (paperPop as Popover<Words> | undefined))
        ?.edit(JSON.parse(anchor), key)
        .catch(() => notice()),
    changed() {
      if (!side) return;
      book?.surface.hold(side.open);
      drawMargins();
      if (!panel.hidden && panel.ariaLabel === 'Margin') void marginTab().catch(() => {});
    },
    connect,
  };
  const wordsOf = (key: string) => side!.threads.find((thread) => thread.id === key)!.anchor;
  const canSee = () => !!asked.status?.supportsVision;
  /** Offers what can be done with a panel that is held. */
  function offerPanel(picked: Picked, frame: DOMRect) {
    const anchor = panelAnchor(picked);
    const kept = keptHere().find(
      (thread) =>
        thread.anchor.pageIndex === picked.page &&
        thread.anchor.normRect &&
        sameBox(thread.anchor.normRect, picked.box),
    );
    if (kept) return side?.about(kept.anchor, kept.id);
    controls(false);
    hidePanel();
    const box = $('#pop');
    box.className = 'sheet pop bar';
    box.role = 'dialog';
    box.ariaLabel = pdf ? 'This part of the page' : 'This panel';
    box.innerHTML = `<div class="inks"><button type="button" class="text" id="note">Note</button>${canAsk(b) ? '<button type="button" class="text" data-ask="' + SAYS + '">Read text</button><button type="button" class="text" data-ask="' + HAPPENS + '">' + (pdf ? 'Explain this' : 'Explain panel') + '</button>' : ''}</div>`;
    box.hidden = false;
    placeBeside(box, frame);
    $('#note').onclick = () => {
      side?.about(anchor);
      side?.write();
    };
    for (const ask of box.querySelectorAll<HTMLElement>('[data-ask]'))
      ask.onclick = () => side?.ask(anchor, undefined, ask.dataset.ask!);
  }
  /** Ask, beside the bookmark: about this page, the panel being read, or what shows of a strip. */
  function askHere() {
    if (scroll) {
      const { boundaries, dpr } = scroll.layout;
      return side?.about({
        ...own,
        ...art.visible(scroll.scroller.scrollTop * dpr, boundaries),
        placeLabel: '',
      });
    }
    const active = comic?.panel;
    if (comic && active != null) {
      const box = confidentPanels(pages[comic.page].panels)![active];
      return side?.about({ ...panelAnchor({ page: comic.page, box }), panelId: String(active) });
    }
    const i = book ? (pageLabels.get(here.canonical) ?? 0) - 1 : (comic?.page ?? pageIndex(here, count));
    const same = keptHere().find(({ anchor }) => subjectOf(anchor) === 'page' && anchor.pageIndex === i);
    side?.about(
      same?.anchor ?? {
        ...own,
        ...(i < 0 ? {} : { pageIndex: i }),
        ...(book ? { locator: here.canonical } : {}),
        placeLabel: place(here),
      },
    );
  }
  function drawAsk() {
    const shown = maybe('.ask-page');
    if (!asks(b)) return shown?.remove();
    if (shown || !side) return;
    $('.hud .tools').insertAdjacentHTML(
      'afterbegin',
      `<button type="button" class="ask-page">${icon('ask')}Ask</button>`,
    );
    $('.ask-page').onclick = () => {
      askHere();
      // Keep the other top bar choices reachable while asking about the page.
      controls(true);
    };
  }
  const dismissAll = () => (side?.open ? side.away() : !pop?.writing() && !!pop?.dismiss());
  async function startMargin() {
    if (!locked && navigator.locks)
      void loadPack(home(b), 'en').then(
        (words) => (lexicon = words),
        () => {},
      );
    if (!book)
      pick = picking(
        host,
        {
          sheets,
          panels: (i) => pages[i]?.panels ?? null,
          size: (sheet) =>
            strip
              ? [0.92, Math.min(1, (host.clientHeight * 0.45) / sheet.height)]
              : pdf
                ? [0.84, 0.22]
                : [0.6, 0.3],
          context: (): InteractionContext => ({
            format,
            mode: strip ? 'scroll' : guided ? 'guided' : 'paged',
            direction: direction(),
            deviceClass: hardware.deviceClass,
            isZoomed: false,
            isFlinging: false,
            hasTextSelection: false,
            footnoteOpen: false,
            hasConfidentPanels: false,
          }),
          // Words answer to being held themselves: the browser selects them.
          taken: (target) => !!pdf && !!target.closest('.textLayer span'),
          covered: () => !!side?.open || (!pick?.held() && !maybe('#pop')?.hidden),
          uncover: dismissAll,
          chosen: offerPanel,
          dropped: () => void maybe('#pop')?.toggleAttribute('hidden', true),
        },
        events.signal,
      );
    if (pdf) {
      sheetsOfPaper = paper(
        host,
        (words) => {
          if (side?.open || paperPop!.writing()) return;
          if (words) paperPop!.choose(words);
          else if (!paperPop!.writingForm() && !pick?.held()) paperPop!.dismiss();
        },
        events.signal,
      );
      paperPop = popover(b, sheetsOfPaper.surface, () => lexicon, askAbout);
      pop = paperPop;
    }
    await labelLimit();
    side = await margin(b, host, bookSide, events.signal);
    for (const { id: key, color, anchor } of pdf ? side.highlights : [])
      if (anchor.includes('"rects"')) sheetsOfPaper!.surface.draw(key, color, JSON.parse(anchor));
    drawMargins();
    drawAsk();
    addEventListener('asking', drawAsk, { signal: events.signal });
    addEventListener(
      'resize',
      () =>
        requestAnimationFrame(() => {
          if (disposed) return;
          pick?.draw();
          side?.layout();
          drawMargins();
        }),
      { signal: events.signal },
    );
  }

  if ($('#find')) $('#find').onclick = find;
  $('.aa').onclick = appearance;
  addEventListener(
    'themechange',
    () => {
      comic?.setTheme(theme());
      refreshBookTheme();
      if (comic) drawArt();
      if (!panel.hidden && panel.ariaLabel === 'Appearance') appearance();
    },
    { signal: events.signal },
  );
  $('.hud .title').onclick = contents;
  let pdfStep = 0;
  // A neighboring preview can reveal the switch, but only the page being
  // read can start Guided View. Later pages inherit the reader's choice.
  function enterPdfPage(at: number) {
    if (!guided && panelsOn(index) && defaultView(true) === 'panels') {
      guided = true;
      zoom = 1;
      pdf!.setZoom(1);
      void pdf!.setCropping(false);
    }
    host.dataset.guided = String(guided);
    showPdfPanel(at);
  }
  function showPdfPanel(at: number) {
    pdfStep = at;
    const boxes = guided && detection?.boxes(index);
    pdfPanel = boxes ? (at < 0 ? boxes.length - 1 : at) : null;
    pdf!.guide(guided, boxes && pdfPanel != null ? boxes[pdfPanel] : undefined);
    host.dataset.panel = String(pdfPanel);
    shades.classList.toggle('on', pdfPanel != null);
    spotted.textContent = spot();
    syncGuide();
  }
  // Keep one early turn while the linearized cover is visible and PDF.js
  // is still checking the full document. Replay against the real page.
  let pendingTurn: Parameters<typeof resolveGesture>[1] | undefined;
  function pdfAction(input: Parameters<typeof resolveGesture>[1]) {
    const a = resolveGesture(
      {
        format: 'pdf',
        mode: guided ? 'guided' : 'paged',
        deviceClass: hardware.deviceClass,
        isFlinging: false,
        isZoomed: zoom > 1,
        hasTextSelection: !!getSelection()?.toString(),
        footnoteOpen: false,
        direction: guided ? direction() : 'ltr',
        hasConfidentPanels: pdfPanel != null,
      },
      input,
    );
    if (a === 'toggle_chrome') toggle();
    if (a === 'turn_next' || a === 'turn_prev' || a === 'panel_next' || a === 'panel_prev') {
      if (!ready) {
        pendingTurn = input;
        return;
      }
      scrolling();
      const step = a === 'turn_next' || a === 'panel_next' ? 1 : -1;
      const next = (pdfPanel ?? -1) + step;
      if (pdfPanel != null && next >= 0 && next < panelsOn(index)) {
        showPdfPanel(next);
        if (step > 0 && index === count - 1 && next === panelsOn(index) - 1) {
          finish();
          void record().catch(() => {});
        }
      } else if (guided && step > 0 && index === count - 1) pastEnd();
      else pdf?.turnPage(step);
    }
    if (a === 'toggle_zoom' || a === 'zoom_reset') {
      pdf?.setZoom((zoom = zoom === 1 ? 2 : 1));
      saveSettings();
    }
    if (a === 'first_page' || a === 'last_page') pdf?.goToFraction(a === 'first_page' ? 0 : 1);
  }
  function escape() {
    if (viewing) {
      book?.frame.send({ type: 'close-illustration' });
      return true;
    }
    if (side?.close()) return true;
    if (!panel.hidden) {
      hidePanel();
      return true;
    }
    if (leaveEnd() || pick?.drop() || pop?.dismiss()) return true;
    const dialog = [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].at(-1);
    if (dialog) dialog.requestClose();
    else if (pdf && guided) chooseView('page');
    else if ((pdf && zoom > 1) || (comic && comic.panel === null && comic.zoom > 1)) return false;
    else void back();
    return true;
  }
  addEventListener(
    'message',
    (event) => {
      if (
        book &&
        event.source === book.frame.element.contentWindow &&
        event.origin === location.origin &&
        event.data?.type === 'escape' &&
        !locked &&
        host.isConnected
      )
        escape();
    },
    { signal: events.signal },
  );
  addEventListener(
    'keydown',
    (e) => {
      if (!e.defaultPrevented && readerKey(e) === 'Escape' && escape()) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      if (viewing && ['ArrowLeft', 'ArrowRight', 'Space'].includes(e.code)) {
        // The picture has its own keys. These arrive when the focus stayed out here.
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (side?.key(e)) return e.stopImmediatePropagation();
      if (!end.hidden && panel.hidden) {
        if (e.target instanceof Element && e.target.closest('button')) return;
        if (!['ArrowLeft', 'ArrowRight', 'Space'].includes(e.code)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (e.code === (rtl ? 'ArrowRight' : 'ArrowLeft')) leaveEnd();
        return;
      }
      if (e.target instanceof Element && e.target.closest(ownKeys(e.code))) return;
      // Nothing turns while a panel is held.
      if (pick?.held()) return e.stopImmediatePropagation();
      const key = readerKey(e);
      if (!key || e.defaultPrevented || comic || !panel.hidden) return;
      e.preventDefault();
      if (pdf) return pdfAction({ kind: 'key', key });
      const action = resolveGesture(
        {
          format,
          mode: 'paged',
          direction: book?.direction() ?? direction(),
          deviceClass: hardware.deviceClass,
          isZoomed: false,
          isFlinging: false,
          hasTextSelection: false,
          footnoteOpen: false,
          hasConfidentPanels: false,
        },
        { kind: 'key', key },
      );
      if (action === 'toggle_chrome') toggle();
      if (action === 'first_page' || action === 'last_page') {
        const fraction = action === 'first_page' ? 0 : 1;
        book?.frame.send({ type: 'go-to', target: { fraction } });
        scroll?.goTo(fraction);
      }
      if (action === 'turn_prev' || action === 'turn_next') {
        const step = action === 'turn_next' ? 1 : -1;
        book?.frame.send({ type: 'turn', direction: step });
        if (scroll) scroll.scroller.scrollBy(0, step * scroll.scroller.clientHeight * 0.9);
      }
    },
    { signal: events.signal, capture: true },
  );
  addEventListener('keydown', () => requestAnimationFrame(() => panelChanged()), { signal: events.signal });
  addEventListener('keyup', () => panelChanged(), { signal: events.signal });
  const flush = () => {
    if (timer && !locked) void record().catch(() => {});
  };
  // Reading done on another device can arrive while the book is open.
  const synced = async () => {
    if (remote && ready && !locked) {
      const next = await store.listBookmarks(id);
      if (!disposed && !locked && JSON.stringify(next) !== JSON.stringify(marks)) {
        marks = next;
        await put(marksKey, next);
        if (!disposed && host.isConnected) {
          draw();
          if (!panel.hidden && panel.ariaLabel === 'Bookmarks') bookmarks();
        }
      }
    }
    const latest = ready && !locked ? await store.getProgress(id) : null;
    if (!latest || disposed || latest.furthestLocator.fraction <= furthest.fraction) return;
    const found = furtherAhead({ ...latest, resumeLocator: here }, furthest.fraction);
    furthest = latest.furthestLocator;
    furthestView = [];
    side?.readingChanged();
    void labelLimit();
    if (!found) return;
    ahead = found;
    drawOffer();
  };
  addEventListener('synced', () => void synced().catch(() => {}), { signal: events.signal });
  addEventListener('pagehide', flush, { signal: events.signal });
  document.addEventListener(
    'visibilitychange',
    () => {
      if (document.hidden) flush();
    },
    { signal: events.signal },
  );
  const dispose = async () => {
    disposed = true;
    releasePicture?.();
    hidePanel();
    clearTimeout(openingTimer);
    search?.abort();
    markChannel.close();
    side?.close();
    events.abort();
    clearArt();
    delete document.body.dataset.face;
    delete document.body.dataset.format;
    void papers.close();
    if (timer && !locked) await record().catch(() => {});
    else await saving;
    // PDF cancellation starts synchronously. Its worker can finish shutting down off the shelf path.
    void pdf?.destroy().catch(() => {});
    await Promise.all([comic?.dispose(), scroll?.dispose(), book?.close()]);
    urls.forEach((url) => {
      releaseArchive(url);
      URL.revokeObjectURL(url);
    });
  };
  try {
    if (paged || strip) {
      if (remote && !b.manifest) {
        b.manifest = await api(path + 'manifest');
        if (b.storage && b.manifest && b.manifest.contentHash !== b.contentHash) {
          b.storage = undefined;
          b.contentHash = own.editionHash = b.manifest.contentHash;
        }
      }
      pages = await source(b, b.storage || b.file ? await documentFile() : undefined, urls);
      count = b.pageCount = pages.length;
      index = pageIndex(resume, count);
      if (paged) {
        const known = pages.some((_, i) => panelsOn(i));
        views.hidden = !known;
        const first = index === 0 && confidentPanels(pages[0]?.panels ?? null)?.[0];
        const aspect = first ? (first.w * pages[0].w) / (first.h * pages[0].h) : undefined;
        guided = defaultView(known, aspect) === 'panels';
        guideAfterCover = !guided && defaultView(known) === 'panels';
        guide.ariaChecked = String(guided);
      }
      await pictures();
    } else if (plan.engine === 'bounded-pdf-tiles') {
      const boot = pdfWorker();
      const [file, { PdfViewer, pdfFrontMatter, pdfPanels }, worker] = await Promise.all([pdfDocument(), pdfViewer(), boot])
        .catch((error) => {
          void boot.then((port) => port.terminate(), () => {});
          throw error;
        });
      // The service worker answers for these when there is no connection. Not every window has one,
      // and a disconnected WebKit does not ask it.
      const apart = holdsPdfAssets() && (!navigator.onLine || !navigator.serviceWorker?.controller);
      host.innerHTML = '<div id="pdf" tabindex="0" aria-label="Pages"></div>';
      // Keep the entire fitted page between the bars even on a landscape
      // tablet. Scaling only the visible sheet keeps the scroll slots fixed.
      const fitControls = () => {
        const top = $('.hud.top').offsetHeight + (maybe('.demo')?.offsetHeight ?? 0);
        const bottom = $('.hud.bottom').offsetHeight;
        host.style.setProperty('--paper-shift', (top - bottom) / 2 + 'px');
        host.style.setProperty('--paper-room', String(Math.max(1, host.clientHeight - top - bottom)));
      };
      fitControls();
      addEventListener('resize', fitControls, { signal: events.signal });
      detection = pdfPanels(rtl, events.signal, (i) => {
        if (disposed || locked) return;
        if (views.hidden && panelsOn(i)) {
          views.hidden = false;
          fitControls();
          syncGuide();
        }
        if (i === index) enterPdfPage(pdfStep);
      });
      host.append(shades);
      pdf = new PdfViewer({
        onPreview: () => {
          if (!locked && host.isConnected) $('.busy')?.remove();
        },
        onFrame: spotlight,
        onExitGuide: () => chooseView('page'),
        onSwipe: (delta) => pdfAction({ kind: 'swipe', axis: 'horizontal', delta }),
        scroller: $('#pdf'),
        pageWidth: paperWidth,
        skipMetadata: remote || !!resume || !!b.described,
        onCanvas: (element, canvas, number) => {
          void detection!.probe(number - 1, canvas);
          const small = document.createElement('canvas');
          small.width = small.height = 32;
          const context = small.getContext('2d', { willReadFrequently: true })!;
          context.drawImage(canvas, 0, 0, 32, 32);
          element.classList.toggle('printed', printed(context.getImageData(0, 0, 32, 32).data));
        },
        worker,
        assetsUrl: location.origin + '/assets/pdf/',
        readAsset: apart ? pdfAsset : undefined,
        onMove: (n, offset, fraction) => {
          if (index !== n - 1) {
            const backward = n - 1 < index;
            index = n - 1;
            enterPdfPage(backward ? -1 : 0);
          }
          move({ canonical: 'p:' + (n - 1), fraction }, userScroll && fraction > here.fraction);
        },
        onZoom: (value) => {
          zoom = value;
          saveSettings();
          userScroll = false;
        },
        onTap: (e) => {
          if (revealAtTop(e)) return;
          const marked = sheetsOfPaper?.markAt(e.clientX, e.clientY);
          const highlight = side?.highlights.find((one) => one.id === marked);
          if (marked && getSelection()?.isCollapsed) {
            if (side!.has(marked)) side!.about(wordsOf(marked), marked);
            else if (highlight) void paperPop!.open(JSON.parse(highlight.anchor), marked);
            return;
          }
          const zone = tapZone(e.clientX, innerWidth),
            inInertEdgeGutter = inEdgeGutter(e.clientX, innerWidth);
          pdfAction({ kind: 'tap', zone, inInertEdgeGutter });
        },
      });
      host.dataset.guided = 'false';
      host.dataset.panel = 'null';
      const startPage = resume ? pageIndex(resume, count) + 1 : b.openingPage;
      const opened = await pdf.open(file, startPage);
      if (locked || !host.isConnected) throw Error();
      $('.busy')?.remove();
      count = b.pageCount = opened.pages;
      pdf.setZoom(zoom);
      await pdf.setCropping(!guided && crop);
      putEnd($('#pdf'));
      if (resume) {
        resumePdf(resume);
        here = resume;
        index = pageIndex(resume, count);
      }
      // Page numbers work immediately. A slow outline must never delay a turn
      // or move a reader who has already started reading.
      const viewer = pdf;
      const firstEntries = Promise.withResolvers<{ href: string }[]>();
      void viewer.outline(firstEntries.resolve).catch(() => []).then((items) => {
        firstEntries.resolve(items);
        if (disposed || !host.isConnected || !items.length) return;
        toc = items;
        outlined = true;
        if (ready) draw();
        if (!panel.hidden && panel.ariaLabel === 'Contents') contents();
      });
      if (!resume && !b.openingPage) {
        const title = b.title;
        const initial = here;
        const openingPage = pdfFrontMatter(title, count, viewer.pageText.bind(viewer)).then(async (front) => {
          if (!front) return;
          // Only a verified title after a distribution notice can use a
          // nearby preface. Its destination may arrive after the page text.
          const entries = front.cover === 1 ? [] : await firstEntries.promise;
          const opening = await pdfOpeningPage(entries, count, undefined, async () => front);
          if (
            !disposed &&
            host.isConnected &&
            !userScroll &&
            initial.canonical === here.canonical &&
            initial.fraction === here.fraction &&
            !index
          )
            viewer.goTo(opening);
        }).catch(() => {});
        // A newly admitted local book has no server-provided opening page.
        // Record the title page once, without saving a transient place on its notice.
        if (b.local) await openingPage;
      }
    } else {
      book = await epub(
        host,
        b,
        await documentFile(),
        resume,
        style(),
        (event) => {
          if (disposed || locked) return;
          if (event.type === 'opened') toc = event.toc;
          if (event.type === 'start-offer') {
            const chip = $('#start');
            chip.innerHTML = `<button class="chip" style="max-width:100%;white-space:normal">Title Page · Jump to ${label(event.label)}</button>`;
            $('button', chip).onclick = () => {
              remember(here);
              book?.frame.send({ type: 'go-to', target: { href: event.href } });
              chip.replaceChildren();
            };
          }
          if (event.type === 'moved') {
            const prevCount = count;
            const prevPage = pageLabels.get(event.position);
            if (event.totalPages) {
              totalReported = count = b.pageCount = event.totalPages;
            }
            chapter = event.chapterTitle ?? '';
            minutes = event.minutesLeftInChapter ?? 0;
            if (event.page) {
              pageLabels.set(event.position, event.page);
              index = event.page - 1;
            }
            if (count) extra?.onPageCount?.(id, count, event.page, event.position, book?.screens());
            if (event.turned && !landed.length) side?.close();
            move({ canonical: event.position, fraction: event.fraction }, event.reading, !!event.turned);
            if (ready && (count !== prevCount || (event.page && event.page !== prevPage))) draw();
            drawMargins();
          }
          if (event.type === 'jumped') remember({ ...previous, canonical: event.from });
          if (event.type === 'toggle-chrome') toggle();
          if (event.type === 'hide-chrome') controls(false);
          if (event.type === 'illustration') {
            viewing = event.open;
            document.body.classList.toggle('viewing', viewing);
            if (viewing) {
              hidePanel();
              side?.close();
              releasePicture ??= sheetHistory(() => book?.frame.send({ type: 'close-illustration' }));
            } else {
              releasePicture?.();
              releasePicture = undefined;
            }
          }
        },
        () => lexicon,
        askAbout,
        {
          open: () => !!side?.open,
          away: () => !!side?.open && (side.away() || true),
          show(key) {
            if (!side?.has(key)) return false;
            side.about(wordsOf(key), key);
            return true;
          },
        },
      );
      pop = book.pop;
      document.body.dataset.face = face;
      document.body.classList.toggle('scrolled', scrolled && !book.text.opened()?.view.isFixedLayout);
      const { view } = book.text.opened()!;
      (view as unknown as EventTarget).addEventListener('past-end', pastEnd);
    }
    if (!book) extra?.onPageCount?.(id, count);
    if (!book && !toc.length)
      toc = Array.from({ length: count }, (_, i) => ({
        label: (strip ? 'Part ' : 'Page ') + (i + 1),
        href: String(i),
        depth: 0,
      }));
    if (locked || !host.isConnected) throw Error();
    ready = true;
    $('.busy')?.remove();
    await startMargin();
    if (locked || !host.isConnected) throw Error();
    draw();
    host.dataset.ready = 'true';
    if (pendingTurn) pdfAction(pendingTurn);
    if (format === 'manga' || (b.local && paged)) toggleChip();
    controls(true);
    openingTimer = window.setTimeout(() => controls(false), resume ? 1800 : 3000);
    const keepOpen = () => clearTimeout(openingTimer);
    for (const bar of document.querySelectorAll('.hud, .demo')) {
      bar.addEventListener('pointerdown', keepOpen, { signal: events.signal });
      bar.addEventListener('focusin', keepOpen, { signal: events.signal });
    }
    if (!resume) await record();
    else await put('time:' + id, Date.now());
    return dispose;
  } catch (e) {
    await dispose();
    throw e;
  }
}
