import type { ReaderTheme } from '../core/interaction-contract.ts';
import type { DualAnchor, Highlight } from '../foliate-fork/dual-anchor.ts';

/*
 * The only channel between the signed-in app and the page that renders books.
 * The renderer holds untrusted content, so the app checks every message from it.
 */

export interface ThemeSettings {
  name: ReaderTheme;
  fontSize: number;
  flow?: 'scrolled' | 'paginated';
  spacing?: number;
  gap?: number;
  alignment?: 'left' | 'justify';
  fontFamily: 'book' | 'serif' | 'sans' | 'literata' | 'inter' | 'newsreader' | 'atkinson';
}

export interface TocEntry {
  label: string;
  href: string;
  depth: number;
}

export type Target = { position: string } | { href: string } | { fraction: number };

export interface OpenEpub {
  type: 'open-epub';
  requestId: number;
  editionHash: string;
  entries: Array<{ name: string; size: number }>;
  theme: ThemeSettings;
  position: string | null;
  highlights: Highlight[];
}

export interface OpenPdf {
  type: 'open-pdf';
  requestId: number;
  size: number;
  theme: ThemeSettings;
  position: string | null;
}

export type RendererCommand =
  | OpenEpub
  | OpenPdf
  | { type: 'chrome'; visible: boolean }
  | { type: 'margin-tap'; x: number; y: number }
  | { type: 'turn'; direction: 1 | -1 }
  | { type: 'go-to'; target: Target }
  | { type: 'set-theme'; theme: ThemeSettings }
  | { type: 'set-zoom'; zoom: number }
  | { type: 'set-crop'; enabled: boolean }
  | { type: 'highlight'; highlight: Highlight }
  | { type: 'remove-highlight'; id: string }
  /** The app shows something beside the text. The next tap outside a highlight only closes it. */
  | { type: 'popover'; open: boolean }
  | { type: 'close-illustration' }
  /** The page was laid out behind the library and is on screen from now on. */
  | { type: 'show' }
  | { type: 'close' };

export type RendererEvent =
  | { type: 'ready' }
  | { type: 'opened'; requestId: number; title: string; toc: TocEntry[] }
  | { type: 'open-failed'; requestId: number; reason: string }
  | { type: 'shown' }
  /**
   * `page` counts through the whole book, from 1. `turned` is set when the reader moved, and not
   * when the same words were laid out again.
   */
  | { type: 'moved'; position: string; fraction: number; atEnd: boolean; page?: number; totalPages?: number; chapterTitle?: string; minutesLeftInChapter?: number; reading?: true; turned?: true }
  | { type: 'start-offer'; href: string; label: string }
  | { type: 'jumped'; from: string }
  | { type: 'selected'; anchor: DualAnchor | null }
  | { type: 'highlight-tapped'; id: string }
  | { type: 'toggle-chrome' }
  | { type: 'hide-chrome' }
  /** A tap beside an open popover. */
  | { type: 'dismiss' }
  /** A picture was opened over the page, or closed again. */
  | { type: 'illustration'; open: boolean }
  | { type: 'external-link'; href: string }
  | { type: 'problem'; reason: string }
  | { type: 'closed' };

/** Sent to `parent` before any port exists; carries nothing. */
export const RENDERER_READY = 'readwan:renderer-ready';
export const CONNECT = 'readwan:connect';

const MAX_TEXT = 20_000;
const MAX_TOC = 5_000;

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null;
const isText = (value: unknown): value is string => typeof value === 'string' && value.length <= MAX_TEXT;
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

export function parseExternalLink(value: unknown): string | null {
  if (!isText(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

function parseAnchor(value: unknown): DualAnchor | null {
  if (!isObject(value)) return null;
  const { editionHash, spineHref, cfiRange, exactQuote, prefix, suffix, normalizedTextOffset } = value;
  if (
    !isText(editionHash) ||
    !isText(spineHref) ||
    !isText(cfiRange) ||
    !isText(exactQuote) ||
    !isText(prefix) ||
    !isText(suffix) ||
    !isCount(normalizedTextOffset)
  ) {
    return null;
  }
  return { editionHash, spineHref, cfiRange, exactQuote, prefix, suffix, normalizedTextOffset };
}

function parseToc(value: unknown): TocEntry[] | null {
  if (!Array.isArray(value) || value.length > MAX_TOC) return null;
  const entries: TocEntry[] = [];
  for (const item of value) {
    if (!isObject(item) || !isText(item.label) || !isText(item.href) || !isCount(item.depth)) return null;
    entries.push({ label: item.label, href: item.href, depth: item.depth });
  }
  return entries;
}

/** Rebuilds the message from known fields, so nothing unexpected passes through. */
export function parseRendererEvent(value: unknown): RendererEvent | null {
  if (!isObject(value)) return null;
  switch (value.type) {
    case 'ready':
    case 'toggle-chrome':
    case 'hide-chrome':
    case 'dismiss':
    case 'closed':
    case 'shown':
      return { type: value.type };
    case 'opened': {
      const toc = parseToc(value.toc);
      if (!isCount(value.requestId) || !isText(value.title) || !toc) return null;
      return { type: 'opened', requestId: value.requestId, title: value.title, toc };
    }
    case 'open-failed':
      if (!isCount(value.requestId) || !isText(value.reason)) return null;
      return { type: 'open-failed', requestId: value.requestId, reason: value.reason };
    case 'moved': {
      const { position, fraction, atEnd, page, totalPages, chapterTitle, minutesLeftInChapter, reading, turned } = value;
      if (!isText(position) || typeof fraction !== 'number' || !(fraction >= 0 && fraction <= 1)) return null;
      return {
        type: 'moved', position, fraction, atEnd: atEnd === true,
        ...(isCount(page) && page > 0 ? { page } : {}),
        ...(isCount(totalPages) && totalPages > 0 ? { totalPages } : {}),
        ...(isText(chapterTitle) ? { chapterTitle } : {}),
        ...(isCount(minutesLeftInChapter) && minutesLeftInChapter > 0 ? { minutesLeftInChapter } : {}),
        ...(reading === true ? { reading } : {}),
        ...(turned === true ? { turned } : {}),
      };
    }
    case 'illustration':
      return typeof value.open === 'boolean' ? { type: 'illustration', open: value.open } : null;
    case 'start-offer':
      return isText(value.href) && isText(value.label)
        ? { type: 'start-offer', href: value.href, label: value.label } : null;
    case 'jumped':
      return isText(value.from) ? { type: 'jumped', from: value.from } : null;
    case 'selected': {
      if (value.anchor === null) return { type: 'selected', anchor: null };
      const anchor = parseAnchor(value.anchor);
      return anchor ? { type: 'selected', anchor } : null;
    }
    case 'highlight-tapped':
      return isText(value.id) ? { type: 'highlight-tapped', id: value.id } : null;
    case 'external-link': {
      const href = parseExternalLink(value.href);
      return href ? { type: 'external-link', href } : null;
    }
    case 'problem':
      return isText(value.reason) ? { type: 'problem', reason: value.reason } : null;
    default:
      return null;
  }
}
