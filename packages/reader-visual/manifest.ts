/** Fractions of the page, 0..1, measured on the original uncropped image. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PanelSet {
  boxes: Rect[];
  confidence: number;
  orderConfidence: number;
}

export type Rgb = readonly [number, number, number];

export interface VisualPage {
  file: string;
  w: number;
  h: number;
  chapter: number;
  isGreyscale: boolean;
  /** Landscape or server-marked double page that must stand alone. */
  wide?: boolean;
  crop: Rect;
  /** Half of one drawing scanned as two files; 'first' is read first. */
  split: 'first' | 'second' | null;
  panels: PanelSet | null;
  /** Webtoon slices only: where this slice starts in its chapter, in source pixels. */
  chapterTop: number;
}

export type VisualFormat = 'manga' | 'comic' | 'webtoon';

export interface VisualManifest {
  id: VisualFormat;
  format: 'manga' | 'comic' | 'webtoon';
  direction: 'ltr' | 'rtl';
  pages: VisualPage[];
}
