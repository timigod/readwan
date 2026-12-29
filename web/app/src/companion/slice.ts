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

function following(text: string): string[] {
  const bytes = encoder.encode(text.trimStart());
  const result = new TextDecoder().decode(bytes.subarray(0, 2048), { stream: true });
  return result ? [result] : [];
}

export type TextSlice = { text: string; before: string[]; after?: string[]; page?: number };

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
  return {
    text: selectedText,
    before: preceding(prefix.slice(0, -selectedText.length)),
    after: following(visibleText.slice(here)),
  };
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
  const scale = Math.min(1, 1568 / Math.max(width, height), Math.sqrt(1_600_000 / (width * height)));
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

/** A run of letters on a page, in parts of its width and height. */
export type PdfPiece = { text: string; x: number; y: number; w: number; h: number };

/** Pieces that stand on one line, and close enough to be read as one. */
function printedLines(pieces: readonly PdfPiece[]) {
  const lines: PdfPiece[] = [];
  for (const piece of pieces) {
    const near = lines.filter(
      (line) =>
        Math.abs(line.y + line.h / 2 - piece.y - piece.h / 2) < Math.min(line.h, piece.h) / 2 &&
        // The page is taller than it is wide, so a letter is wider here than it is high.
        Math.max(piece.x - line.x - line.w, line.x - piece.x - piece.w) < piece.h * 1.5,
    );
    const line = { ...piece };
    // What came between two runs of letters joins them.
    for (const other of near) {
      lines.splice(lines.indexOf(other), 1);
      const [first, last] = other.x <= line.x ? [other, { ...line }] : [{ ...line }, other];
      const right = Math.max(first.x + first.w, last.x + last.w),
        bottom = Math.max(first.y + first.h, last.y + last.h);
      line.text = first.text.trimEnd() + ' ' + last.text.trimStart();
      line.x = first.x;
      line.y = Math.min(first.y, last.y);
      line.w = right - line.x;
      line.h = bottom - line.y;
    }
    lines.push(line);
  }
  return lines.sort((a, b) => a.y - b.y || a.x - b.x);
}
const lettersIn = (lines: readonly PdfPiece[]) => lines.reduce((sum, line) => sum + line.text.length, 0);
/** Two columns where hardly a line crosses the strip between them, and both sides have a fair share. */
function columnsOf(lines: PdfPiece[]): PdfPiece[][] {
  const left = Math.min(...lines.map((line) => line.x)),
    right = Math.max(...lines.map((line) => line.x + line.w));
  for (const part of [0.5, 0.46, 0.54, 0.42, 0.58, 0.34, 0.66]) {
    const at = left + (right - left) * part;
    const first = lines.filter((line) => line.x + line.w <= at),
      second = lines.filter((line) => line.x >= at),
      across = lines.filter((line) => !first.includes(line) && !second.includes(line));
    const all = lettersIn(lines);
    if (Math.min(lettersIn(first), lettersIn(second)) <= all / 5 || lettersIn(across) > all / 6) continue;
    // A title over both is read first, and what stands under both last.
    const body = Math.min(...second.map((line) => line.y));
    return [
      ...columnsOf(first).map((column, i) =>
        i ? column : [...across.filter((line) => line.y < body), ...column],
      ),
      ...columnsOf(second),
      across.filter((line) => line.y >= body),
    ];
  }
  return [lines];
}
/** A page of a PDF in the order it is read, and what comes before a point on it. */
export function readPaper(page: number, pieces: readonly PdfPiece[]) {
  const columns = columnsOf(printedLines(pieces));
  const lines = columns.flatMap((column, index) =>
    column.map((line, order) => ({ ...line, page, column: index, order })),
  );
  const far = (line: PdfPiece, x: number, y: number) =>
    Math.max(line.x - x, 0, x - line.x - line.w) + Math.max(line.y - y, 0, y - line.y - line.h);
  return {
    text: lines.map((line) => line.text).join('\n'),
    upTo(x: number, y: number): { lines: PdfLine[]; column: number; order: number } {
      const [at] = [...lines].sort((a, b) => far(a, x, y) - far(b, x, y));
      if (!at) return { lines: [], column: 0, order: 0 };
      // The words of the same line that stand before it.
      const cut = Math.round((Math.max(0, x - at.x) / at.w) * at.text.length);
      const start = at.text.slice(0, at.text.lastIndexOf(' ', cut) + 1).trim();
      return {
        lines: [
          ...lines.map(({ text, page, column, order }) => ({ text, page, column, order })),
          ...(start ? [{ text: start, page, column: at.column, order: at.order - 0.5 }] : []),
        ],
        column: at.column,
        order: at.order,
      };
    },
  };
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
