export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Tile extends Box {
  key: string;
}

export const TILE_SIZE = 1024;

export function intersect(a: Box, b: Box): Box | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const w = Math.min(a.x + a.w, b.x + b.w) - x;
  const h = Math.min(a.y + a.h, b.y + b.h) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : null;
}

/** Tiles of a page (in device pixels) that touch `visible`, nearest the top first. */
export function planTiles(page: { w: number; h: number }, visible: Box | null): Tile[] {
  const area = visible && intersect(visible, { x: 0, y: 0, ...page });
  if (!area) return [];
  const tiles: Tile[] = [];
  for (let row = Math.floor(area.y / TILE_SIZE); row * TILE_SIZE < area.y + area.h; row += 1) {
    for (let column = Math.floor(area.x / TILE_SIZE); column * TILE_SIZE < area.x + area.w; column += 1) {
      const x = column * TILE_SIZE;
      const y = row * TILE_SIZE;
      tiles.push({
        key: `${column}:${row}`,
        x,
        y,
        w: Math.min(TILE_SIZE, page.w - x),
        h: Math.min(TILE_SIZE, page.h - y),
      });
    }
  }
  return tiles;
}

const FULL_PAGE: Box = { x: 0, y: 0, w: 1, h: 1 };
/** Scanner speckle: a row or column needs this share of dark pixels to count. */
const MIN_INK_SHARE = 0.004;
/** Room left around the text, as a share of the page. */
const MARGIN = 0.015;
/** Cropping less than this is not worth shifting the page for. */
const MIN_GAIN = 0.04;

/**
 * The part of a page that has something on it, in fractions of the page. Compares
 * against the page's own corner colour, so yellowed scans crop as well as white ones.
 */
export function findInkBox({ data, width, height }: { data: ArrayLike<number>; width: number; height: number }): Box {
  const luma = (at: number) => data[at]! * 0.299 + data[at + 1]! * 0.587 + data[at + 2]! * 0.114;
  const paper = luma(0);
  const rows = new Uint32Array(height);
  const columns = new Uint32Array(width);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (Math.abs(luma((y * width + x) * 4) - paper) > 48) {
        rows[y]! += 1;
        columns[x]! += 1;
      }
    }
  }
  const span = (counts: Uint32Array, across: number): [number, number] | null => {
    const enough = (count: number) => count >= Math.max(1, across * MIN_INK_SHARE);
    const first = counts.findIndex(enough);
    if (first === -1) return null;
    return [first / counts.length, (counts.findLastIndex(enough) + 1) / counts.length];
  };
  const x = span(columns, height);
  const y = span(rows, width);
  if (!x || !y) return FULL_PAGE;
  const left = Math.max(0, x[0] - MARGIN);
  const top = Math.max(0, y[0] - MARGIN);
  const w = Math.min(1, x[1] + MARGIN) - left;
  const h = Math.min(1, y[1] + MARGIN) - top;
  // Stryker disable next-line EqualityOperator: previews are at most 512 px, and no size up to 1,000 px lands exactly on the limit
  return 1 - w < MIN_GAIN && 1 - h < MIN_GAIN ? FULL_PAGE : { x: left, y: top, w, h };
}
