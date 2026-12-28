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
import { PagedReader } from '../../spikes/visual/src/engine/paged.ts';
import { StripReader } from '../../spikes/visual/src/engine/strip.ts';
import { Probe } from '../../spikes/visual/src/engine/probe.ts';
import { inEdgeGutter, tapZone } from '../../spikes/visual/src/rules/gestures.ts';
import { framePanel } from '../../spikes/visual/src/rules/camera.ts';
import { confidentPanels, placeView, WHOLE_PAGE } from '../../spikes/visual/src/rules/views.ts';
import type { FixturePage } from '../../spikes/visual/src/fixtures/spec.ts';
import type { ThemeSettings, TocEntry } from '../../spikes/literary/src/bridge.ts';
import type { PdfViewer } from '../../spikes/literary/pdf-viewer.ts';
import { device } from './device';
import { epub } from './epub';
import { bytesOf } from './bytes';
import { holdsPdfAssets, pdfAsset, pdfViewer, pdfWorker, prepare } from './runtime';
import { source, releaseArchive } from './visual';
import {
  aheadBy,
  furtherAhead,
  openingView,
  pageIndex,
  pagesLeft,
  sameBox,
  SO_FAR,
  subjectOf,
  type PageView,
} from './rules';
import { asks, connected, home, known as asked } from './asking';
import { brace, margin, type Margin, type Pages } from './companion-ui';
import { camera } from './camera';
import { picking, type Picked, type Sheet } from './pick';
import { askButton, place as placeBeside, popover, type AskAbout, type Popover, type Words } from './popover';
import { cfiOf, paperPages, picturePages, type PdfWords } from './evidence';
import { paper } from './paper';
import { ensureEnglishPack, loadPack, type Lexicon } from './dictionary/index.ts';
import { api, locked, request, send, sync } from './network';
import { store, fileFor, saveFile, get, put, type Book } from './storage';
import { $, action, edge, esc, icon, label, maybe, notice, paint, theme, UNSAVED } from './ui';
import { names } from './shelf';

// Added to the engine by vite.config.ts.
declare module '../../spikes/visual/src/engine/paged.ts' {
  interface PagedReader {
    guide(on: boolean): void;
  }
  interface PagedOptions {
    startPanel: number | null;
  }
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
) {
  const { editionId: id, format } = b;
  const remote = !b.local && !b.file;
  const hardware = device();
  const plan = resolveReaderRuntimePlan(format, format === 'webtoon' ? 'scroll' : 'paged', hardware);
  const paged = plan.engine === 'gpu-canvas',
    strip = plan.engine === 'native-webtoon-strip';
  const path = 'editions/' + id + '/';
  let rtl = b.defaultDirection === 'rtl',
    guided = false,
    spread = true,
    night = true,
    crop = false,
    zoom = 1;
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
  let pages: FixturePage[] = [],
    toc: TocEntry[] = [],
    blob: Blob | undefined;
  const urls: string[] = [],
    events = new AbortController();
  let ready = false,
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
  // Manga says which way it reads instead.
  let told = format === 'manga';
  const viewKey = 'readwan-view-' + format;
  let face = localStorage.getItem('face') ?? 'literata',
    size = Number(localStorage.getItem('size') ?? 19);
  const style = (): ThemeSettings => ({
    name: theme(),
    fontSize: size,
    fontFamily: face as ThemeSettings['fontFamily'],
  });

  document.body.className = 'reader' + (demo.length ? ' has-demo' : '');
  document.body.innerHTML = `
 ${demo.length ? `<header class="demo"><div class="seg">${demo.map((item, i) => `<button value="${i}" aria-pressed="${item === b}">${names[item.format]}</button>`).join('')}</div></header>` : ''}
 <main id="stage" data-engine="${plan.engine}"></main><div class="busy" role="status">Opening…</div>
 <button class="reveal">Show controls</button><div class="ribbon" hidden></div>
 <header class="hud top"><div><button id="back" class="icon-button" aria-label="Back">${icon('back')}</button></div>
 <button class="title" aria-label="Contents"><strong>${label(b.title)}</strong><span>Contents</span></button>
 <div class="tools"><button class="icon-button" id="mark" aria-label="Bookmark">${icon('bookmark')}</button><button class="icon-button aa" aria-label="Appearance">Aa</button></div></header>
 <footer class="hud bottom"><div class="seg views" role="group" aria-label="How to read the page" hidden><button value="panels">${icon('panels')}Panel by panel</button><button value="page">${icon('page')}Full page</button></div><div class="scrub">${edge(0, rtl)}<input type="range" min="0" max="1000" value="0" aria-label="Reading position"></div><div class="scrub-label num"><span></span><span></span></div></footer>
 <div class="float"><div id="ahead" class="chip" hidden></div><div class="turns"></div></div><section class="sheet panel" role="dialog" hidden></section><div id="pop" class="sheet pop bar" hidden></div>`;
  const host = $('#stage'),
    panel = $('.panel'),
    slider = $<HTMLInputElement>('.scrub input'),
    floating = $('.float .turns'),
    offer = $('#ahead');
  const views = $('.views');
  // Held, because a resize can still report a page while this screen is being taken away.
  const [spotted, remaining] = host.parentElement!.querySelectorAll<HTMLElement>('.scrub-label span');
  let marked = await get<ProgressLocator>('bookmark:' + id);
  const progress = (await store.getProgress(id)) ?? b.progress;
  const resume = progress?.resumeLocator;
  if (resume) here = resume;
  // Nothing is left to spoil in a book that was read to its end.
  let finished = !!progress && 'completed' in progress && progress.completed;
  // Everything up to here was read on this screen, or is already on offer.
  let known = progress?.furthestLocator?.fraction ?? 0,
    ahead = progress && furtherAhead(progress, await get<number>('ahead:' + id));
  function toggle() {
    if (!panel.hidden) {
      panel.hidden = true;
      return;
    }
    document.body.classList.toggle('controls');
  }
  const percent = (loc: ProgressLocator) => `${Math.round(loc.fraction * 100)}%`;
  const place = (loc: ProgressLocator) =>
    pageLabels.has(loc.canonical)
      ? 'p. ' + pageLabels.get(loc.canonical)
      : format === 'epub' || strip
        ? percent(loc)
        : `p. ${pageIndex(loc, count) + 1}`;
  const panelsOn = (i: number) => confidentPanels(pages[i]?.panels ?? null)?.length ?? 0;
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
    shades.style.setProperty('--across', (box.w / at.source.w) * at.rect.w * z * 0.5 + 2 + 'px');
    shades.style.setProperty('--down', (box.h / at.source.h) * at.rect.h * z * 0.5 + 2 + 'px');
  }
  /** The page, and the panel on it when that is how it is being read. */
  const spot = () => {
    const panel = comic?.panel;
    return place(here) + (panel == null ? '' : ` · Panel ${panel + 1} of ${panelsOn(index)}`);
  };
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
  function draw() {
    slider.dir = rtl ? 'rtl' : 'ltr';
    slider.value = String(Math.round(here.fraction * 1000));
    const line = $('.scrub .edge');
    line.dir = slider.dir;
    line.style.setProperty('--at', String(here.fraction));
    spotted.textContent = spot();
    remaining.textContent =
      strip || format === 'epub'
        ? `${100 - Math.round(here.fraction * 100)}% left`
        : pagesLeft(count - index - 1);
    const on = here.canonical === marked?.canonical;
    $('.ribbon').hidden = !on;
    $('#mark').classList.toggle('on-mark', on);
    $('#mark').ariaPressed = String(on);
    host.dataset.page = String(index);
    host.dataset.fraction = String(here.fraction);
    if (returning) {
      floating.innerHTML = `<button class="chip">${icon('return')}Back to ${pdf && pageIndex(returning, count) === index ? percent(returning) : place(returning)}</button>`;
      $('button', floating).onclick = () => {
        const to = returning!;
        returning = undefined;
        floating.replaceChildren();
        const arrival = arrived();
        jump(to, false, true);
        void arrival.then(() => side?.resume());
      };
    } else if (ready) floating.replaceChildren();
    if (ready) drawOffer();
  }
  async function record(kind?: 'restart' | 'explicit_resume') {
    clearTimeout(timer);
    timer = 0;
    if (locked) return;
    const loc = here;
    await store.recordProgress(id, loc, {
      kind,
      // Looking at the last page is not reading up to it.
      completed: loc.fraction >= 1 && !returning,
    });
    await put('time:' + id, Date.now());
    send();
  }
  function move(next: ProgressLocator) {
    // The shelf can be back on screen before this reader is told to close.
    if (disposed || locked || !host.isConnected) return;
    previous = here;
    here = next;
    known = Math.max(known, here.fraction);
    if (format !== 'epub' && !strip) index = pageIndex(here, count);
    for (const tell of landed.splice(0)) tell();
    if (!ready || (previous.canonical === here.canonical && previous.fraction === here.fraction)) return;
    if (returning && !jumping && previous.canonical !== here.canonical && ++turns >= 3) {
      returning = undefined;
      side?.forget();
    }
    jumping = false;
    if (here.fraction >= 1 && !returning) finished = true;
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
    returning ??= loc;
    turns = 0;
    jumping = true;
    draw();
  }
  // A place someone was at, down to the line. A page picked from a list has no such offset.
  function resumePdf(loc: ProgressLocator) {
    pdf!.goToFraction(loc.fraction);
    // On a screen of another shape the same fraction can fall on a neighbouring page.
    if (!loc.canonical.startsWith('koreader:') && pdf!.getPosition().page !== pageIndex(loc, count) + 1)
      pdf!.goTo(pageIndex(loc, count) + 1);
  }
  function jump(loc: ProgressLocator, rememberPlace = true, exact = false) {
    if (rememberPlace) remember(here);
    if (comic) comic.goTo(pageIndex(loc, count));
    if (scroll)
      scroll.scroller.scrollTop =
        loc.fraction * (scroll.scroller.scrollHeight - scroll.scroller.clientHeight);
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
    panel.hidden = true;
  }
  function page(i: number) {
    return { canonical: 'p:' + i, fraction: i / Math.max(1, count - 1) };
  }
  slider.oninput = () => $('.scrub .edge').style.setProperty('--at', String(+slider.value / 1000));
  slider.onchange = () => {
    const f = +slider.value / 1000;
    jump(strip || book ? { canonical: '', fraction: f } : page(Math.round(f * (count - 1))));
  };
  $('#mark').onclick = action(async () => {
    marked = marked?.canonical === here.canonical ? undefined : here;
    await put('bookmark:' + id, marked);
    draw();
  });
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
  /** Named where it is read, so nobody has to look for it in a menu. */
  const viewChip = () => {
    told = true;
    floating.innerHTML = `<button class="chip view">${guided ? 'Panel by panel · <u>Show full page</u>' : 'Full page · <u>Go panel by panel</u>'}</button>`;
    $('button', floating).onclick = () => {
      chooseView(guided ? 'page' : 'panels');
      if (!returning) viewChip();
    };
  };
  /** Said once, on the first page with panels. A cover without any looks the same either way. */
  const tellView = () => {
    if (!told && !returning && panelsOn(index)) viewChip();
  };
  function drawViews() {
    for (const button of views.querySelectorAll('button'))
      button.ariaPressed = String((button.value === 'panels') === guided);
  }
  /** Kept for the next comic too, on this device. */
  function chooseView(view: PageView) {
    if (reconfiguring) return;
    guided = view === 'panels';
    told = true;
    localStorage.setItem(viewKey, view);
    floating.querySelector('.view')?.remove();
    drawViews();
    host.dataset.guided = String(guided);
    comic?.guide(guided);
    draw();
  }
  views.querySelectorAll('button').forEach(
    (button) =>
      (button.onclick = () => {
        if ((button.value === 'panels') === guided) return;
        chooseView(button.value as PageView);
        if (!panel.hidden && panel.ariaLabel === 'Appearance') appearance();
      }),
  );
  async function pictures() {
    const kind = b.format as 'manga' | 'comic' | 'webtoon';
    const manifest = {
      id: kind,
      format: kind,
      pages: night ? pages : pages.map((p) => ({ ...p, isGreyscale: false })),
      direction: rtl ? ('rtl' as const) : ('ltr' as const),
    };
    if (strip) {
      scroll = new StripReader(
        host,
        manifest,
        {
          device: hardware.deviceClass,
          startPage: 0,
          onToggleChrome: toggle,
          onProgress(anchor, _chapter, fraction?: number) {
            index = anchor.index;
            // The constructor reports before resume is restored. The build
            // adapter passes the sampled fraction on each subsequent frame.
            if (scroll && fraction !== undefined) move({ canonical: 'p:' + index, fraction });
          },
        },
        new Probe(),
      );
      if (resume)
        scroll.scroller.scrollTop =
          resume.fraction * (scroll.scroller.scrollHeight - scroll.scroller.clientHeight);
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
          startPage: index,
          startPanel,
          onToggleChrome: toggle,
          onProgress: (n) => {
            index = n;
            move(page(n));
            panelChanged();
          },
        },
        new Probe(),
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
        // The first step past it answers the chip.
        if (ready && current !== lastPanel && !returning) floating.replaceChildren();
        lastPanel = current;
        if (ready) tellView();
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
    side?.close();
    panel.classList.toggle('left', title !== 'Appearance');
    panel.hidden = false;
    panel.ariaLabel = title;
    panel.innerHTML = `<header><h2 class="heading">${heading}</h2><button class="icon-button" aria-label="Close">${icon('close')}</button></header>${html}`;
    $('header button', panel).onclick = () => (panel.hidden = true);
  }
  /** The contents and everything in the margin share a sheet. */
  const tabs = (now: string) =>
    `<div class="seg" role="group" aria-label="Show">${['Contents', 'Margin'].map((name) => `<button type="button" data-tab="${name}" aria-pressed="${name === now}">${name}</button>`).join('')}</div>`;
  function bindTabs() {
    $('[data-tab=Contents]', panel).onclick = contents;
    $('[data-tab=Margin]', panel).onclick = action(marginTab);
  }
  async function marginTab() {
    await numberNotes();
    if (disposed || !side || panel.hidden || panel.ariaLabel === 'Appearance') return;
    sheet('Margin', tabs('Margin'), label(b.title));
    bindTabs();
    side.fillList(panel);
  }
  function contents() {
    const kept = b.storage && b.storage !== 'memory';
    const soFar = (book || pdf) && asks(b) && connected();
    sheet(
      'Contents',
      `${tabs('Contents')}<div class="actions">${soFar ? `<button id="so-far">${icon('ask')}${SO_FAR}</button>` : ''}${remote ? `<button id="save" ${kept ? 'disabled' : ''}>${icon('saved')}${kept ? 'Saved offline' : 'Save offline'}</button>` : ''}
 ${book || pdf ? `${ui.showSendToKindle ? `<button id="kindle">${icon('kindle')}Send to Kindle</button>` : ''}<button id="apple">${icon('books')}Open in Apple Books</button>` : ''}
 ${marked ? `<button id="bookmark">${icon('bookmark')}Bookmark · ${place(marked)}</button>` : ''}<button id="restart">${icon('scan')}Start over</button>
 ${b.local || (remote && kept) ? `<button id="remove">${icon('remove')}${b.local ? 'Remove from device' : 'Remove offline copy'}</button>` : ''}</div>
 <div class="toc">${toc.map((item, i) => `<button value="${i}" ${i === index && !book ? 'aria-current="true"' : ''}><span>${label(item.label)}</span></button>`).join('')}</div>`,
      label(b.title),
    );
    bindTabs();
    if (soFar)
      $('#so-far').onclick = () => {
        panel.hidden = true;
        side?.soFar({ editionHash: b.contentHash, format });
      };
    if (remote) $('#save').onclick = action(save);
    if ($('#remove')) $('#remove').onclick = action(() => remove(b));
    if ($('#apple')) $('#apple').onclick = action(() => share(false));
    if ($('#kindle')) $('#kindle').onclick = action(() => share(true));
    if (marked) $('#bookmark').onclick = () => jump(marked!, true, true);
    $('#restart').onclick = action(async () => {
      jump({ canonical: '', fraction: 0 }, false);
      here = page(0);
      if (book) here.canonical = '';
      ahead = undefined;
      known = 0;
      finished = false;
      await put('ahead:' + id, 0);
      await record('restart');
    });
    panel.querySelectorAll<HTMLButtonElement>('.toc button').forEach(
      (button) =>
        (button.onclick = () => {
          const i = Number(button.value);
          if (book) {
            remember(here);
            book.frame.send({ type: 'go-to', target: { href: toc[i].href } });
            panel.hidden = true;
          } else if (scroll) {
            // Parts differ in height, so only the measured layout knows where one begins.
            remember(here);
            scroll.scroller.scrollTop = scroll.layout.boundaries[i] / scroll.layout.dpr;
            panel.hidden = true;
          } else jump(page(i));
        }),
    );
  }
  const setting = (id: string, text: string, on: boolean) =>
    `<div class="setting">${text}<button id="${id}" class="switch" role="switch" aria-label="${text}" aria-checked="${on}"></button></div>`;
  function appearance() {
    sheet(
      'Appearance',
      `<div class="group swatches">${['paper', 'warm', 'sepia', 'oled-dark'].map((name, i) => `<button value="${name}" aria-pressed="${theme() === name}"><i data-theme="${name}">Aa</i>${['Paper', 'Warm', 'Sepia', 'Dark'][i]}</button>`).join('')}</div>
 ${book ? `<div class="faces group">${['Literata', 'Newsreader', 'Atkinson', 'Inter'].map((name) => `<button data-face="${name.toLowerCase()}" aria-pressed="${face === name.toLowerCase()}">${name}</button>`).join('')}</div>` : ''}
 ${book || pdf ? `<div class="setting">${book ? 'Text size' : 'Zoom'}<div class="stepper"><button aria-label="Smaller">A</button><output>${book ? size : Math.round(zoom * 100) + '%'}</output><button aria-label="Larger">A</button></div></div>` : ''}
 ${paged ? `${!views.hidden ? setting('guided', 'Panel by panel', guided) : ''}${hardware.deviceClass !== 'phone' && !guided ? setting('spread', 'Two pages in landscape', spread) : ''}${setting('rtl', 'Right to left', rtl)}${theme() === 'oled-dark' && pages[index]?.isGreyscale ? setting('night', 'Night ink', night) : ''}` : ''}
 ${paged || pdf ? setting('crop', 'Trim margins', crop) : ''}`,
    );
    const update = async () => {
      if (paged) await pictures();
      if (book) {
        book.frame.send({ type: 'set-theme', theme: style() });
        document.body.dataset.face = face;
        book.tint();
        for (const { id: key, color, anchor } of side?.highlights ?? [])
          if (anchor.includes('cfiRange')) book.surface.draw(key, color, JSON.parse(anchor));
        drawMargins();
      }
      if (pdf) {
        pdf.setZoom(zoom);
        await pdf.setCropping(crop);
      }
      appearance();
    };
    panel.querySelectorAll<HTMLButtonElement>('.swatches button').forEach(
      (el) =>
        (el.onclick = action(() => {
          paint(el.value);
          localStorage.setItem('readwan-theme', el.value);
          return update();
        })),
    );
    panel.querySelectorAll<HTMLButtonElement>('.faces button').forEach(
      (el) =>
        (el.onclick = action(() => {
          face = el.dataset.face!;
          localStorage.setItem('face', face);
          return update();
        })),
    );
    panel.querySelectorAll<HTMLButtonElement>('.stepper button').forEach(
      (el, i) =>
        (el.onclick = action(() => {
          const diff = i ? 1 : -1;
          if (book) {
            size = Math.max(14, Math.min(36, size + diff));
            localStorage.setItem('size', String(size));
          } else zoom = Math.max(1, Math.min(4, zoom + diff * 0.25));
          return update();
        })),
    );
    for (const el of panel.querySelectorAll<HTMLButtonElement>('.switch'))
      el.onclick = action(() => {
        switch (el.id) {
          case 'guided':
            chooseView(guided ? 'page' : 'panels');
            return appearance();
          case 'rtl':
            return changeDirection().then(appearance);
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
      const file = await documentFile();
      const [{ openPages }, worker] = await Promise.all([pdfViewer(), pdfWorker()]);
      return openPages({ size: file.size, read: (a, z) => bytesOf(file, a, z) }, worker, pdfAsset);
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
    return [...host.querySelectorAll('.pdf-sheet')]
      .map((el, i) => {
        const { left, top, width, height } = el.getBoundingClientRect();
        return { page: i, left: left - around.left, top: top - around.top, width, height };
      })
      .filter((one) => one.top < height && one.top + one.height > 0);
  }
  /** Reading is where the ribbon would be, and not where a jump has led. */
  function reading() {
    const at = returning ?? here;
    const near =
      format === 'epub'
        ? [(pageLabels.get(at.canonical) ?? 0) - 1]
        : comic && !returning
          ? [...comic.view]
          : [pageIndex(at, count)];
    const page = strip ? undefined : format === 'epub' ? pageLabels.get(at.canonical) : Math.max(...near) + 1;
    return { page, near, fraction: at.fraction, label: place(at), done: finished };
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
  let settling = 0;
  const clearArt = () => {
    cancelAnimationFrame(settling);
    host.querySelectorAll(':scope > .brace').forEach((one) => one.remove());
  };
  const keptHere = () => (side?.threads ?? []).filter((thread) => thread.turns.length);
  /** A brace at the outer edge of each panel something is written about. */
  function drawArt() {
    clearArt();
    if (!comic || !keptHere().some(({ anchor }) => anchor.normRect)) return;
    const wait = () => {
      if (disposed || !comic) return;
      if (!comic.complete) return void (settling = requestAnimationFrame(wait));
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
    };
    wait();
  }
  const inverted = (i: number) =>
    night && paged && resolveNightInkMode(format, !!pages[i]?.isGreyscale, theme()) === 'invert';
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
      const { page = 1, fraction } = reading();
      if (book) {
        const { canonical } = returning ?? here;
        const known = canonical && !canonical.startsWith('koreader:');
        return book.text.evidence(about, known ? canonical : book.text.opened()!.view.lastLocation!.cfi);
      }
      if (pdf) return papers.evidence(about, { page }, canSee());
      return art.evidence(about, { page: strip ? 1 : page, fraction });
    },
    where: whereIs,
    async go(anchor) {
      const { pageIndex: i = 0, normRect, locator, quote } = anchor;
      const at = whereIs(anchor);
      const seen = at && at.right > 0 && at.left < innerWidth && at.top >= 0 && at.top < innerHeight;
      panel.hidden = true;
      if (seen || (comic && comic.view.includes(i))) return;
      const arrival = arrived();
      if (book) jump({ canonical: cfiOf(anchor), fraction: here.fraction });
      else if (scroll) {
        remember(here);
        const { boundaries, dpr } = scroll.layout;
        const height = boundaries[i + 1] - boundaries[i];
        scroll.scroller.scrollTop = (boundaries[i] + (normRect?.y ?? 0) * height) / dpr - 80;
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
    mark: async (anchor, color) =>
      ((book?.pop as Popover<Words> | undefined) ?? (paperPop as Popover<Words> | undefined))?.mark(
        JSON.parse(anchor.locator!),
        color,
      ),
    draw: ({ locator }, key, color) =>
      (book?.surface ?? sheetsOfPaper?.surface)?.draw(key, color, JSON.parse(locator!)),
    erase: (key) => (book?.surface ?? sheetsOfPaper?.surface)?.erase(key),
    frame(anchor) {
      if (anchor) panel.hidden = true;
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
    document.body.classList.remove('controls');
    panel.hidden = true;
    const box = $('#pop');
    box.className = 'sheet pop bar';
    box.role = 'dialog';
    box.ariaLabel = 'This panel';
    box.innerHTML = `<div class="inks"><button type="button" class="text" id="note">Note</button>${asks(b) && connected() ? askButton() : ''}</div>`;
    box.hidden = false;
    placeBeside(box, frame);
    $('#note').onclick = () => {
      side?.about(anchor);
      side?.write();
    };
    const ask = maybe('#ask');
    if (ask) ask.onclick = () => side?.about(anchor);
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
      document.body.classList.add('controls');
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

  $('.aa').onclick = appearance;
  $('.hud .title').onclick = contents;
  function pdfAction(input: Parameters<typeof resolveGesture>[1]) {
    const a = resolveGesture(
      {
        format: 'pdf',
        mode: 'paged',
        deviceClass: hardware.deviceClass,
        isFlinging: false,
        isZoomed: zoom > 1,
        hasTextSelection: !!getSelection()?.toString(),
        footnoteOpen: false,
        direction: 'ltr',
        hasConfidentPanels: false,
      },
      input,
    );
    if (a === 'toggle_chrome') toggle();
    if (a === 'turn_next' || a === 'turn_prev') pdf?.scrollByScreen(a === 'turn_next' ? 1 : -1);
    if (a === 'toggle_zoom' || a === 'zoom_reset') pdf?.setZoom((zoom = zoom === 1 ? 2 : 1));
  }
  addEventListener(
    'keydown',
    (e) => {
      if (viewing && ['Escape', 'ArrowLeft', 'ArrowRight', 'Space'].includes(e.code)) {
        // The picture has its own keys. These arrive when the focus stayed out here.
        e.preventDefault();
        e.stopPropagation();
        if (e.code === 'Escape') book?.frame.send({ type: 'close-illustration' });
        return;
      }
      if (side?.key(e)) return e.stopImmediatePropagation();
      if (e.key === 'Escape' && !panel.hidden) {
        e.preventDefault();
        panel.hidden = true;
        return;
      }
      if (e.key === 'Escape' && (pick?.drop() || pop?.dismiss())) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      if (e.target instanceof Element && e.target.closest('button,input,textarea,select')) return;
      // Nothing turns while a panel is held.
      if (pick?.held()) return e.stopImmediatePropagation();
      if (pdf && ['Escape', 'ArrowRight', 'ArrowLeft', 'Space'].includes(e.code)) {
        e.preventDefault();
        pdfAction({ kind: 'key', key: e.code as 'Escape' });
      }
      if (book && e.key === 'Escape') toggle();
      if (book && ['ArrowLeft', 'ArrowRight', 'Space'].includes(e.code))
        book.frame.send({ type: 'turn', direction: e.code === 'ArrowLeft' ? -1 : 1 });
      if (scroll && e.key === 'Escape') toggle();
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
    const latest = ready && !locked ? await store.getProgress(id) : null;
    const found = latest && furtherAhead({ ...latest, resumeLocator: here }, known);
    if (!found || disposed) return;
    ahead = found;
    known = found.fraction;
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
    side?.close();
    events.abort();
    clearArt();
    delete document.body.dataset.face;
    void papers.close();
    if (timer && !locked) await record().catch(() => {});
    await Promise.all([comic?.dispose(), scroll?.dispose(), book?.close(), pdf?.destroy()]);
    urls.forEach((url) => {
      releaseArchive(url);
      URL.revokeObjectURL(url);
    });
  };
  try {
    if (paged || strip) {
      if (remote && !b.manifest) b.manifest = await api(path + 'manifest');
      pages = await source(b, b.storage || b.file ? await documentFile() : undefined, urls);
      count = b.pageCount = pages.length;
      index = pageIndex(resume, count);
      if (paged) {
        const known = pages.some((_, i) => panelsOn(i));
        views.hidden = !known;
        guided = openingView(format, known, localStorage.getItem(viewKey)) === 'panels';
        drawViews();
      }
      await pictures();
    } else if (plan.engine === 'bounded-pdf-tiles') {
      const file = await documentFile();
      const [{ PdfViewer }, worker] = await Promise.all([pdfViewer(), pdfWorker()]);
      // The service worker answers for these when there is no connection. Not every window has one,
      // and a disconnected WebKit does not ask it.
      const apart = holdsPdfAssets() && (!navigator.onLine || !navigator.serviceWorker?.controller);
      host.innerHTML = '<div id="pdf" tabindex="0" aria-label="Pages"></div>';
      pdf = new PdfViewer({
        scroller: $('#pdf'),
        worker,
        assetsUrl: location.origin + '/assets/pdf/',
        readAsset: apart ? pdfAsset : undefined,
        onMove: (n, offset, fraction) => move({ canonical: 'p:' + (n - 1), fraction }),
      });
      count = b.pageCount = (await pdf.open({ size: file.size, read: (a, z) => bytesOf(file, a, z) })).pages;
      if (resume) {
        resumePdf(resume);
        here = resume;
        index = pageIndex(resume, count);
      }
      let single = 0;
      host.onclick = (e) => {
        clearTimeout(single);
        const marked = sheetsOfPaper?.markAt(e.clientX, e.clientY);
        const highlight = side?.highlights.find((one) => one.id === marked);
        if (marked && getSelection()?.isCollapsed) {
          if (side!.has(marked)) side!.about(wordsOf(marked), marked);
          else if (highlight) void paperPop!.open(JSON.parse(highlight.anchor), marked);
          return;
        }
        const zone = tapZone(e.clientX, innerWidth),
          inInertEdgeGutter = inEdgeGutter(e.clientX, innerWidth);
        if (e.detail === 2) pdfAction({ kind: 'double_tap', zone });
        else single = window.setTimeout(() => pdfAction({ kind: 'tap', zone, inInertEdgeGutter }), 220);
      };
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
          if (event.type === 'moved') {
            if (event.page) pageLabels.set(event.position, event.page);
            if (event.turned && !landed.length) side?.close();
            move({ canonical: event.position, fraction: event.fraction });
            drawMargins();
          }
          if (event.type === 'jumped') remember({ ...previous, canonical: event.from });
          if (event.type === 'toggle-chrome') toggle();
          if (event.type === 'illustration') {
            viewing = event.open;
            document.body.classList.toggle('viewing', viewing);
            if (viewing) {
              panel.hidden = true;
              side?.close();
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
    }
    if (!book)
      toc = Array.from({ length: count }, (_, i) => ({
        label: (strip ? 'Part ' : 'Page ') + (i + 1),
        href: '',
        depth: 0,
      }));
    if (locked || !host.isConnected) throw Error();
    ready = true;
    await startMargin();
    if (locked || !host.isConnected) throw Error();
    draw();
    $('.busy')?.remove();
    host.dataset.ready = 'true';
    if (format === 'manga' || (b.local && paged)) toggleChip();
    else tellView();
    if (!resume) await record();
    else await put('time:' + id, Date.now());
    return dispose;
  } catch (e) {
    await dispose();
    throw e;
  }
}
