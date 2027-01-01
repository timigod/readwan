import { previewSection } from './pdf-preview.ts';
import { framePanel } from '../reader-visual/rules/camera.ts';
import { GestureRecogniser, commitsSwipe, tapZone } from '../reader-visual/rules/gestures.ts';
import {
  AnnotationMode,
  getDocument,
  GlobalWorkerOptions,
  PDFDataRangeTransport,
  PDFWorker,
  RenderingCancelledException,
  TextLayer,
  type PDFDocumentLoadingTask,
  type PDFDocumentProxy,
  type PDFPageProxy,
  type RenderTask,
} from 'pdfjs-dist';
import { findInkBox, planTiles, type Box, type Tile } from './pdf-geometry.ts';
import { MAX_ZOOM, MIN_ZOOM, DOUBLE_TAP_MS, DOUBLE_TAP_RADIUS_PX } from '../core/reader-input.ts';
interface Display {
  skipMetadata?: boolean;
  onPreview?: () => void;
  pageWidth?: (width: number, height: number, shape: number) => number;
  onCanvas?: (element: HTMLElement, canvas: HTMLCanvasElement, number: number) => void;
  onFrame?: (width: number, height: number) => void;
  onExitGuide?: () => void;
  onSwipe?: (delta: number) => void;
}

const FULL_PAGE: Box = { x: 0, y: 0, w: 1, h: 1 };
const GAP = 12;
const PREVIEW_SIZE = 512;

// Let the browser present the canvas before the worker starts its next job.
// Background tabs may not receive animation frames.
function presentPreview() {
  return new Promise<void>((resolve) => {
    const timer = window.setTimeout(resolve, 250);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      clearTimeout(timer);
      resolve();
    }));
  });
}
/** Pages kept ready on each side of the visible ones. */
const OVERSCAN_PAGES = 1;
const SETTLE_MS = 120;
const MAX_CONCURRENT = 2;
export const MAX_TILE_BYTES = 64 * 1024 * 1024;

export interface PdfSource {
  size: number;
  initial?: Uint8Array;
  read(start: number, end: number): Promise<ArrayBuffer | null>;
}

export function pdfTitles({ info, metadata }: Awaited<ReturnType<PDFDocumentProxy['getMetadata']>>) {
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  return { infoTitle: text((info as { Title?: unknown }).Title), xmpTitle: text(metadata?.get('dc:title')) };
}

// The shared structural pass has already resolved content and resources.
// Stop at the first rendered ink. An entirely blank document still visits every page.
export async function readablePages(file: PDFDocumentProxy) {
  const canvas = document.createElement('canvas');
  for (let number = 1; number <= file.numPages; number++) {
    const page = await file.getPage(number);
    try {
      const options = { annotationMode: AnnotationMode.DISABLE };
      const ops = await page.getOperatorList(options);
      if (!ops.fnArray.length) continue;
      const { width, height } = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: 1024 / Math.max(width, height) });
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      await page.render({ ...options, canvas, viewport, background: 'white' }).promise;
      const pixels = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
      if (pixels.data.some(channel => channel !== 255)) return file.numPages;
    } finally {
      page.cleanup();
      canvas.width = canvas.height = 0;
    }
  }
  throw Error('No readable PDF page');
}

export async function pdfPageText(document: PDFDocumentProxy, number: number) {
  const page = await document.getPage(number);
  const content = await page.getTextContent();
  return content.items.map((item) => ('str' in item ? item.str + (item.hasEOL ? '\n' : '') : '')).join('');
}

export interface PdfViewerStats {
  canvases: number;
  canvasBytes: number;
  peakCanvasBytes: number;
  runningTasks: number;
  loadedPages: number;
  textLayers: number;
  cancelledTasks: number;
}

interface PlacedTile {
  tile: Tile;
  scale: number;
  canvas: HTMLCanvasElement;
  usedAt: number;
}

interface PageSlot {
  number: number;
  /** Size in PDF points, before cropping. */
  width: number;
  height: number;
  crop: Box;
  top: number;
  element: HTMLElement;
  sheet: HTMLElement;
  proxy: PDFPageProxy | null;
  loading: Promise<PDFPageProxy | null> | null;
  preview: HTMLCanvasElement | null;
  tiles: Map<string, PlacedTile>;
  text: { layer: TextLayer; element: HTMLElement } | null;
  /** Keys of work that is queued or running, so it is not requested twice. */
  pending: Set<string>;
}

const ASSET_FOLDERS = { cMapUrl: 'cmaps/', standardFontDataUrl: 'standard_fonts/', wasmUrl: 'wasm/' };
/** PDF.js makes one of these for each document and asks it for every file. */
const assetsFrom = (read: (path: string) => Promise<Uint8Array>) =>
  class {
    fetch({ kind, filename }: { kind: keyof typeof ASSET_FOLDERS; filename: string }): Promise<Uint8Array> {
      return read(ASSET_FOLDERS[kind] + filename);
    }
  };

class ReaderTransport extends PDFDataRangeTransport {
  #source: PdfSource;
  #onError: (error: Error) => void;
  #closed = false;
  constructor(source: PdfSource, onError: (error: Error) => void) {
    super(source.size, source.initial?.slice() ?? null);
    this.#source = source;
    this.#onError = onError;
  }
  override requestDataRange(begin: number, end: number): void {
    this.#source.read(begin, end).then((bytes) => {
      // whoever asked is gone once the document is closing
      if (this.#closed) return;
      if (bytes) this.onDataRange(begin, new Uint8Array(bytes));
      else this.#onError(new Error('The document could not be read'));
    }, this.#onError);
  }
  close(): void {
    this.#closed = true;
  }
}

/**
 * Shows a PDF as a scrolling column. Only pages near the viewport hold anything:
 * a small preview, the sharp tiles that are on screen, and a selectable text layer.
 */
export class PdfViewer {
  #scroller: HTMLElement;
  #options: Display;
  #near = new Set<PageSlot>();
  #crop?: Box;
  #column = document.createElement('div');
  #assets: string;
  #readAsset: ((path: string) => Promise<Uint8Array>) | undefined;
  #port: Worker | null = null;
  #worker: PDFWorker | null = null;
  #onMove: (page: number, offset: number, fraction: number) => void;
  #task: PDFDocumentLoadingTask | null = null;
  #transport: ReaderTransport | null = null;
  #document: PDFDocumentProxy | null = null;
  #pages: PageSlot[] = [];
  #zoom = 1;
  #guided = false;
  #focus?: { page: PageSlot; box: Box; z: number; left: number; top: number };
  #events = new AbortController();
  #animation?: Animation;
  #firstPaint = Promise.withResolvers<void>();
  #opening = true;
  #idleTimer = 0;
  #snapTimer = 0;
  #turnTimer = 0;
  #deferredLayout = false;
  #anchor(page: PageSlot) {
    clearTimeout(this.#snapTimer);
    clearTimeout(this.#turnTimer);
    this.#scroller.scrollTop = page.top;
    this.#turnTimer = window.setTimeout(() => {
      this.#turnTimer = 0;
      if (this.#deferredLayout) this.#layout(this.getPosition(), true);
    }, 180);
  }
  #touching = false;
  #cancelTurn = () => {
    this.#animation?.cancel();
    this.#animation = undefined;
  };
  #tapTimer = 0;
  #cropping = false;
  #isLaidOut = false;
  #settleTimer = 0;
  #destroyed = false;
  #canvases = new Set<HTMLCanvasElement>();
  #canvasBytes = 0;
  #peakCanvasBytes = 0;
  #queue: Array<{ key: string; page: PageSlot; scale: number; run: () => Promise<void> }> = [];
  #running = 0;
  #tasks = new Map<RenderTask, { page: PageSlot; scale: number }>();
  #cancelled = 0;
  #size = '';
  // it always reports once at the start, when there is nothing to lay out again
  #resizeObserver = new ResizeObserver(() => {
    if (this.#sizeOfScroller !== this.#size) this.#layout();
  });
  #onScroll = () => {
    if (this.#animation) return;
    this.#snapAfterScroll();
    this.#update();
    this.#reportPosition();
  };

  #snapAfterScroll() {
    clearTimeout(this.#snapTimer);
    if (this.#turnTimer || this.#animation || !this.#fit || this.#touching || !this.#pages.length) return;
    const el = this.#scroller;
    if (el.scrollTop > this.#pages.at(-1)!.top) return;
    const target = this.#pages[this.getPosition().page - 1]!.top;
    if (Math.abs(target - el.scrollTop) > 0.5)
      this.#snapTimer = window.setTimeout(() => {
        if (!this.#animation && this.#fit && !this.#touching && el.scrollTop < this.#column.offsetHeight)
          el.scrollTo({ top: target, behavior: 'smooth' });
      }, SETTLE_MS);
  }

  constructor(
    options: {
      scroller: HTMLElement;
      /** The address of the PDF.js worker, or one that is already running. The viewer ends it. */
      worker: string | Worker;
      /** Same-origin folder with PDF.js fonts, character maps and decoders. */
      assetsUrl: string;
      /** Reads a file of that folder, where the PDF.js worker should not ask the network for it. */
      readAsset?: (path: string) => Promise<Uint8Array>;
      onZoom?: (zoom: number) => void;
      onTap?: (event: MouseEvent) => void;
      onMove?: (page: number, offset: number, fraction: number) => void;
    } & Display,
  ) {
    this.#options = options;
    if (typeof options.worker === 'string') GlobalWorkerOptions.workerSrc = options.worker;
    else {
      this.#port = options.worker;
      this.#worker = PDFWorker.create({ port: this.#port });
    }
    this.#readAsset = options.readAsset;
    this.#scroller = options.scroller;
    this.#assets = options.assetsUrl;
    this.#onMove = options.onMove ?? (() => {});
    this.#column.className = 'pdf-pages';
    this.#scroller.append(this.#column);
    this.#scroller.addEventListener('scroll', this.#onScroll, { passive: true });
    this.#gestures(options.onZoom, options.onTap);
  }

  #gestures(onZoom?: (zoom: number) => void, onTap?: (event: MouseEvent) => void) {
    const el = this.#scroller;
    const { signal } = this.#events;
    el.style.touchAction = 'pan-x pan-y';
    for (const type of ['pointerdown', 'wheel'])
      el.addEventListener(type, this.#cancelTurn, { signal, passive: true });
    const swipe = new GestureRecogniser(el.clientWidth);
    let dragged = false;
    for (const kind of ['down', 'move', 'up', 'cancel'] as const) {
      el.addEventListener(`pointer${kind}`, (e) => {
        if (kind === 'down') dragged = false;
        if (!this.#guided || kind === 'cancel') return void swipe.cancel(e.pointerId);
        swipe.viewportW = el.clientWidth;
        const seen = swipe[kind]({ id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp });
        if (seen?.kind === 'drag' || seen?.kind === 'pinch') dragged = true;
        if (seen?.kind === 'drag_end' && seen.axis === 'horizontal' && commitsSwipe(seen.totalX, seen.vx, el.clientWidth))
          this.#options.onSwipe?.(seen.totalX);
      }, { signal });
    }
    let pinch: { span: number; x: number; y: number; zoom: number } | undefined;
    let tap: MouseEvent | undefined;
    const cancelTap = () => {
      clearTimeout(this.#tapTimer);
      tap = undefined;
    };
    // A toolbar action between two taps breaks the double-tap sequence.
    el.ownerDocument.addEventListener(
      'pointerdown',
      (event) => {
        if (tap && !el.contains(event.target as Node)) cancelTap();
      },
      { capture: true, signal },
    );
    const focus = (clientX: number, clientY: number) => {
      const rect = el.getBoundingClientRect();
      return { x: clientX - rect.left, y: clientY - rect.top };
    };
    const zoomAt = (next: number, x: number, y: number) => {
      const ratio = next / this.#zoom;
      const fitted = this.#fit;
      // Gaps between pages keep their size. Hold the page under the fingers.
      const page = this.#pages[this.#at(el.scrollTop + y)];
      if (!page) return;
      const offset = (el.scrollTop + y - parseFloat(page.element.style.top)) * ratio;
      const left = (el.scrollLeft + x - this.#column.offsetLeft) * ratio - x;
      this.setZoom(next);
      el.scrollLeft = left + this.#column.offsetLeft;
      // A gesture over the padding of a short fitted sheet can otherwise
      // anchor in the preceding or following page when the padding disappears.
      const max = Math.max(0, parseFloat(page.element.style.height) - 1);
      const pan = fitted ? Math.max(0, Math.min(max, offset - y)) : offset - y;
      el.scrollTop = this.#fit ? page.top : page.top + pan;
      onZoom?.(this.#zoom);
    };
    const measure = (a: Touch, b: Touch) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    el.addEventListener(
      'touchstart',
      (event) => {
        this.#touching = true;
        clearTimeout(this.#snapTimer);
        const [a, b] = event.touches;
        if (!a || !b || pinch) return;
        event.preventDefault();
        cancelTap();
        if (this.#guided) return this.#options.onExitGuide?.();
        const { x, y } = focus((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2);
        pinch = { x, y, span: Math.max(1, measure(a, b)), zoom: this.#zoom };
        this.#column.style.transformOrigin = el.scrollLeft + x + 'px ' + (el.scrollTop + y) + 'px';
      },
      { passive: false, signal },
    );
    el.addEventListener(
      'touchmove',
      (event) => {
        const [a, b] = event.touches;
        if (!a || !b || !pinch) return;
        event.preventDefault();
        pinch.zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, (this.#zoom * measure(a, b)) / pinch.span));
        // Scale the resident tiles during the gesture. Lay out the document only once on release.
        this.#column.style.transform = 'scale(' + pinch.zoom / this.#zoom + ')';
      },
      { passive: false, signal },
    );
    const release = (event: TouchEvent) => {
      this.#touching = event.touches.length > 0;
      if (!this.#touching) this.#snapAfterScroll();
      if (!pinch || event.touches.length >= 2) return;
      this.#column.style.transform = '';
      if (event.type === 'touchend') zoomAt(pinch.zoom, pinch.x, pinch.y);
      pinch = undefined;
    };
    el.addEventListener('touchend', release, { signal });
    el.addEventListener('touchcancel', release, { signal });
    el.addEventListener(
      'click',
      (event) => {
        if (event.defaultPrevented || dragged || pinch || (!this.#guided && getSelection()?.type === 'Range')) return cancelTap();
        const center = tapZone(event.clientX, el.clientWidth) === 'center';
        const twice =
          center && tap && Math.hypot(event.clientX - tap.clientX, event.clientY - tap.clientY) <= DOUBLE_TAP_RADIUS_PX;
        cancelTap();
        if (twice && this.#guided) return this.#options.onExitGuide?.();
        onTap?.(event);
        if (twice) {
          const { x, y } = focus(event.clientX, event.clientY);
          zoomAt(this.#fit ? 2 : 1, x, y);
        } else if (center) {
          tap = event;
          this.#tapTimer = window.setTimeout(cancelTap, DOUBLE_TAP_MS);
        }
      },
      { signal },
    );
  }

  async outline(onFirstBatch?: (items: { href: string }[]) => void) {
    const doc = this.#document!;
    const result: { label: string; href: string; depth: number }[] = [];
    type Item = Awaited<ReturnType<PDFDocumentProxy['getOutline']>>[number];
    const resolve = async ({ item, depth }: { item: Item; depth: number }) => {
      try {
        const dest = typeof item.dest === 'string' ? await doc.getDestination(item.dest) : item.dest;
        if (!dest?.length) return;
        const index = typeof dest[0] === 'number' ? dest[0] : await doc.getPageIndex(dest[0]);
        if (Number.isInteger(index) && index >= 0 && index < doc.numPages)
          return { label: item.title, href: String(index), depth };
      } catch {
        // Keep the rest of the outline when one destination is missing.
      }
    };
    // A named entry costs two worker round trips. Resolve a small group in
    // parallel, keeping document order without flooding the rendering worker.
    const stack = (await doc.getOutline() ?? []).map((item) => ({ item, depth: 0 })).reverse();
    while (stack.length && !this.#destroyed) {
      const batch = [];
      while (stack.length && batch.length < 8) {
        const entry = stack.pop()!;
        batch.push(resolve(entry));
        const children = entry.item.items;
        for (let i = children.length - 1; i >= 0; i--)
          stack.push({ item: children[i]!, depth: entry.depth + 1 });
      }
      for (const item of await Promise.all(batch)) if (item) result.push(item);
      onFirstBatch?.(result.slice());
      onFirstBatch = undefined;
    }
    return result;
  }

  #match: { number: number; start: number; end: number } | undefined;
  #matchTimer = 0;

  showMatch(number: number, start: number, end: number) {
    this.#clearMatch();
    this.#match = { number, start, end };
    this.#paintMatch(this.#pages[number - 1]!);
  }

  #clearMatch() {
    clearTimeout(this.#matchTimer);
    this.#match = undefined;
    CSS.highlights?.delete('readwan-match');
  }

  #paintMatch(page: PageSlot) {
    const match = this.#match;
    if (match?.number !== page.number || !page.text || !CSS.highlights) return;
    const range = document.createRange();
    const walker = document.createTreeWalker(
      page.text.element,
      NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
    );
    let at = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.nodeName === 'BR') at++;
      if (node.nodeType !== Node.TEXT_NODE) continue;
      const end = at + node.nodeValue!.length;
      if (at <= match.start && match.start < end) range.setStart(node, match.start - at);
      if (at < match.end && match.end <= end) {
        range.setEnd(node, match.end - at);
        if (range.collapsed) return;
        CSS.highlights.set('readwan-match', new Highlight(range));
        this.#matchTimer = window.setTimeout(() => this.#clearMatch(), 2500);
        return;
      }
      at = end;
    }
  }

  pageText(number: number) {
    return pdfPageText(this.#document!, number);
  }

  async open(source: PdfSource, startPage = 1) {
    const failed = Promise.withResolvers<never>();
    failed.promise.catch(() => {});
    const options = {
      rangeChunkSize: 1 << 18,
      disableAutoFetch: true,
      disableStream: true,
      cMapUrl: `${this.#assets}cmaps/`,
      standardFontDataUrl: `${this.#assets}standard_fonts/`,
      iccUrl: `${this.#assets}iccs/`,
      wasmUrl: `${this.#assets}wasm/`,
      ...(this.#worker && { worker: this.#worker }),
      ...(this.#readAsset && { useWorkerFetch: false, BinaryDataFactory: assetsFrom(this.#readAsset) }),
      disableWorkerRendering: true,
      enableXfa: false,
      // a scan this large would take several hundred MB on its own
      maxImageSize: 64 * 1024 * 1024,
      verbosity: 0,
    };
    const prefix = startPage <= 1 && source.initial;
    const section = prefix && previewSection(prefix, source.size);
    let opening: HTMLCanvasElement | undefined;
    if (section && prefix) {
      // Larger covers may themselves span several chunks. Reuse those bytes
      // as initial data when the full document takes over.
      if (section.end > prefix.length) {
        const end = Math.min(source.size, Math.ceil(section.end / options.rangeChunkSize) * options.rangeChunkSize);
        const rest = await source.read(prefix.length, end);
        if (rest) {
          const initial = new Uint8Array(end);
          initial.set(prefix);
          initial.set(new Uint8Array(rest), prefix.length);
          source = { size: source.size, read: source.read.bind(source), initial };
        }
      }
      if (this.#destroyed) throw new Error('The document was closed');
      const preview = this.#task = getDocument({ ...options, data: section.document(source.initial!), stopAtErrors: true });
      const timeout = window.setTimeout(() => void preview.destroy().catch(() => {}), 4000);
      try {
        const page = await (await preview.promise).getPage(1);
        const { width, height } = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: 1024 / Math.max(width, height) });
        const canvas = document.createElement('canvas');
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        await page.render({ canvas, viewport, background: 'white' }).promise;
        if (!this.#destroyed) {
          opening = canvas;
          canvas.className = 'opening-preview';
          this.#scroller.append(canvas);
          this.#scroller.classList.add('fitted');
          this.#options.onPreview?.();
          await presentPreview();
        }
      } catch {
        // Unsupported resources or malformed hints fall back to the real page.
      } finally {
        clearTimeout(timeout);
        void preview.destroy().catch(() => {});
      }
    }
    if (this.#destroyed) throw new Error('The document was closed');
    this.#transport = new ReaderTransport(source, failed.reject);
    this.#task = getDocument({ ...options, range: this.#transport });
    this.#document = await Promise.race([this.#task.promise, failed.promise]);
    const start = Number.isInteger(startPage) && startPage >= 1 && startPage <= this.#document.numPages ? startPage : 1;
    const first = await Promise.race([this.#document.getPage(start), failed.promise]);
    const { width, height } = first.getViewport({ scale: 1 });
    for (let number = 1; number <= this.#document.numPages; number++)
      this.#pages.push(this.#createPage(number, width, height));
    this.#pages[start - 1]!.proxy = first;
    if (this.#destroyed) throw new Error('The document was closed');
    this.#layout();
    this.#scrollTo(start, 0);
    this.#update();
    // Give the opening preview the worker to itself. A failed or slow preview
    // must not strand the reader behind the opening screen.
    const fallback = window.setTimeout(this.#firstPaint.resolve, 4000);
    void this.#firstPaint.promise.then(() => {
      clearTimeout(fallback);
      this.#opening = false;
      opening?.remove();
      this.#update();
    });
    const empty = { infoTitle: '', xmpTitle: '' };
    const metadata = this.#options.skipMetadata ? Promise.resolve(empty)
      : this.#document.getMetadata().then(pdfTitles).catch(() => empty);
    this.#resizeObserver.observe(this.#scroller);
    this.#reportPosition();
    return { pages: this.#pages.length, metadata };
  }

  #createPage(number: number, width: number, height: number): PageSlot {
    const element = document.createElement('section');
    element.className = 'pdf-page';
    element.setAttribute('aria-label', `Page ${number}`);
    const sheet = document.createElement('div');
    sheet.className = 'pdf-sheet';
    element.append(sheet);
    this.#column.append(element);
    return {
      number,
      width,
      height,
      element,
      sheet,
      crop: FULL_PAGE,
      top: 0,
      proxy: null,
      loading: null,
      preview: null,
      tiles: new Map(),
      text: null,
      pending: new Set(),
    };
  }

  // --- Layout ---------------------------------------------------------------

  get #fit() { return this.#zoom <= 1.01; }

  /** CSS pixels per PDF point. Keep the entire cropped sheet inside a fitted slot. */
  #scaleOf(page: PageSlot, clientWidth = this.#scroller.clientWidth, clientHeight = this.#scroller.clientHeight): number {
    const wide = page.width * page.crop.w;
    const shape = wide / (page.height * page.crop.h);
    const width = this.#options.pageWidth?.(clientWidth, clientHeight, shape) ?? clientWidth;
    return Math.min(width, clientWidth, clientHeight * shape) / wide * this.#zoom;
  }

  get #devicePixelRatio(): number {
    return Math.min(devicePixelRatio || 1, 3);
  }

  get #sizeOfScroller(): string {
    return `${this.#scroller.clientWidth}x${this.#scroller.clientHeight}`;
  }

  #layout(anchor = this.#isLaidOut ? this.getPosition() : { page: 1, offset: 0 }, resizingPage = false): void {
    if (this.#destroyed || this.#pages.length === 0) return;
    this.#deferredLayout = false;
    this.#size = this.#sizeOfScroller;
    this.#isLaidOut = true;
    this.#scroller.classList.toggle('fitted', this.#fit);
    const { clientWidth, clientHeight: viewport } = this.#scroller;
    let top = 0;
    let widest = 0;
    for (const page of this.#pages) {
      const scale = this.#scaleOf(page, clientWidth, viewport);
      const { crop } = page;
      const width = page.width * crop.w * scale;
      const height = page.height * crop.h * scale;
      page.top = top;
      Object.assign(page.element.style, {
        top: `${top + (this.#fit ? (viewport - height) / 2 : 0)}px`,
        left: '50%',
        translate: '-50%',
        width: `${width}px`,
        height: `${height}px`,
      });
      Object.assign(page.sheet.style, {
        left: `${-crop.x * page.width * scale}px`,
        top: `${-crop.y * page.height * scale}px`,
        width: `${page.width * scale}px`,
        height: `${page.height * scale}px`,
      });
      // the text layer sizes itself from these, so zooming never rebuilds it
      page.element.style.setProperty('--paper-height', String(height));
      page.sheet.style.setProperty('--total-scale-factor', String(scale));
      page.sheet.style.setProperty('--scale-round-x', '1px');
      page.sheet.style.setProperty('--scale-round-y', '1px');
      top += this.#fit ? viewport : height + GAP;
      widest = Math.max(widest, width);
    }
    Object.assign(this.#column.style, { height: `${top}px`, width: `${widest}px` });
    // Slot boundaries at fit do not depend on the dimensions of other pages.
    const slot = this.#pages[anchor.page - 1]!;
    const target = slot.top + (this.#fit ? 0 : anchor.offset * parseFloat(slot.element.style.height));
    if (!this.#animation && !(resizingPage && this.#fit) && Math.abs(this.#scroller.scrollTop - target) > 0.5)
      this.#scroller.scrollTop = target;
    if (this.#focus) this.#frame(this.#focus.page, this.#focus.box);
    this.#settle();
  }

  /** Keep page slots and reading progress fitted. Only the focused page moves,
   * and PDF.js redraws the visible tiles at the final camera scale. */
  guide(enabled: boolean, box?: Box): void {
    if (enabled && !this.#guided) getSelection()?.removeAllRanges();
    this.#guided = enabled;
    const el = this.#scroller;
    el.classList.toggle('guided', enabled);
    el.style.touchAction = enabled ? 'none' : 'pan-x pan-y';
    const page = this.#pages[this.getPosition().page - 1]!;
    if (this.#focus && (!box || page !== this.#focus.page)) {
      this.#focus.page.element.style.transform = '';
      this.#focus = undefined;
    }
    if (enabled && this.#fit) this.#anchor(page);
    if (enabled && box) this.#frame(page, box);
    this.#settle();
  }

  #frame(page: PageSlot, box: Box): void {
    const { clientWidth: w, clientHeight: h } = this.#scroller;
    const scale = this.#scaleOf(page);
    const width = page.width * scale, height = page.height * scale;
    const source = page.crop;
    const rect = { x: -width * source.w / 2, y: -height * source.h / 2, w: width * source.w, h: height * source.h };
    const { x, y, z } = framePanel(box, { source, rect }, w, h);
    page.element.style.transform = `translate(${-x * z}px, ${-y * z}px) scale(${z})`;
    this.#focus = { page, box, z, left: (box.x + box.w / 2) * width * z - w / 2,
      top: (box.y + box.h / 2) * height * z - h / 2 };
    this.#options.onFrame?.(box.w * width * z, box.h * height * z);
  }

  #tileScale(page: PageSlot): number {
    return this.#scaleOf(page) * (this.#focus?.page === page ? this.#focus.z : 1);
  }

  /** Until zooming stops, the preview and old tiles are stretched by CSS. */
  #settle(): void {
    for (const [task, { page, scale }] of this.#tasks) {
      if (scale !== 0 && scale !== this.#tileScale(page)) this.#cancel(task);
    }
    this.#queue = this.#queue.filter((job) => {
      const keep = job.scale === 0 || job.scale === this.#tileScale(job.page);
      if (!keep) job.page.pending.delete(job.key);
      return keep;
    });
    clearTimeout(this.#settleTimer);
    this.#settleTimer = window.setTimeout(() => this.#update(), SETTLE_MS);
  }

  setZoom(zoom: number): void {
    const next = zoom <= 1.01 ? 1 : Math.min(MAX_ZOOM, zoom);
    if (next === this.#zoom) return;
    // keep the middle of the screen where it is
    const { scrollLeft, clientWidth } = this.#scroller;
    const middle = (scrollLeft + clientWidth / 2 - this.#column.offsetLeft) / this.#zoom;
    this.#cancelTurn();
    const anchor = this.getPosition();
    this.#zoom = next;
    this.#layout(anchor);
    this.#scroller.scrollLeft = middle * next - clientWidth / 2 + this.#column.offsetLeft;
  }

  async setCropping(enabled: boolean): Promise<void> {
    if (enabled === this.#cropping) return;
    this.#cropping = enabled;
    const preview = this.visiblePages()[0]?.preview;
    if (enabled && preview) this.#crop ??= this.#measureCrop(preview);
    for (const page of this.#pages) page.crop = enabled && this.#crop ? this.#crop : FULL_PAGE;
    this.#layout();
  }

  #measureCrop(preview: HTMLCanvasElement): Box {
    const context = preview.getContext('2d')!;
    return findInkBox(context.getImageData(0, 0, preview.width, preview.height));
  }

  getPosition(): { page: number; offset: number } {
    if (!this.#pages.length) return { page: 1, offset: 0 };
    const { scrollTop } = this.#scroller;
    const page = this.#pages[this.#at(scrollTop + (this.#fit ? this.#scroller.clientHeight / 2 : 1))]!;
    if (this.#fit) return { page: page.number, offset: 0 };
    // not `offsetHeight`: rounding it would move the page a little on every layout
    const height = parseFloat(page.element.style.height) || 1;
    return { page: page.number, offset: Math.min(1, Math.max(0, (scrollTop - page.top) / height)) };
  }

  // Relayout restores the anchor while tiles settle, without announcing a navigation.
  #scrollTo(number: number, offset: number): void {
    this.#cancelTurn();
    const page = this.#pages[Math.min(this.#pages.length, Math.max(1, number)) - 1];
    if (page) this.#scroller.scrollTop = page.top + (this.#fit ? 0 : offset * parseFloat(page.element.style.height));
  }

  goTo(number: number, offset = 0): void {
    this.#scrollTo(number, offset);
    // The reader draws and saves its opening position before the next scroll event.
    this.#onScroll();
  }

  goToFraction(fraction: number): void {
    if (this.#fit) return this.goTo(1 + Math.round(fraction * (this.#pages.length - 1)));
    this.#cancelTurn();
    this.#scroller.scrollTop = fraction * (this.#column.offsetHeight - this.#scroller.clientHeight);
    this.#onScroll();
  }

  scrollByScreen(direction: 1 | -1): void {
    this.turnPage(direction);
  }

  turnPage(direction: 1 | -1): void {
    const el = this.#scroller;
    if (!this.#fit) return el.scrollBy({ top: direction * el.clientHeight * 0.9, behavior: 'smooth' });
    const current = this.getPosition().page - 1;
    const fromEnd = direction < 0 && el.scrollTop >= this.#column.offsetHeight;
    const next = this.#pages[fromEnd ? current : current + direction];
    if (!next) {
      if (direction > 0) el.scrollTop = this.#column.offsetHeight;
      return;
    }
    // Commit the destination once. Move the resident sheets on the compositor,
    // without running layout, position sync or a tile pump on every frame.
    this.#cancelTurn();
    const delta = next.top - el.scrollTop;
    this.#anchor(next);
    this.#reportPosition();
    if (!next.preview || document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) return this.#update();
    const animation = this.#animation = this.#column.animate(
      [{ transform: `translateY(${delta}px)` }, { transform: 'none' }],
      { duration: 155, easing: 'ease-out' },
    );
    const finish = () => {
      if (this.#animation === animation) this.#animation = undefined;
      if (!this.#animation) this.#update();
    };
    void animation.finished.then(finish, finish);
  }

  #reportPosition(): void {
    if (this.#pages.length === 0) return;
    const { page, offset } = this.getPosition();
    const { scrollTop, clientHeight } = this.#scroller;
    const scrollHeight = this.#column.offsetHeight;
    this.#onMove(
      page,
      offset,
      scrollHeight > clientHeight ? Math.min(1, scrollTop / (scrollHeight - clientHeight)) : 1,
    );
  }

  // --- Deciding what to render ----------------------------------------------

  #at(y: number) {
    let lo = 0,
      hi = this.#pages.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.#pages[mid]!.top <= y) lo = mid;
      else hi = mid;
    }
    return lo;
  }

  visiblePages() {
    const { scrollTop, clientHeight } = this.#scroller;
    return this.#pages.slice(this.#at(scrollTop), this.#at(scrollTop + clientHeight - 1) + 1);
  }

  #update(): void {
    if (this.#destroyed || this.#animation || !this.#pages.length) return;
    const { scrollTop, clientHeight } = this.#scroller;
    const first = this.#at(scrollTop),
      last = this.#at(scrollTop + clientHeight - 1);
    const near = new Set(this.#pages.slice(Math.max(0, first - OVERSCAN_PAGES), last + 1 + OVERSCAN_PAGES));
    for (const page of this.#near) if (!near.has(page)) this.#release(page);
    this.#near = near;
    const visible = this.#pages.slice(first, last + 1);
    if (this.#opening) {
      const page = visible[0]!;
      if (!page.preview) this.#enqueue('preview', page, 0, () => this.#renderPreview(page));
      return this.#pump();
    }
    for (const page of visible) this.#fill(page, true);
    // A fast turn can overtake queued work for the previous page.
    const priority = (job: { page: PageSlot; key: string }) =>
      (visible.includes(job.page) ? 0 : 2) + Number(job.key !== 'preview');
    this.#queue.sort((a, b) => priority(a) - priority(b));
    clearTimeout(this.#idleTimer);
    this.#idleTimer = window.setTimeout(() => {
      if (this.#animation || this.#destroyed) return;
      const neighbors = [...near].filter((page) => !visible.includes(page));
      for (const page of neighbors)
        if (!page.preview) this.#enqueue('preview', page, 0, () => this.#renderPreview(page));
      for (const page of neighbors) this.#fill(page, false);
      this.#pump();
    }, SETTLE_MS);
    this.#evictTiles();
    this.#pump();
  }

  #fill(page: PageSlot, isVisible: boolean): void {
    if (!page.preview) this.#enqueue('preview', page, 0, () => this.#renderPreview(page));
    if (!isVisible && !this.#fit) return;
    if (isVisible && !page.text) this.#enqueue('text', page, 0, () => this.#renderText(page));
    const scale = this.#tileScale(page);
    for (const tile of this.#visibleTiles(page, scale)) {
      const placed = page.tiles.get(tile.key);
      if (placed?.scale === scale) placed.usedAt = performance.now();
      else this.#enqueue(`${tile.key}@${scale}`, page, scale, () => this.#renderTile(page, tile, scale));
    }
  }

  #visibleTiles(page: PageSlot, scale: number): Tile[] {
    const ratio = this.#devicePixelRatio * scale;
    if (this.#focus?.page === page) {
      // The DOM rectangle may still be mid-transition.
      const { left, top } = this.#focus;
      const dpr = this.#devicePixelRatio;
      return planTiles({ w: Math.floor(page.width * ratio), h: Math.floor(page.height * ratio) }, {
        x: left * dpr, y: top * dpr, w: this.#scroller.clientWidth * dpr, h: this.#scroller.clientHeight * dpr,
      });
    }
    if (this.#fit) {
      const w = page.width * ratio, h = page.height * ratio;
      return planTiles({ w: Math.floor(w), h: Math.floor(h) }, {
        x: w * page.crop.x, y: h * page.crop.y, w: w * page.crop.w, h: h * page.crop.h,
      });
    }
    const sheet = page.sheet.getBoundingClientRect();
    const view = this.#scroller.getBoundingClientRect();
    const dpr = this.#devicePixelRatio;
    return planTiles(
      { w: Math.floor(page.width * ratio), h: Math.floor(page.height * ratio) },
      {
        x: (view.left - sheet.left) * dpr,
        y: (view.top - sheet.top) * dpr,
        w: view.width * dpr,
        h: view.height * dpr,
      },
    );
  }

  #enqueue(key: string, page: PageSlot, scale: number, run: () => Promise<void>): void {
    if (page.pending.has(key)) return;
    page.pending.add(key);
    this.#queue.push({ key, page, scale, run });
  }

  #pump(): void {
    while (!this.#animation && this.#running < MAX_CONCURRENT && this.#queue.length > 0 && !this.#destroyed) {
      const job = this.#queue.shift()!;
      this.#running += 1;
      job
        .run()
        .catch((error: unknown) => {
          if (!(error instanceof RenderingCancelledException) && !this.#destroyed)
            console.warn('Page part failed', error);
        })
        .finally(() => {
          job.page.pending.delete(job.key);
          this.#running -= 1;
          this.#pump();
        });
    }
  }

  // --- Rendering ------------------------------------------------------------

  async #load(page: PageSlot): Promise<PDFPageProxy | null> {
    if (page.proxy) return page.proxy;
    page.loading ??= this.#document!.getPage(page.number).then((proxy) => {
      page.loading = null;
      if (this.#destroyed) return null;
      if (!this.#near.has(page)) {
        proxy.cleanup();
        return null;
      }
      const { width, height } = proxy.getViewport({ scale: 1 });
      if (width !== page.width || height !== page.height) {
        page.width = width;
        page.height = height;
        if (this.#turnTimer && this.#fit && !this.visiblePages().includes(page)) this.#deferredLayout = true;
        else this.#layout(this.getPosition(), true);
      }
      return (page.proxy = proxy);
    });
    return page.loading;
  }

  #createCanvas(width: number, height: number): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(width));
    canvas.height = Math.max(1, Math.floor(height));
    this.#canvases.add(canvas);
    this.#canvasBytes += canvas.width * canvas.height * 4;
    this.#peakCanvasBytes = Math.max(this.#peakCanvasBytes, this.#canvasBytes);
    return canvas;
  }

  #releaseCanvas(canvas: HTMLCanvasElement): void {
    if (!this.#canvases.delete(canvas)) return;
    this.#canvasBytes -= canvas.width * canvas.height * 4;
    // Safari keeps the backing store until the canvas is resized or collected
    canvas.width = 0;
    canvas.height = 0;
    canvas.remove();
  }

  /** The canvas is released if rendering is cancelled or fails. */
  async #paint(
    page: PageSlot,
    proxy: PDFPageProxy,
    scale: number,
    key: number,
    area: Box,
  ): Promise<HTMLCanvasElement> {
    const canvas = this.#createCanvas(area.w, area.h);
    const task = proxy.render({
      canvas,
      viewport: proxy.getViewport({ scale }),
      transform: [1, 0, 0, 1, -area.x, -area.y],
      annotationMode: AnnotationMode.ENABLE,
    });
    this.#tasks.set(task, { page, scale: key });
    try {
      await task.promise;
      return canvas;
    } catch (error) {
      this.#releaseCanvas(canvas);
      throw error;
    } finally {
      this.#tasks.delete(task);
    }
  }

  #cancel(task: RenderTask): void {
    this.#cancelled += 1;
    task.cancel();
  }

  async #renderPreview(page: PageSlot): Promise<void> {
    const proxy = await this.#load(page);
    if (!proxy || page.preview) return;
    const scale = PREVIEW_SIZE / Math.max(page.width, page.height);
    const canvas = await this.#paint(page, proxy, scale, 0, {
      x: 0,
      y: 0,
      w: page.width * scale,
      h: page.height * scale,
    });
    if (this.#destroyed || page.proxy !== proxy) return this.#releaseCanvas(canvas);
    canvas.className = 'preview';
    page.preview = canvas;
    page.sheet.prepend(canvas);
    if (this.#opening) {
      this.#options.onPreview?.();
      void presentPreview().then(this.#firstPaint.resolve);
    }
    this.#options.onCanvas?.(page.element, canvas, page.number);
    if (this.#cropping && !this.#crop && this.visiblePages().includes(page)) {
      this.#crop = this.#measureCrop(canvas);
      for (const slot of this.#pages) slot.crop = this.#crop;
      this.#layout();
    }
  }

  async #renderTile(page: PageSlot, tile: Tile, scale: number): Promise<void> {
    const proxy = await this.#load(page);
    if (!proxy || this.#animation || scale !== this.#tileScale(page)) return;
    const pixels = scale * this.#devicePixelRatio;
    const canvas = await this.#paint(page, proxy, pixels, scale, tile);
    if (this.#destroyed || page.proxy !== proxy || scale !== this.#tileScale(page))
      return this.#releaseCanvas(canvas);
    const percent = (value: number, whole: number) => `${(value / (whole * pixels)) * 100}%`;
    // relative to the sheet, so an old tile stretches correctly during a zoom
    Object.assign(canvas.style, {
      left: percent(tile.x, page.width),
      top: percent(tile.y, page.height),
      width: percent(tile.w, page.width),
      height: percent(tile.h, page.height),
    });
    page.sheet.insertBefore(canvas, page.text?.element ?? null);
    const previous = page.tiles.get(tile.key);
    if (previous) this.#releaseCanvas(previous.canvas);
    page.tiles.set(tile.key, { tile, scale, canvas, usedAt: performance.now() });
    this.#evictTiles();
    const wanted = this.#visibleTiles(page, scale);
    if (wanted.every(({ key }) => page.tiles.get(key)?.scale === scale)) {
      // the sharp page is complete: tiles from the previous zoom are now covered
      for (const [key, placed] of page.tiles) if (placed.scale !== scale) this.#removeTile(page, key);
    }
  }

  async #renderText(page: PageSlot): Promise<void> {
    const proxy = await this.#load(page);
    if (!proxy || page.text) return;
    const element = document.createElement('div');
    element.className = 'textLayer';
    const layer = new TextLayer({
      textContentSource: proxy.streamTextContent({ includeMarkedContent: true }),
      container: element,
      viewport: proxy.getViewport({ scale: this.#scaleOf(page) }),
    } as ConstructorParameters<typeof TextLayer>[0]);
    Object.assign(element.style, { width: '100%', height: '100%' });
    page.text = { layer, element };
    page.sheet.append(element);
    await layer.render().catch((error: unknown) => {
      if (page.text?.layer === layer) throw error;
    });
    this.#paintMatch(page);
  }

  // --- Letting go -----------------------------------------------------------

  #removeTile(page: PageSlot, key: string): void {
    const placed = page.tiles.get(key);
    if (!placed) return;
    page.tiles.delete(key);
    this.#releaseCanvas(placed.canvas);
  }

  /** Oldest first. A tile that is on screen was just touched, so it goes last. */
  #evictTiles(): void {
    if (this.#canvasBytes <= MAX_TILE_BYTES) return;
    const all = [...this.#near].flatMap((page) =>
      [...page.tiles.values()].map((placed) => ({ page, placed })),
    );
    const visible = this.visiblePages();
    all.sort((a, b) => Number(visible.includes(a.page)) - Number(visible.includes(b.page)) ||
      a.placed.usedAt - b.placed.usedAt);
    for (const { page, placed } of all) {
      if (this.#canvasBytes <= MAX_TILE_BYTES) return;
      this.#removeTile(page, placed.tile.key);
    }
  }

  #release(page: PageSlot): void {
    this.#queue = this.#queue.filter((job) => {
      if (job.page === page) page.pending.delete(job.key);
      return job.page !== page;
    });
    for (const [task, owner] of this.#tasks) if (owner.page === page) this.#cancel(task);
    page.text?.layer.cancel();
    page.text?.element.remove();
    page.text = null;
    for (const key of [...page.tiles.keys()]) this.#removeTile(page, key);
    if (page.preview) this.#releaseCanvas(page.preview);
    page.preview = null;
    page.proxy?.cleanup();
    page.proxy = null;
  }

  get stats(): PdfViewerStats {
    return {
      canvases: this.#canvases.size,
      canvasBytes: this.#canvasBytes,
      peakCanvasBytes: this.#peakCanvasBytes,
      runningTasks: this.#tasks.size,
      loadedPages: this.#pages.filter((page) => page.proxy).length,
      textLayers: this.#pages.filter((page) => page.text).length,
      cancelledTasks: this.#cancelled,
    };
  }

  /** True once every visible tile is sharp. */
  get isSettled(): boolean {
    return this.#running === 0 && this.#queue.length === 0;
  }

  async destroy(): Promise<void> {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#firstPaint.resolve();
    this.#clearMatch();
    this.#events.abort();
    this.#cancelTurn();
    clearTimeout(this.#tapTimer);
    clearTimeout(this.#turnTimer);
    clearTimeout(this.#snapTimer);
    clearTimeout(this.#idleTimer);
    this.#transport?.close();
    clearTimeout(this.#settleTimer);
    this.#resizeObserver.disconnect();
    this.#scroller.removeEventListener('scroll', this.#onScroll);
    const running = [...this.#tasks.keys()].map((task) => task.promise.catch(() => {}));
    for (const page of this.#pages) this.#release(page);
    await Promise.all(running);
    await this.#task?.destroy();
    this.#worker?.destroy();
    this.#port?.terminate();
    // tasks that were cancelled mid-paint have released their canvas by now
    this.#column.remove();
    this.#document = null;
    TextLayer.cleanup();
  }
}
