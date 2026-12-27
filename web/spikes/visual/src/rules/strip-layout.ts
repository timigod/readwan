export interface StripLayout {
  dpr: number;
  /** Strip width and left offset in whole device pixels. */
  widthPx: number;
  leftPx: number;
  /** n + 1 cumulative slice boundaries in whole device pixels: slice i covers [boundaries[i], boundaries[i + 1]). */
  boundaries: number[];
}

export interface StripAnchor {
  index: number;
  /** Position inside the slice, 0 (top) to 1 (bottom). */
  fraction: number;
}

/**
 * Rounds the running total, never each slice, so neighbours share one integer edge (no hairline seams)
 * and rounding error never accumulates over hundreds of slices.
 */
export function layoutStrip(
  slices: ReadonlyArray<{ w: number; h: number }>,
  stripWidthCss: number,
  viewportWidthCss: number,
  dpr: number,
): StripLayout {
  const widthPx = Math.round(stripWidthCss * dpr);
  const boundaries = [0];
  let total = 0;
  for (const s of slices) {
    total += (s.h * widthPx) / s.w;
    boundaries.push(Math.round(total));
  }
  return { dpr, widthPx, leftPx: Math.round((viewportWidthCss * dpr - widthPx) / 2), boundaries };
}

/** Index of the slice containing device-pixel offset y, clamped to the ends. */
export function sliceAt(boundaries: readonly number[], y: number): number {
  let lo = 0;
  let hi = boundaries.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((boundaries[mid] as number) <= y) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export function visibleRange(boundaries: readonly number[], topPx: number, heightPx: number): [number, number] {
  return [sliceAt(boundaries, topPx), sliceAt(boundaries, topPx + heightPx - 1)];
}

/** Slices to hold, most important first: on screen, then ahead in the travel direction, then one behind. */
export function stripPriority(
  [first, last]: readonly [number, number],
  count: number,
  travelling: 'down' | 'up',
  ahead: number,
): number[] {
  const order: number[] = [];
  const push = (i: number) => {
    if (i >= 0 && i < count) order.push(i);
  };
  for (let i = first; i <= last; i++) push(i);
  for (let k = 1; k <= ahead; k++) push(travelling === 'down' ? last + k : first - k);
  push(travelling === 'down' ? first - 1 : last + 1);
  return order;
}

/** Reading position from what is on screen (the viewport's middle line), never from what is preloaded. */
export function anchorAt(boundaries: readonly number[], topPx: number, heightPx: number): StripAnchor {
  const y = topPx + heightPx / 2;
  const index = sliceAt(boundaries, y);
  const start = boundaries[index] as number;
  const end = boundaries[index + 1] as number;
  return { index, fraction: Math.min(1, Math.max(0, (y - start) / (end - start))) };
}

/** Scroll offset (device px) that puts an anchor back on the viewport's middle line, e.g. after rotation. */
export function scrollForAnchor(boundaries: readonly number[], anchor: StripAnchor, heightPx: number): number {
  const start = boundaries[anchor.index] as number;
  const end = boundaries[anchor.index + 1] as number;
  const max = Math.max(0, (boundaries[boundaries.length - 1] as number) - heightPx);
  return Math.min(max, Math.max(0, start + anchor.fraction * (end - start) - heightPx / 2));
}
