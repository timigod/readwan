import {
  resolveReaderRuntimePlan,
  type UiSurfaceCapabilities,
} from '../../../packages/core/capabilities-contract.ts';
import { resolveGesture } from '../../../packages/core/interaction-contract.ts';
import type { ProgressLocator } from '../../../packages/core/sync-contract.ts';
import { PagedReader } from '../../spikes/visual/src/engine/paged.ts';
import { StripReader } from '../../spikes/visual/src/engine/strip.ts';
import { Probe } from '../../spikes/visual/src/engine/probe.ts';
import { inEdgeGutter, tapZone } from '../../spikes/visual/src/rules/gestures.ts';
import { framePanel } from '../../spikes/visual/src/rules/camera.ts';
import { confidentPanels, placeView } from '../../spikes/visual/src/rules/views.ts';
import type { FixturePage } from '../../spikes/visual/src/fixtures/spec.ts';
import type { ThemeSettings, TocEntry } from '../../spikes/literary/src/bridge.ts';
import type { PdfViewer } from '../../spikes/literary/pdf-viewer.ts';
import { device } from './device';
import { epub } from './epub';
import { bytesOf } from './bytes';
import { holdsPdfAssets, pdfAsset, pdfViewer, pdfWorker, prepare } from './runtime';
import { source, releaseArchive } from './visual';
import { aheadBy, furtherAhead, openingView, pageIndex, pagesLeft, type PageView } from './rules';
import { api, locked, request, send, sync } from './network';
import { store, fileFor, saveFile, get, put, type Book } from './storage';
import { $, action, edge, icon, label, notice, paint, theme, UNSAVED } from './ui';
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
        jump(to, false, true);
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
      completed: loc.fraction >= 1,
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
    if (!ready || (previous.canonical === here.canonical && previous.fraction === here.fraction)) return;
    if (returning && !jumping && previous.canonical !== here.canonical && ++turns >= 3) returning = undefined;
    jumping = false;
    draw();
    clearTimeout(timer);
    timer = window.setTimeout(() => void record().catch(() => {}), strip || pdf ? 180 : 40);
  }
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
  function sheet(title: string, html: string) {
    panel.classList.toggle('left', title === 'Contents');
    panel.hidden = false;
    panel.ariaLabel = title;
    panel.innerHTML = `<header><h2 class="heading">${title}</h2><button class="icon-button" aria-label="Close">${icon('close')}</button></header>${html}`;
    $('header button', panel).onclick = () => (panel.hidden = true);
  }
  function contents() {
    const kept = b.storage && b.storage !== 'memory';
    sheet(
      'Contents',
      `<div class="actions">${remote ? `<button id="save" ${kept ? 'disabled' : ''}>${icon('saved')}${kept ? 'Saved offline' : 'Save offline'}</button>` : ''}
 ${book || pdf ? `${ui.showSendToKindle ? `<button id="kindle">${icon('kindle')}Send to Kindle</button>` : ''}<button id="apple">${icon('books')}Open in Apple Books</button>` : ''}
 ${marked ? `<button id="bookmark">${icon('bookmark')}Bookmark · ${place(marked)}</button>` : ''}<button id="restart">${icon('scan')}Start over</button>
 ${b.local || (remote && kept) ? `<button id="remove">${icon('remove')}${b.local ? 'Remove from device' : 'Remove offline copy'}</button>` : ''}</div>
 <div class="toc">${toc.map((item, i) => `<button value="${i}" ${i === index && !book ? 'aria-current="true"' : ''}><span>${label(item.label)}</span></button>`).join('')}</div>`,
    );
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
      if (book) book.frame.send({ type: 'set-theme', theme: style() });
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
      if (e.key === 'Escape' && !panel.hidden) {
        e.preventDefault();
        panel.hidden = true;
        return;
      }
      if (e.key === 'Escape' && book?.dismiss()) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (e.target instanceof Element && e.target.closest('button,input,textarea,select')) return;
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
    events.abort();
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
        const zone = tapZone(e.clientX, innerWidth),
          inInertEdgeGutter = inEdgeGutter(e.clientX, innerWidth);
        if (e.detail === 2) pdfAction({ kind: 'double_tap', zone });
        else single = window.setTimeout(() => pdfAction({ kind: 'tap', zone, inInertEdgeGutter }), 220);
      };
    } else {
      book = await epub(host, b, await documentFile(), resume, style(), (event) => {
        if (disposed || locked) return;
        if (event.type === 'opened') toc = event.toc;
        if (event.type === 'moved') {
          if (event.page) pageLabels.set(event.position, event.page);
          move({ canonical: event.position, fraction: event.fraction });
        }
        if (event.type === 'jumped') remember({ ...previous, canonical: event.from });
        if (event.type === 'toggle-chrome') toggle();
        if (event.type === 'illustration') {
          viewing = event.open;
          document.body.classList.toggle('viewing', viewing);
          if (viewing) panel.hidden = true;
        }
      });
    }
    if (!book)
      toc = Array.from({ length: count }, (_, i) => ({
        label: (strip ? 'Part ' : 'Page ') + (i + 1),
        href: '',
        depth: 0,
      }));
    if (locked || !host.isConnected) throw Error();
    ready = true;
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
