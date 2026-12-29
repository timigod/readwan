// What goes along with a question: the words or the picture it is about, and the book up to there.
import type {
  CompanionAnchor,
  CompanionFocusKind,
  SpoilerScope,
} from '../../../packages/core/companion-contract.ts';
import { confidentPanels } from '../../spikes/visual/src/rules/views.ts';
import type { FixturePage } from '../../spikes/visual/src/fixtures/spec.ts';
import { dataURL } from '../../spikes/visual/src/worker/data-url.ts';
import type { ReaderFrame } from '../../spikes/literary/src/reader-frame.ts';
import { fitExcerpts, pagesOf, type AskInput, type Excerpt } from './companion/request.ts';
import {
  sliceEpubContext,
  readPaper,
  slicePdfContext,
  sliceVisualRegion,
  sliceWebtoonViewport,
  type CropPlan,
} from './companion/slice.ts';
import { cropUninvertedRegion, type CroppedImage } from './companion/crop.ts';
import { pageResponse } from './archive';
import { archiveFor } from './visual';
import { check } from './network';
import { MEANT, subjectOf, type Subject } from './rules';
import type { openPages } from './pdf';

export type Evidence = Pick<AskInput, 'here' | 'kind' | 'selection' | 'image' | 'earlier' | 'later'>;
export type About = { anchor: CompanionAnchor; question: string; scope: SpoilerScope };

const PASSAGE = 80_000,
  BOOK = 240_000;
/** What a word means where it stands needs only the lines before it. A name needs the book. */
const roomFor = (subject: Subject, question: string) =>
  question === MEANT ? 0 : subject === 'book' ? BOOK : PASSAGE;

/* ---------- a book ---------- */

type Section = { id: string; size: number; linear?: string; createDocument(): Promise<Document> };
type Target = { index: number; anchor?: (doc: Document) => Range | Element | number | null };
type OpenBook = {
  view: {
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

  async function gather(
    order: number[],
    room: number,
    near: 'first' | 'last',
    cut: (index: number, text: string) => [from: number, to: number],
  ) {
    let all: Excerpt[] = [],
      held = 0;
    for (const index of order) {
      // A long way from the reader only matters for the whole story.
      if (!room || (room === PASSAGE && held > room)) break;
      const text = await textOf(index);
      const [from, to] = cut(index, text);
      const marks = await marksIn(index);
      const inside = marks
        .filter((mark, i) => mark.at < to && (marks[i + 1]?.at ?? text.length) > from)
        .map(({ page, at }) => ({ page, at: Math.max(0, at - from) }));
      const excerpts = pagesOf(text.slice(from, to), inside, {
        from: fractionAt(index, from, text.length),
        span: sizes()[index] / Math.max(1, total()),
        length: Math.max(1, text.length),
      });
      held += to - from;
      all = near === 'last' ? [...excerpts, ...all] : [...all, ...excerpts];
    }
    return fitExcerpts(all, room, near);
  }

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
    /** `shown` is the number under the page, which wins over a count of its letters. */
    async evidence({ anchor, question, scope }: About, reading: string, shown?: number): Promise<Evidence> {
      const subject = subjectOf(anchor);
      const read = await spot(reading);
      const chosen = anchor.locator ? await spot(cfiOf(anchor)) : undefined;
      const past = chosen && (chosen.index - read.index || chosen.end - read.end) > 0;
      // Keep the spoiler horizon strictly at the reading ribbon so skipped chapters never leak
      // into safe evidence after a Contents jump.
      const limit = read;
      const counted = await pageAt(limit.index, Math.max(0, limit.end - 1));
      const page = opened()!.book.pageList?.length ? counted : (shown ?? counted);
      const fraction = fractionAt(limit.index, limit.end, limit.text.length);
      const here = { fraction, page, label: page ? `page ${page}` : `${Math.round(fraction * 100)}%` };
      const room = roomFor(subject, question);
      const count = opened()!.book.sections.length;
      const back = Array.from({ length: limit.index + 1 }, (_, i) => limit.index - i);
      const earlier = await gather(back, room, 'last', (i, text) => [
        0,
        i === limit.index ? limit.end : text.length,
      ]);
      const later =
        scope === 'spoilers_allowed'
          ? await gather(
              Array.from({ length: count - limit.index }, (_, i) => limit.index + i),
              BOOK,
              'first',
              (i, text) => [i === limit.index ? limit.end : 0, text.length],
            )
          : undefined;
      let selection: Evidence['selection'];
      if (chosen) {
        const tidy = (text: string) => text.replace(/\s+/g, ' ');
        const lead = tidy(chosen.text.slice(0, chosen.start));
        const text = anchor.quote ?? tidy(chosen.text.slice(chosen.start, chosen.end)).trim();
        if (text) {
          if (past) {
            selection = {
              text,
              before:
                scope === 'spoilers_allowed'
                  ? sliceEpubContext({
                      visibleText: lead + text,
                      selectedText: text,
                      here: lead.length + text.length,
                    }).before
                  : [],
            };
          } else {
            selection = {
              ...sliceEpubContext({
                visibleText: lead + text,
                selectedText: text,
                here: lead.length + text.length,
              }),
              page: await pageAt(chosen.index, chosen.start),
            };
          }
        }
      }
      const kind = subject === 'panel' ? 'region' : subject;
      return { here, kind, selection, earlier, later: later?.map(({ text }) => text) };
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
        here: { fraction, page, label: strip ? `${Math.round(fraction * 100)}%` : `page ${page}` },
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
const MOST_PAGES = 200;

export function paperPages(open: () => ReturnType<typeof openPages>, count: () => number) {
  let file: ReturnType<typeof openPages> | undefined;
  const texts = new Map<number, ReturnType<typeof readPaper>>();
  const opened = () => {
    file ??= open();
    file.catch(() => (file = undefined));
    return file;
  };
  /** The lines of a page in the order they are read: down one column, then down the next. */
  async function paperOf(page: number) {
    if (!texts.has(page)) texts.set(page, readPaper(page, await (await opened()).pieces(page)));
    return texts.get(page)!;
  }
  const textOf = async (page: number) => (await paperOf(page)).text;
  /** Nearest first. Of a very long file, the far part is read here and there. */
  async function gather(numbers: number[], room: number, near: 'first' | 'last') {
    const close = numbers.slice(0, MOST_PAGES / 2),
      far = numbers.slice(MOST_PAGES / 2),
      every = Math.ceil(far.length / (MOST_PAGES / 2));
    const all: Excerpt[] = [];
    let held = 0;
    for (const page of [...close, ...far.filter((_, i) => i % every === every - 1)]) {
      if (!room || (room === PASSAGE && held > room)) break;
      const words = (await textOf(page)).replace(/\s+/g, ' ').trim();
      held += words.length;
      if (words) all.push({ text: `Page ${page}. ${words}`, endFraction: page / count(), page });
    }
    return fitExcerpts(near === 'last' ? all.reverse() : all, room, near);
  }
  const wordsOf = ({ locator = '' }: CompanionAnchor): PdfWords | undefined =>
    locator.startsWith('{') ? JSON.parse(locator) : undefined;
  async function cut(anchor: CompanionAnchor, plan: (size: { width: number; height: number }) => CropPlan) {
    const page = (anchor.pageIndex ?? 0) + 1;
    const picture = await (await opened()).picture(page);
    try {
      return cropUninvertedRegion(plan(sizeOf(picture)), new Map([[page, picture]]));
    } finally {
      picture.close();
    }
  }
  const crop = (anchor: CompanionAnchor) => {
    const page = (anchor.pageIndex ?? 0) + 1;
    return cut(anchor, (size) =>
      sliceVisualRegion({ page, currentPage: page, ...size, rect: anchor.normRect }),
    );
  };
  return {
    crop,
    wordsOf,
    close: async () => void (await file?.catch(() => undefined))?.close(),
    async evidence(
      { anchor, question, scope }: About,
      reading: { page: number },
      pictures: boolean,
    ): Promise<Evidence> {
      const subject = subjectOf(anchor);
      const own = (anchor.pageIndex ?? 0) + 1;
      const past = anchor.pageIndex !== undefined && own > reading.page;
      const page = reading.page;
      const room = roomFor(subject, question);
      const earlier = await gather(
        Array.from({ length: page }, (_, i) => page - i),
        room,
        'last',
      );
      const later =
        scope === 'spoilers_allowed'
          ? await gather(
              Array.from({ length: count() - page }, (_, i) => page + 1 + i),
              BOOK,
              'first',
            )
          : undefined;
      const words = wordsOf(anchor);
      let selection: Evidence['selection'], image: CroppedImage | undefined;
      if (words) {
        if (past) {
          selection = { text: words.exactQuote, before: [] };
        } else {
          const [left, top] = [0, 1].map((side) => Math.min(...words.rects.map((r) => r[side])));
          const [right, bottom] = [0, 1].map((side) =>
            Math.max(...words.rects.map((r) => r[side] + r[side + 2])),
          );
          const x = Math.max(0, left - 0.02),
            y = Math.max(0, top - 0.02);
          const [firstLeft, firstTop, , firstHeight] = words.rects[0];
          const from = (await paperOf(own)).upTo(firstLeft, firstTop + firstHeight / 2);
          const slice = (size: { width: number; height: number }) =>
            slicePdfContext({
              page: own,
              currentPage: page,
              ...size,
              ...from,
              selectedText: words.exactQuote,
              selectionBox: { x, y, w: Math.min(1, right + 0.02) - x, h: Math.min(1, bottom + 0.02) - y },
            });
          const { crop: raster, ...rest } = slice({ width: 1, height: 1 });
          selection = rest;
          // An equation, or something too short to be sure of, is also shown as it is printed.
          if (raster && pictures) image = await cut(anchor, (size) => slice(size).crop!);
        }
      } else if (!past && (subject === 'panel' || (subject === 'page' && pictures))) image = await crop(anchor);
      if (subject === 'page') {
        const text = (await textOf(own)).trim();
        if (text) selection = past ? { text, before: [] } : { text, before: [], page: own };
      }
      return {
        here: { fraction: page / count(), page, label: `page ${page}` },
        kind: subject === 'panel' ? 'region' : subject,
        selection,
        image,
        earlier,
        later: later?.map(({ text }) => text),
      };
    },
  };
}
