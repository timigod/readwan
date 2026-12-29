// What goes along with a question: the words or the picture it is about, and the book up to there.
import type {
  BookLocator,
  CompanionAnchor,
  CompanionFocusKind,
  SpoilerScope,
} from '../../../packages/core/companion-contract.ts';
import { confidentPanels } from '../../spikes/visual/src/rules/views.ts';
import type { FixturePage } from '../../spikes/visual/src/fixtures/spec.ts';
import { dataURL } from '../../spikes/visual/src/worker/data-url.ts';
import type { ReaderFrame } from '../../spikes/literary/src/reader-frame.ts';
import type { AskInput } from './companion/request.ts';
import {
  sliceEpubContext,
  sliceVisualRegion,
  sliceWebtoonViewport,
  type CropPlan,
} from './companion/slice.ts';
import { cropUninvertedRegion, type CroppedImage } from './companion/crop.ts';
import { pageResponse } from './archive';
import { archiveFor } from './visual';
import { check } from './network';
import { subjectOf } from './rules';
import type { openPages } from './pdf';

export type Evidence = Pick<AskInput, 'here' | 'kind' | 'selection' | 'image' | 'selectionLocator'> & {
  reference?: { page?: number; cfi: string };
};
export type About = {
  anchor: CompanionAnchor;
  question: string;
  scope: SpoilerScope;
  citation?: BookLocator;
};

/* ---------- a book ---------- */

type Section = { id: string; size: number; linear?: string; createDocument(): Promise<Document> };
type Target = { index: number; anchor?: (doc: Document) => Range | Element | number | null };
type OpenBook = {
  view: {
    getCFI(index: number, range?: Range): string;
    resolveNavigation(target: string): Target | undefined;
    lastLocation?: {
      cfi: string;
      section: { current: number };
      /** Where the page ends. */
      fraction: number;
      range?: Range;
      tocItem?: { href: string; label: string };
    };
    isFixedLayout?: boolean;
    /** The page numbers on the screen. */
    screens: {
      before(index: number): number;
      count(index: number): number;
      find(page: number): { index: number; fraction: number };
    };
    renderer: { getContents(): { doc: Document; index: number; overlayer?: Overlayer }[] };
  };
  book: { sections: Section[]; pageList?: { label: string; href: string }[] };
};
export type Overlayer = {
  add(key: string, range: Range, draw: (rects: DOMRectList) => SVGElement): void;
  remove(key: string): void;
};
const isRange = (found: unknown): found is Range => !!(found as Range | undefined)?.startContainer;
export const cfiOf = ({ locator = '' }: CompanionAnchor) =>
  locator.startsWith('{') ? (JSON.parse(locator).cfiRange as string) : locator;

/** The words of a chapter in one string, and where each piece of the page is in it. */
function readChapter(doc: Document) {
  const nodes: { node: Node; at: number }[] = [];
  let text = '';
  const root = doc.body ?? doc.documentElement;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_CDATA_SECTION, (node) =>
    node.parentElement?.closest('script, style, rt, rp, [hidden]')
      ? NodeFilter.FILTER_REJECT
      : NodeFilter.FILTER_ACCEPT,
  );
  let block: Element | null | undefined;
  while (walker.nextNode()) {
    const node = walker.currentNode;
    // Paragraphs without a space between them in the file must not run together.
    const now = node.parentElement?.closest(
      'p, div, li, td, th, h1, h2, h3, h4, h5, h6, blockquote, section',
    );
    if (now !== block) text += '\n';
    block = now;
    nodes.push({ node, at: text.length });
    text += node.nodeValue;
  }
  function offset(container: Node, inside: number) {
    const point = doc.createRange();
    point.setStart(container, inside);
    point.collapse(true);
    for (const { node, at } of nodes) {
      if (node === container) return at + inside;
      if (point.comparePoint(node, 0) >= 0) return at;
    }
    return text.length;
  }
  return { text, offset };
}

export function bookPages(frame: ReaderFrame) {
  const opened = () =>
    (frame.element.contentWindow as unknown as { readwanRenderer?: { current?: OpenBook } } | null)
      ?.readwanRenderer?.current;
  const texts = new Map<number, string>();
  const sizes = () =>
    opened()!.book.sections.map(({ linear, size }) => (linear !== 'no' && size > 0 ? size : 0));
  const before = (index: number) =>
    sizes()
      .slice(0, index)
      .reduce((sum, size) => sum + size, 0);
  const total = () => before(Infinity);
  async function chapter(index: number) {
    const read = readChapter(await opened()!.book.sections[index].createDocument());
    texts.set(index, read.text);
    return read;
  }
  const textOf = async (index: number) => texts.get(index) ?? (await chapter(index)).text;

  type Mark = { page: number; at: number };
  let printed: Promise<Map<number, Mark[]>> | undefined;
  /** The page numbers of the paper edition, if the book has them. */
  const printedPages = () =>
    (printed ??= (async () => {
      const { book, view } = opened()!;
      const targets = (book.pageList ?? []).flatMap(({ label, href }) => {
        const target = Number(label) > 0 ? view.resolveNavigation(href) : undefined;
        return target ? [{ page: Number(label), ...target }] : [];
      });
      const marks = new Map<number, Mark[]>();
      for (const index of new Set(targets.map((target) => target.index))) {
        const doc = await book.sections[index].createDocument();
        const { offset } = readChapter(doc);
        const here = targets
          .filter((target) => target.index === index)
          .map(({ page, anchor }) => {
            const found = anchor?.(doc);
            if (isRange(found)) return { page, at: offset(found.startContainer, found.startOffset) };
            return { page, at: found && typeof found === 'object' ? offset(found, 0) : 0 };
          });
        marks.set(
          index,
          here.sort((a, b) => a.at - b.at),
        );
      }
      return marks;
    })());
  /** Where each page begins in a chapter, counted like the reader counts them. */
  async function marksIn(index: number): Promise<Mark[]> {
    const { book, view } = opened()!;
    if (book.pageList?.length) return (await printedPages()).get(index) ?? [];
    if (view.isFixedLayout) return [{ page: index + 1, at: 0 }];
    if (!sizes()[index]) return [];
    const { length } = await textOf(index);
    const first = view.screens.before(index),
      count = view.screens.count(index);
    return Array.from({ length: count }, (_, i) => ({
      page: first + i + 1,
      at: Math.round((i / count) * length),
    }));
  }
  async function pageAt(index: number, at: number) {
    for (let i = index; i >= 0; i--) {
      const mark = (await marksIn(i)).findLast((one) => i < index || one.at <= at);
      if (mark) return mark.page;
    }
  }
  async function spot(cfi: string) {
    const { view, book } = opened()!;
    const target = view.resolveNavigation(cfi);
    if (!target) throw Error();
    const doc = await book.sections[target.index].createDocument();
    const { text, offset } = readChapter(doc);
    const found = target.anchor?.(doc);
    if (!isRange(found)) return { index: target.index, start: 0, end: text.length, text };
    return {
      index: target.index,
      start: offset(found.startContainer, found.startOffset),
      end: offset(found.endContainer, found.endOffset),
      text,
    };
  }
  const fractionAt = (index: number, at: number, length: number) =>
    Math.min(1, (before(index) + (sizes()[index] * at) / Math.max(1, length)) / Math.max(1, total()));

  return {
    opened,
    /** The page a kept passage is on. */
    async page(anchor: CompanionAnchor) {
      const { index, start } = await spot(cfiOf(anchor));
      return pageAt(index, start);
    },
    /** Where to go for a page that an answer names. */
    target(page: number): { href: string } | { fraction: number } {
      const item = opened()!.book.pageList?.find(({ label }) => Number(label) === page);
      if (item) return { href: item.href };
      const { view } = opened()!;
      if (view.isFixedLayout) return { fraction: (before(page - 1) + 1) / total() };
      const { index, fraction } = view.screens.find(page);
      // The end of a chapter is also the start of the next one.
      const inside = Math.min(1 - 1e-6, fraction) * sizes()[index];
      return { fraction: Math.min(1, (before(index) + inside) / Math.max(1, total())) };
    },
    async evidence({ anchor, citation }: About, reading: string, shown?: number): Promise<Evidence> {
      const subject = subjectOf(anchor);
      if (citation && 'sectionIndex' in citation) {
        const { sectionIndex, offset, cfi } = citation;
        const page = await pageAt(sectionIndex, offset);
        return {
          kind: 'book',
          here: { fraction: 0, label: '' },
          reference: { page, cfi: cfi || opened()!.view.getCFI(sectionIndex) },
        };
      }
      const read = await spot(reading);
      const chosen = anchor.locator ? await spot(cfiOf(anchor)) : undefined;
      const fraction = fractionAt(read.index, read.end, read.text.length);
      const here = {
        fraction,
        page: shown,
        label: shown ? `page ${shown}` : `${Math.round(fraction * 100)}%`,
        locator: { sectionIndex: read.index, offset: read.end, cfi: reading },
      };
      let selection: Evidence['selection'];
      if (chosen) {
        const text = anchor.quote ?? chosen.text.slice(chosen.start, chosen.end).trim();
        const lead = chosen.text.slice(Math.max(0, chosen.start - 2048), chosen.start);
        const end =
          chosen.index < read.index ? chosen.text.length : chosen.index === read.index ? read.end : 0;
        const tail = chosen.text.slice(chosen.end, Math.min(end, chosen.end + 2048));
        if (text)
          selection = sliceEpubContext({
            visibleText: lead + text + tail,
            selectedText: text,
            here: lead.length + text.length,
          });
      }
      const kind = subject === 'panel' ? 'region' : subject;
      return {
        here,
        kind,
        selection,
        selectionLocator: chosen
          ? { sectionIndex: chosen.index, offset: chosen.start, cfi: cfiOf(anchor) }
          : undefined,
      };
    },
  };
}

/* ---------- pictures ---------- */

type Pictures = {
  pages: FixturePage[];
  strip: boolean;
  /** The panel in view, when the others are still to come. */
  panel(page: number): number | null;
  viewport(): number;
};
async function load(url: string) {
  const response = await pageResponse({ url, archive: archiveFor(url) });
  if (!response.ok) await check(response.status);
  const image = new Image();
  // A disconnected WebKit reads no address of a Blob.
  image.src = dataURL(
    await response.arrayBuffer(),
    (response.headers.get('Content-Type') ?? 'image/jpeg').split(';')[0],
  );
  await image.decode();
  return image;
}
/** Strips of different widths are shown as one, so they are cut as one. */
async function widened(image: HTMLImageElement, width: number) {
  if (image.naturalWidth === width) return image;
  return createImageBitmap(image, {
    resizeWidth: width,
    resizeHeight: Math.max(1, Math.round((image.naturalHeight * width) / image.naturalWidth)),
    resizeQuality: 'high',
  });
}
const sizeOf = (image: HTMLImageElement | ImageBitmap) =>
  image instanceof HTMLImageElement
    ? { width: image.naturalWidth, height: image.naturalHeight }
    : { width: image.width, height: image.height };

/** The pages are only known once the book is open, so they are read each time. */
export function picturePages(book: Pictures) {
  const { strip, panel, viewport } = book;
  /** Cut from the page as it was published, whatever the theme shows. */
  async function crop({ pageIndex = 0, normRect }: CompanionAnchor): Promise<CroppedImage> {
    const { pages } = book;
    const first = await load(pages[pageIndex].file);
    const originals = new Map<number, HTMLImageElement | ImageBitmap>([[pageIndex + 1, first]]);
    const { width, height } = sizeOf(first);
    let plan: CropPlan;
    if (strip && normRect?.w === 1) {
      // As much of the strip as was on the screen, over as many parts as that takes.
      const bottom = (normRect.y + normRect.h) * height;
      const segments = [{ page: pageIndex + 1, width, height }];
      let reach = height;
      for (let i = pageIndex + 1; reach < bottom - 1 && i < pages.length; i++) {
        const next = await widened(await load(pages[i].file), width);
        originals.set(i + 1, next);
        segments.push({ page: i + 1, ...sizeOf(next) });
        reach += sizeOf(next).height;
      }
      plan = sliceWebtoonViewport({
        segments,
        scrollTop: normRect.y * height,
        viewportHeight: normRect.h * height,
      });
    } else {
      const active = panel(pageIndex);
      const orderedPanels = confidentPanels(pages[pageIndex].panels);
      plan = sliceVisualRegion({
        page: pageIndex + 1,
        currentPage: pageIndex + 1,
        width,
        height,
        rect: normRect,
        ...(active !== null && orderedPanels ? { guided: { activePanelIndex: active, orderedPanels } } : {}),
      });
    }
    return cropUninvertedRegion(plan, originals);
  }
  return {
    crop,
    /** Where a strip is on the screen, as a part of the slice at its top. */
    visible(top: number, boundaries: number[]): { pageIndex: number; normRect: CompanionAnchor['normRect'] } {
      const { pages } = book;
      const found = boundaries.findLastIndex((at) => at <= top + 1);
      const pageIndex = Math.min(pages.length - 1, Math.max(0, found));
      const height = boundaries[pageIndex + 1] - boundaries[pageIndex];
      return {
        pageIndex,
        normRect: {
          x: 0,
          y: Math.max(0, (top - boundaries[pageIndex]) / height),
          w: 1,
          h: viewport() / height,
        },
      };
    },
    async evidence({ anchor }: About, reading: { page: number; fraction: number }): Promise<Evidence> {
      const { pages } = book;
      const image = await crop(anchor);
      const page = Math.max(reading.page, ...image.pages);
      const { y = 0, h = 1 } = anchor.normRect ?? {};
      const seen = ((anchor.pageIndex ?? 0) + Math.min(1, y + h)) / pages.length;
      const fraction = strip ? Math.min(1, Math.max(reading.fraction, seen)) : page / pages.length;
      const known = pages[anchor.pageIndex ?? 0].panels?.boxes;
      const box = anchor.normRect;
      const kind: CompanionFocusKind = !box
        ? 'page'
        : known?.some((one) => one.x === box.x && one.y === box.y && one.w === box.w)
          ? 'panel'
          : 'region';
      return {
        selectionLocator: { pageIndex: anchor.pageIndex ?? page - 1 },
        here: {
          fraction,
          page,
          locator: { pageIndex: page - 1 },
          label: strip ? `${Math.round(fraction * 100)}%` : `page ${page}`,
        },
        kind,
        image,
      };
    },
  };
}

/* ---------- a PDF ---------- */

/** Chosen words of a PDF. `at` counts the letters before them on the page, without the spaces. */
export type PdfWords = {
  page: number;
  at: number;
  rects: [number, number, number, number][];
  exactQuote: string;
};
// The viewer owns the document. Read the text layer and unfiltered backing tiles it already rendered.
export function paperPages(_open: () => ReturnType<typeof openPages>, count: () => number) {
  const sheet = (page: number) => document.querySelectorAll<HTMLElement>('.pdf-sheet')[page - 1];
  const wordsOf = ({ locator = '' }: CompanionAnchor): PdfWords | undefined =>
    locator.startsWith('{') ? JSON.parse(locator) : undefined;
  async function crop(anchor: CompanionAnchor) {
    const page = (anchor.pageIndex ?? 0) + 1;
    const source = sheet(page);
    const preview = source?.querySelector<HTMLCanvasElement>('canvas.preview');
    if (!preview?.width) throw Error('Bring the page into view and try again.');
    const canvas = document.createElement('canvas');
    const scale = 2048 / Math.max(preview.width, preview.height);
    canvas.width = Math.max(1, Math.round(preview.width * scale));
    canvas.height = Math.max(1, Math.round(preview.height * scale));
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(preview, 0, 0, canvas.width, canvas.height);
    for (const tile of source.querySelectorAll<HTMLCanvasElement>('canvas:not(.preview)')) {
      const { left, top, width, height } = tile.style;
      ctx.drawImage(
        tile,
        (parseFloat(left) * canvas.width) / 100,
        (parseFloat(top) * canvas.height) / 100,
        (parseFloat(width) * canvas.width) / 100,
        (parseFloat(height) * canvas.height) / 100,
      );
    }
    const picture = await createImageBitmap(canvas);
    canvas.width = 0;
    try {
      const plan = sliceVisualRegion({ page, currentPage: page, ...sizeOf(picture), rect: anchor.normRect });
      return cropUninvertedRegion(plan, new Map([[page, picture]]));
    } finally {
      picture.close();
    }
  }
  return {
    crop,
    wordsOf,
    close: async () => {},
    async evidence({ anchor }: About, { page }: { page: number }, pictures: boolean): Promise<Evidence> {
      const subject = subjectOf(anchor);
      const own = (anchor.pageIndex ?? page - 1) + 1;
      const words = wordsOf(anchor);
      let selection: Evidence['selection'], image: CroppedImage | undefined;
      if (words) {
        const visible = sheet(own)?.querySelector('.textLayer')?.textContent ?? '';
        // The saved offset counts non-space UTF-16 units, just like the viewer's selection.
        let start = 0,
          end = 0,
          seen = 0;
        const stop = words.at + words.exactQuote.replace(/\s/g, '').length;
        while (end < visible.length && seen < stop) {
          if (seen === words.at) start = end;
          if (!/\s/.test(visible[end])) seen++;
          end++;
        }
        const lead = visible.slice(Math.max(0, start - 2048), start);
        selection = sliceEpubContext({
          visibleText: lead + words.exactQuote + visible.slice(end, end + 2048),
          selectedText: words.exactQuote,
          here: lead.length + words.exactQuote.length,
        });
        if (pictures && own <= page && /[\p{Sm}²³√∫∑^]/u.test(words.exactQuote)) {
          const x = Math.max(0, Math.min(...words.rects.map((r) => r[0])) - 0.02),
            y = Math.max(0, Math.min(...words.rects.map((r) => r[1])) - 0.02);
          image = await crop({
            ...anchor,
            normRect: {
              x,
              y,
              w: Math.max(...words.rects.map((r) => r[0] + r[2])) + 0.02 - x,
              h: Math.max(...words.rects.map((r) => r[1] + r[3])) + 0.02 - y,
            },
          });
        }
      } else if (own <= page && pictures && (subject === 'panel' || subject === 'page'))
        image = await crop(anchor);
      return {
        here: { fraction: page / count(), page, label: `page ${page}`, locator: { pageIndex: page - 1 } },
        kind: subject === 'panel' ? 'region' : subject,
        selection,
        image,
        selectionLocator: { pageIndex: own - 1 },
      };
    },
  };
}
