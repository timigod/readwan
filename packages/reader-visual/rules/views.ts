import type { ReadingDirection } from '../../core/interaction-contract.ts';
import type { PanelSet, Rect } from '../manifest.ts';

export const GUIDED_CONFIDENCE_FLOOR = 0.8;

export interface ViewPage {
  w: number;
  h: number;
  chapter: number;
  split: 'first' | 'second' | null;
  crop: Rect;
  /** Wide scans are never paired with a neighbour. */
  wide?: boolean;
}

/** A page placed in view space: CSS pixels, with (0, 0) at the viewport centre when fitted. */
export interface Placed {
  page: number;
  /** Where the visible (cropped) part of the page goes. */
  rect: Rect;
  /** The visible part of the page in 0..1 page coordinates. */
  source: Rect;
}

export const WHOLE_PAGE: Rect = { x: 0, y: 0, w: 1, h: 1 };

/** Page groups in reading order. A split double page is always shown whole; a chapter's first page stands alone. */
export function buildViews(pages: readonly ViewPage[], layout: 'single' | 'spread', shifted = false): number[][] {
  if (layout === 'single') return pages.map((_, i) => [i]);
  const views: number[][] = [];
  for (let i = 0; i < pages.length; ) {
    const page = pages[i] as ViewPage;
    const next = pages[i + 1];
    const opensChapter = i === 0 || (pages[i - 1] as ViewPage).chapter !== page.chapter;
    const pair =
      next !== undefined &&
      next.chapter === page.chapter &&
      !page.wide && page.w <= page.h &&
      !next.wide && next.w <= next.h &&
      (page.split === 'first' || ((shifted || !opensChapter) && next.split !== 'first'));
    views.push(pair ? [i, i + 1] : [i]);
    i += pair ? 2 : 1;
  }
  return views;
}

/** Fits a view's cropped pages to the viewport at one shared height, with no gap between them. */
export function placeView(
  view: readonly number[],
  pages: readonly ViewPage[],
  crop: boolean,
  direction: ReadingDirection,
  viewportW: number,
  viewportH: number,
): Placed[] {
  const screenOrder = direction === 'ltr' ? [...view] : [...view].reverse();
  const parts = screenOrder.map((page) => {
    const p = pages[page] as ViewPage;
    const source = crop ? p.crop : WHOLE_PAGE;
    return { page, source, aspect: (source.w * p.w) / (source.h * p.h) };
  });
  const aspect = parts.reduce((sum, p) => sum + p.aspect, 0);
  const h = Math.min(viewportH, viewportW / aspect);
  let x = (-aspect * h) / 2;
  return parts.map(({ page, source, aspect: a }) => {
    const rect = { x, y: -h / 2, w: a * h, h };
    x += rect.w;
    return { page, source, rect };
  });
}

/** Panels to step through, or null when detection is not sure enough and the plain page should be shown. */
export function confidentPanels(panels: PanelSet | null): Rect[] | null {
  if (!panels || panels.boxes.length === 0) return null;
  if (Math.min(panels.confidence, panels.orderConfidence) < GUIDED_CONFIDENCE_FLOOR) return null;
  return panels.boxes;
}
