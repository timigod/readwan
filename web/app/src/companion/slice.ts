import type { NormRect } from '../../../../packages/core/source-adapter.ts';

const encoder = new TextEncoder();

/** Keep a complete UTF-8 tail. Prefer a word break, with a character break for continuous text. */
function preceding(text: string): string[] {
  const bytes = encoder.encode(text.trimEnd());
  if (!bytes.length) return [];
  if (bytes.length <= 2048) return [text.trimEnd()];
  const tail = new TextDecoder().decode(bytes.slice(-2048)).replace(/^\uFFFD+/u, '');
  const space = tail.search(/\s/u);
  return [space < 0 ? tail : tail.slice(space).trimStart()];
}

export type TextSlice = { text: string; before: string[]; page?: number };

/** here is the exclusive end of the selected range in visibleText, in DOM string offsets.
 * A locator's suffix and the rest of the chapter are never part of this range. */
export function sliceEpubContext(input: {
  visibleText: string;
  selectedText: string;
  here: number;
  anchorSuffix?: string;
}): TextSlice {
  const { visibleText, anchorSuffix, here } = input;
  let { selectedText } = input;
  const prefix = visibleText.slice(0, here);
  // Some range adapters return the locator context joined to the quote.
  if (anchorSuffix && !prefix.endsWith(selectedText)) selectedText = selectedText.split(anchorSuffix)[0];
  if (!Number.isInteger(here) || here !== prefix.length || !selectedText || !prefix.endsWith(selectedText))
    throw new RangeError('Selection is outside the reading limit.');
  return { text: selectedText, before: preceding(prefix.slice(0, -selectedText.length)) };
}

type Size = { width: number; height: number };
type Page = Size & { page: number };
type PixelRect = { x: number; y: number; w: number; h: number };
export type CropPiece = Page & {
  source: PixelRect;
  top: number;
  /** Original source coordinates, rounded outwards before any scaling. */
  masks: PixelRect[];
};
export type CropPlan = Size & {
  pieces: CropPiece[];
  output: Size;
};

function positive(n: number) {
  if (!Number.isSafeInteger(n) || n < 1) throw new RangeError('Invalid page or size.');
}

function plan(width: number, height: number, pieces: CropPiece[]): CropPlan {
  const scale = Math.min(1, 1024 / Math.max(width, height));
  return {
    width,
    height,
    pieces,
    output: {
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale)),
    },
  };
}

const full: NormRect = { x: 0, y: 0, w: 1, h: 1 };
function pixels({ x, y, w, h }: NormRect, width: number, height: number): PixelRect {
  const left = Math.max(0, Math.floor(x * width)),
    top = Math.max(0, Math.floor(y * height));
  const right = Math.min(width, Math.ceil((x + w) * width)),
    bottom = Math.min(height, Math.ceil((y + h) * height));
  if (!(w > 0 && h > 0 && right > left && bottom > top) || ![x, y, w, h].every(Number.isFinite))
    throw new RangeError('Invalid selection.');
  return { x: left, y: top, w: right - left, h: bottom - top };
}

export type VisualSelection = Page & {
  currentPage: number;
  rect?: NormRect;
  /** Confident boxes in reading order, including right-to-left order for manga. */
  guided?: { activePanelIndex: number; orderedPanels: readonly NormRect[] };
};

export function sliceVisualRegion(input: VisualSelection) {
  const { page, currentPage, width, height, rect = full, guided } = input;
  positive(page);
  positive(currentPage);
  positive(width);
  positive(height);
  if (page > currentPage) throw new RangeError('Unread page.');
  const source = pixels(rect, width, height);
  let masks: PixelRect[] = [];
  if (guided) {
    const { activePanelIndex: index, orderedPanels } = guided;
    if (!Number.isInteger(index) || !orderedPanels[index]) throw new RangeError('Unknown panel.');
    masks = orderedPanels.slice(index + 1).map((box) => pixels(box, width, height));
  }
  return {
    rect: { x: source.x / width, y: source.y / height, w: source.w / width, h: source.h / height },
    ...plan(source.w, source.h, [{ page, width, height, source, masks, top: 0 }]),
  };
}

/** A spread may arrive as one bitmap. The left page ends at its own width, before the gutter. */
export function sliceComicRegion(input: VisualSelection & { rightPageWidth?: number }) {
  const crop = sliceVisualRegion(input);
  if (input.rightPageWidth !== undefined) {
    positive(input.rightPageWidth);
    crop.pieces[0].width += input.rightPageWidth;
  }
  return crop;
}

export interface PdfLine {
  page: number;
  column: number;
  order: number;
  text: string;
}
export function slicePdfContext(
  input: Page & {
    currentPage: number;
    lines: readonly PdfLine[];
    column: number;
    order: number;
    selectedText: string;
    selectionBox?: NormRect;
    region?: NormRect;
  },
) {
  const { lines, page, column, order, selectedText: text, region, selectionBox } = input;
  const crop = sliceVisualRegion({ ...input, rect: region ?? selectionBox });
  const before = preceding(
    lines
      .filter((line) => line.page === page && line.column === column && line.order < order)
      .sort((a, b) => a.order - b.order)
      .map((line) => line.text)
      .join('\n'),
  );
  const raster = region || text.trim().length < 12 || /[\p{Sm}²³√∫∑^]/u.test(text);
  if (raster && !selectionBox && !region) throw new RangeError('Select the area to include.');
  return { page, text, before, crop: raster ? crop : undefined };
}

/** Stacked strips use a common pixel width. Drop partially visible boundary rows. */
export function sliceWebtoonViewport({
  segments,
  scrollTop,
  viewportHeight,
}: {
  segments: readonly Page[];
  scrollTop: number;
  viewportHeight: number;
}): CropPlan {
  const start = Math.max(0, Math.ceil(scrollTop)),
    end = Math.floor(scrollTop + viewportHeight);
  const pieces: CropPiece[] = [];
  let offset = 0,
    total = 0;
  for (const { page, width, height } of segments) {
    positive(page);
    positive(width);
    positive(height);
    const y = Math.max(0, start - offset),
      h = Math.min(height, end - offset) - y;
    if (h > 0) {
      if (width !== segments[0].width) throw new RangeError('Different strip widths.');
      pieces.push({ page, width, height, source: { x: 0, y, w: width, h }, top: total, masks: [] });
      total += h;
    }
    offset += height;
  }
  positive(total);
  return plan(segments[0].width, total, pieces);
}

export { cropUninvertedRegion } from './crop.ts';
export { buildCompanionAskRequest, createCompanionSlip } from './request.ts';
