import { Overlayer as Paint } from '../../../packages/foliate-fork/overlayer.js';
import { ReaderFrame } from '../../../packages/reader-literary/reader-frame.ts';
import type { RendererEvent, ThemeSettings } from '../../../packages/reader-literary/bridge.ts';
import { serveArchive } from '../../../packages/reader-literary/archive-port.ts';
import type { DualAnchor } from '../../../packages/foliate-fork/dual-anchor.ts';
import { TAP_MAX_MS, TAP_SLOP_PX } from '../../../packages/core/reader-input.ts';
import { EDGE_GUTTER_PX } from '../../../packages/core/interaction-contract.ts';
import type { ProgressLocator } from '../../../packages/core/sync-contract.ts';
import { get, store, type Book } from './storage';
import { epubSource } from './reader-search';
import { notice } from './ui';
import { bytesOf } from './bytes';
import { controller } from './runtime';
import { colors, popover, type AskAbout, type Surface } from './popover';
import { BRACE } from './companion-ui';
import { bookPages, type Overlayer } from './evidence';
import type { Lexicon } from './dictionary/index.ts';

const ink = (name: string) =>
  getComputedStyle(document.documentElement)
    .getPropertyValue('--hl-' + (colors.includes(name) ? name : 'straw'))
    .trim();

/** Tells a brace from the highlight it belongs to, where a tap finds both. */
const BRACED = 'brace:';
const BLOCKS = 'p, li, dd, dt, td, h1, h2, h3, h4, h5, h6, blockquote, pre, figcaption, div';
/** One brace for each column the words run through, in the margin of that column. */
function besideWords(doc: Document, range: Range, color: string) {
  const svg = 'http://www.w3.org/2000/svg';
  const group = doc.createElementNS(svg, 'g');
  const { commonAncestorContainer: common } = range;
  const around = common instanceof doc.defaultView!.Element ? common : common.parentElement!;
  const blocks = [around.closest(BLOCKS) ?? around, ...around.querySelectorAll(BLOCKS)]
    .filter((block) => range.intersectsNode(block))
    .flatMap((block) => [...block.getClientRects()]);
  const columns: { left: number; top: number; bottom: number }[] = [];
  for (const { left, right, top, bottom, width } of range.getClientRects()) {
    if (width <= 1) continue;
    const middle = (left + right) / 2;
    const column = Math.min(
      left,
      ...blocks
        .filter((b) => b.left <= middle && b.right >= middle && b.top < bottom && b.bottom > top)
        .map((b) => b.left),
    );
    const same = columns.find((one) => Math.abs(one.left - column) < 60);
    if (same) {
      same.left = Math.min(same.left, column);
      same.top = Math.min(same.top, top);
      same.bottom = Math.max(same.bottom, bottom);
    } else columns.push({ left: column, top, bottom });
  }
  for (const { left, top, bottom } of columns) {
    const path = doc.createElementNS(svg, 'path');
    const away = innerWidth < 700 ? 15 : 20;
    path.setAttribute('d', BRACE);
    path.setAttribute('transform', `translate(${left - away} ${top}) scale(1 ${(bottom - top) / 40})`);
    path.setAttribute(
      'style',
      `fill:none;stroke:${color};stroke-width:1.5;stroke-linecap:round;vector-effect:non-scaling-stroke`,
    );
    group.append(path);
  }
  return group;
}

export async function epub(
  host: HTMLElement,
  book: Book,
  blob: Blob,
  place: ProgressLocator | undefined,
  theme: ThemeSettings,
  onEvent: (e: RendererEvent) => void,
  pack: () => Lexicon | undefined,
  ask: () => AskAbout<DualAnchor> | undefined,
  /** The slip in the margin, which is over the page like any menu. */
  slip: { open(): boolean; away(): boolean; show(id: string): boolean },
) {
  const frame = new ReaderFrame(location.origin, 'Book');
  // The host refuses framing of any executable HTML. Only this trusted bundled
  // controller is srcdoc. Book bytes travel on an archive port into nested,
  // sanitized and sandboxed chapter documents.
  const page = await controller();
  frame.element.removeAttribute('src');
  frame.element.srcdoc = page;
  host.append(frame.element);
  const { port1, port2 } = new MessageChannel();
  const archive = serveArchive(
    { format: 'epub', size: blob.size, read: (start, end) => bytesOf(blob, start, end) },
    port1,
  );
  const id = book.editionId;
  let timeout = 0;
  const failed = new Promise<never>((_, reject) => {
    timeout = window.setTimeout(() => reject(Error()), 30000);
  });
  const text = bookPages(frame);
  /** Where a passage is in the chapters that are laid out, shown or not. */
  function laidOut(cfi: string) {
    const { view } = text.opened() ?? {};
    const target = view?.resolveNavigation(cfi);
    return (view?.renderer.getContents() ?? []).flatMap(({ doc, index, overlayer }) => {
      if (index !== target?.index) return [];
      try {
        const range = target.anchor?.(doc);
        return range && typeof range === 'object' && 'startContainer' in range
          ? [{ doc, range, overlayer }]
          : [];
      } catch {
        return [];
      }
    });
  }
  function where(cfi: string) {
    const around = frame.element.getBoundingClientRect();
    const rects = laidOut(cfi).flatMap(({ doc, range }) => {
      const chapter = doc.defaultView?.frameElement;
      if (!chapter?.isConnected || !range.commonAncestorContainer.isConnected) return [];
      const inside = chapter.getBoundingClientRect();
      return [...range.getClientRects()].map(
        (r) => new DOMRect(r.x + inside.x + around.x, r.y + inside.y + around.y, r.width, r.height),
      );
    });
    const seen = rects.filter(
      (r) =>
        r.width > 1 &&
        r.height > 0 &&
        r.right > 0 &&
        r.left < innerWidth &&
        r.bottom > 0 &&
        r.top < innerHeight,
    );
    if (!seen.length) return;
    const left = Math.min(...seen.map((r) => r.left)),
      top = Math.min(...seen.map((r) => r.top));
    return new DOMRect(
      left,
      top,
      Math.max(...seen.map((r) => r.right)) - left,
      Math.max(...seen.map((r) => r.bottom)) - top,
    );
  }
  /** A brace beside each passage something is written about, drawn with the words so it moves with them. */
  const braced = new WeakMap<Overlayer, string[]>();
  function braces(kept: { id: string; cfi: string }[]) {
    const { view } = text.opened() ?? {};
    for (const { overlayer } of view?.renderer.getContents() ?? []) {
      if (!overlayer) continue;
      for (const key of braced.get(overlayer) ?? []) overlayer.remove(key);
      braced.set(overlayer, []);
    }
    const color = getComputedStyle(document.documentElement).getPropertyValue('--ink-2').trim();
    for (const { id, cfi } of kept)
      for (const { doc, range, overlayer } of laidOut(cfi)) {
        const { writingMode } = doc.defaultView!.getComputedStyle(doc.body);
        if (!overlayer || writingMode.startsWith('vertical')) continue;
        overlayer.add(BRACED + id, range, () => besideWords(doc, range, color));
        braced.get(overlayer)!.push(BRACED + id);
      }
  }
  const surface: Surface<DualAnchor> = {
    draw: (key, color, anchor) =>
      frame.send({ type: 'highlight', highlight: { id: key, color: ink(color), anchor } }),
    erase: (key) => frame.send({ type: 'remove-highlight', id: key }),
    hold: (open) => frame.send({ type: 'popover', open }),
    unselect: () =>
      text
        .opened()
        ?.view.renderer.getContents()
        .forEach(({ doc }) => doc.getSelection()?.removeAllRanges()),
    where: (anchor) => where(anchor.cfiRange),
  };
  /** Highlights lie under the ink, as on paper, so marked words stay as easy to read as the rest. */
  function tint() {
    const { style } = frame.element.contentDocument!.documentElement;
    style.setProperty('--overlayer-highlight-opacity', '1');
    style.setProperty(
      '--overlayer-highlight-blend-mode',
      document.documentElement.dataset.theme === 'oled-dark' ? 'screen' : 'multiply',
    );
  }
  const pop = popover(book, surface, pack, ask);
  let clearMatch = () => {};
  function showMatch(cfi: string) {
    clearMatch();
    const layers = laidOut(cfi);
    for (const { range, overlayer } of layers)
      overlayer?.add('search', range, (rects) => Paint.highlight(rects, { color: ink('straw') }));
    const timer = window.setTimeout(() => clearMatch(), 2500);
    clearMatch = () => {
      clearTimeout(timer);
      for (const { overlayer } of layers) overlayer?.remove('search');
      clearMatch = () => {};
    };
  }
  // Chromium can deliver an edge touch to the outer document even though
  // the book frame occupies that point. Forward only those missed taps.
  const events = new AbortController();
  const { signal } = events;
  let edge: PointerEvent | undefined;
  document.addEventListener('pointerdown', (e) => {
    edge = e.isPrimary && e.pointerType === 'touch' && e.target === document.documentElement &&
      Math.min(e.clientX, innerWidth - e.clientX) <= EDGE_GUTTER_PX &&
      document.elementFromPoint(e.clientX, e.clientY) === frame.element ? e : undefined;
  }, { signal });
  document.addEventListener('pointerup', (e) => {
    const start = edge;
    edge = undefined;
    if (!start || start.pointerId !== e.pointerId || e.timeStamp - start.timeStamp > TAP_MAX_MS ||
      Math.hypot(e.clientX - start.clientX, e.clientY - start.clientY) > TAP_SLOP_PX) return;
    const box = frame.element.getBoundingClientRect();
    frame.send({ type: 'margin-tap', x: e.clientX - box.left, y: e.clientY - box.top });
  }, { signal });
  const close = async () => {
    events.abort();
    clearMatch();
    const closed = frame.waitFor((e): e is Extract<RendererEvent, { type: 'closed' }> => e.type === 'closed');
    frame.send({ type: 'close' });
    await Promise.race([closed, new Promise((r) => setTimeout(r, 200))]);
    port1.close();
    frame.element.remove();
  };
  try {
    const [opened, notes] = await Promise.race([
      Promise.all([archive, store.listHighlights(id), frame.ready]),
      failed,
    ]);
    if (!opened.ok) throw Error();
    tint();
    const highlights = notes.flatMap((note) => {
      try {
        const anchor = JSON.parse(note.anchor);
        return anchor?.cfiRange ? [{ id: note.id, anchor, color: ink(note.color) }] : [];
      } catch {
        return [];
      }
    });
    frame.listen((e) => {
      if (!host.isConnected) return;
      // An unsaved note only closes on Cancel, Escape or a page turn, never on a stray tap.
      if (e.type === 'selected') {
        if (e.anchor) {
          if (!pop.writing() && !slip.open()) pop.choose(e.anchor);
        } else if (!pop.writingForm()) pop.dismiss();
      } else if (e.type === 'highlight-tapped') {
        const key = e.id.replace(BRACED, '');
        if (!pop.writing() && !slip.show(key))
          void store
            .listHighlights(id)
            .then((notes) => notes.find((note) => note.id === key))
            .then((note) => note && pop.open(JSON.parse(note.anchor), key));
      } else if (e.type === 'dismiss') {
        if (!slip.away() && !pop.writing()) pop.dismiss();
      } else if (e.type === 'problem') notice('This page could not be opened.');
      // Escape inside the book asks for the controls. An open menu closes first.
      else if (e.type !== 'toggle-chrome' || !(slip.away() || pop.dismiss())) {
        if (e.type === 'illustration' || (e.type === 'moved' && e.turned)) pop.dismiss();
        onEvent(e);
      }
    });
    const ready = frame.waitFor(
      (e): e is Extract<RendererEvent, { type: 'opened' | 'open-failed' }> =>
        e.type === 'opened' || e.type === 'open-failed',
    );
    const savedPages = await get<{ screens?: unknown }>('pages:' + id).catch(() => undefined);
    const fallback = place?.canonical.startsWith('koreader:');
    frame.send(
      {
        type: 'open-epub',
        editionHash: book.contentHash,
        entries: opened.entries,
        requestId: 1,
        theme,
        position: fallback ? null : (place?.canonical ?? null),
        highlights,
      },
      [port2],
    );
    const event = await Promise.race([ready, failed]);
    if (event.type === 'open-failed') throw Error();
    const openedView = text.opened()?.view as
      | {
          lastLocation?: {
            cfi?: string;
            fraction?: number;
            tocItem?: { label?: string };
            time?: { section?: number };
          };
          screens?: {
            snapshot(): unknown;
            restore(snap: unknown): { current: number; total: number } | null;
          };
        }
      | undefined;
    const screensApi = openedView?.screens;
    const restored =
      savedPages && typeof savedPages === 'object' && savedPages.screens
        ? screensApi?.restore(savedPages.screens)
        : null;
    const cfi = openedView?.lastLocation?.cfi;
    if (restored && cfi) {
      const loc = openedView!.lastLocation!;
      const totalPages = Math.max(1, restored.total);
      onEvent({
        type: 'moved',
        position: cfi,
        fraction: loc.fraction ?? 0,
        atEnd: (loc.fraction ?? 0) >= 1,
        page: Math.min(totalPages, restored.current + 1),
        totalPages,
        ...(loc.tocItem?.label ? { chapterTitle: loc.tocItem.label } : {}),
        ...(loc.time?.section ? { minutesLeftInChapter: Math.max(1, Math.round(loc.time.section)) } : {}),
      });
    }
    if (fallback) frame.send({ type: 'go-to', target: { fraction: place!.fraction } });
    frame.send({ type: 'show' });
    const screens = () => screensApi?.snapshot() ?? undefined;
    let searchSource: ReturnType<typeof epubSource> | undefined;
    const search = () => {
      const { book, view } = text.opened()!;
      return (searchSource ??= epubSource(
        book.sections,
        event.toc,
        view as typeof view & {
          getCFI(index: number, range?: Range): string;
        },
      ));
    };
    const direction = () => {
      const opened = text.opened();
      const doc = opened?.view.renderer.getContents()[0]?.doc;
      if (doc?.body && doc.defaultView?.getComputedStyle(doc.body).writingMode === 'vertical-rl')
        return 'vertical-rl' as const;
      return (opened?.book as { dir?: string })?.dir === 'rtl' ? ('rtl' as const) : ('ltr' as const);
    };
    return { showMatch, direction, frame, close, pop, text, surface, where, braces, tint, search, screens };
  } catch (e) {
    await close();
    throw e;
  } finally {
    clearTimeout(timeout);
  }
}
