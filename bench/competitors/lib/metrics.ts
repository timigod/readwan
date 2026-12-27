/** One screen capture, reduced to brightness. `t` is epoch milliseconds. */
export interface Frame {
  t: number;
  w: number;
  h: number;
  luma: Uint8Array;
}

/** Brightness at or above this is "white" for the dark-mode flash test. */
const WHITE = 230;
/** A flash must whiten this much more of the screen than the settled pages on either side of the turn. */
const FLASH_SHARE = 0.2;
/** A tile whose brightest and darkest pixels are closer than this holds no picture. JPEG noise stays well below it. */
const FLAT = 24;
/** Mean brightness difference under which two tiles show the same thing. */
const SAME = 10;
/** Share of the finished page that must be on screen before it counts as visible. */
const VISIBLE_SHARE = 0.8;

interface Tile {
  contrast: number;
  mean: number;
}

/** Whole tiles only, in rows; a partial tile at the edge could look flat for lack of pixels. */
export function tiles(frame: Frame, size: number): Tile[][] {
  return Array.from({ length: Math.floor(frame.h / size) }, (_, row) =>
    Array.from({ length: Math.floor(frame.w / size) }, (_, col) => {
      let low = 255;
      let high = 0;
      let sum = 0;
      for (let y = row * size; y < (row + 1) * size; y++) {
        for (const v of frame.luma.subarray(y * frame.w + col * size, y * frame.w + (col + 1) * size)) {
          low = Math.min(low, v);
          high = Math.max(high, v);
          sum += v;
        }
      }
      return { contrast: high - low, mean: sum / (size * size) };
    }),
  );
}

export function whiteShare(frame: Frame): number {
  return frame.luma.reduce((n, v) => n + (v >= WHITE ? 1 : 0), 0) / frame.luma.length;
}

const pictured = (t: Tile): boolean => t.contrast >= FLAT;


/** Share of the finished page's pictured tiles that already look the same in `now`. */
const sameTiles = (now: Tile[][], settled: Tile[][]): number => {
  const pairs = settled.flatMap((row, r) => row.map((tile, c) => [now[r]![c]!, tile] as const)).filter(([, tile]) => pictured(tile));
  return pairs.filter(([x, y]) => Math.abs(x.mean - y.mean) < SAME && Math.abs(x.contrast - y.contrast) < 4 * SAME).length / pairs.length;
};

/** Whether `now` shows most of the picture in `settled`. A flat `settled` screen is never shown: it has no picture. */
export function shows(now: Frame, settled: Frame, tile: number): boolean {
  return sameTiles(tiles(now, tile), tiles(settled, tile)) >= VISIBLE_SHARE;
}

/** Whether `now` holds a picture that was not already on screen in `before`, such as a start page. */
export function isNewPicture(now: Frame, before: Frame, tile: number): boolean {
  return shows(now, now, tile) && !shows(before, now, tile);
}

/**
 * Milliseconds from `start` to the first frame that shows most of what the finished page shows. Null when the last
 * frame holds nothing that was not already there before `start`: the book never appeared.
 */
export function firstVisibleMs(frames: readonly Frame[], start: number, tile: number): number | null {
  const settled = frames.at(-1)!;
  const before = frames.findLast((f) => f.t < start);
  if (!shows(settled, settled, tile) || (before && shows(before, settled, tile))) return null;
  return frames.find((f) => f.t >= start && shows(f, settled, tile))!.t - start;
}

export interface FlashResult {
  /** Turns after which the screen settled on different content; a reader that ignored the input scores nothing. */
  turnsObserved: number;
  whiteFrames: number;
  turnsWithFlash: number;
}

/** Counts frames that are much whiter than both settled ends of the turn they fall in. */
export function countWhiteFlashes(frames: readonly Frame[], turnTimes: readonly number[]): FlashResult {
  const result: FlashResult = { turnsObserved: 0, whiteFrames: 0, turnsWithFlash: 0 };
  let before = frames.findLast((f) => f.t < turnTimes[0]!)!;
  turnTimes.forEach((time, i) => {
    const during = frames.filter((f) => f.t >= time && f.t < (turnTimes[i + 1] ?? Infinity));
    const after = during.at(-1);
    if (!after || after.luma.every((v, p) => Math.abs(v - before.luma[p]!) < FLAT)) return;
    const allowed = Math.max(whiteShare(before), whiteShare(after)) + FLASH_SHARE;
    const white = during.filter((f) => whiteShare(f) > allowed).length;
    result.turnsObserved++;
    result.whiteFrames += white;
    if (white > 0) result.turnsWithFlash++;
    before = after;
  });
  return result;
}

/**
 * Share of the strip left unpainted while it scrolls. The fixture has detail in every tile, so a flat tile means the
 * reader had nothing to show. The best-painted frame, which may be `resting` from before the scroll, tells us which
 * columns the strip occupies. Null when no strip was ever on screen.
 */
export function blankTileShare(frames: readonly Frame[], resting: Frame, tile: number): number | null {
  const painted = (rows: Tile[][]) => rows.flat().filter(pictured).length;
  const reference = [resting, ...frames].map((f) => tiles(f, tile)).reduce((best, rows) => (painted(rows) > painted(best) ? rows : best));
  const columns = reference[0]!.map((_, c) => c).filter((c) => reference.filter((row) => pictured(row[c]!)).length >= reference.length * VISIBLE_SHARE);
  if (columns.length === 0) return null;
  const strip = frames.flatMap((f) => tiles(f, tile)).flatMap((row) => columns.map((c) => row[c]!));
  return strip.filter((t) => !pictured(t)).length / strip.length;
}

export interface LayoutShift {
  /** Milliseconds, ascending. */
  t: number;
  value: number;
}

/** Cumulative Layout Shift as web.dev defines it: the worst session, with gaps under 1 s and at most 5 s long. */
export function cumulativeLayoutShift(shifts: readonly LayoutShift[]): number {
  let worst = 0;
  let sum = 0;
  let first = 0;
  let last = -Infinity; // so the first shift always opens a session
  for (const { t, value } of shifts) {
    if (t - last >= 1000 || t - first >= 5000) {
      sum = 0;
      first = t;
    }
    last = t;
    sum += value;
    worst = Math.max(worst, sum);
  }
  return worst;
}

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}
