// Readwan addition: non-destructive highlights with two independent anchors.
//
// The CFI is exact but only valid for the edition it was made in. The quotation
// (with context and offset) survives a re-issued or lightly edited book. Neither
// ever changes the publication's DOM: drawing happens on the SVG `Overlayer`.

import * as CFI from './epubcfi.js';
import { Overlayer } from './overlayer.js';
import { describeQuote, locateQuote, type QuoteAnchor } from './quote-locator.ts';

export interface DualAnchor extends QuoteAnchor {
  editionHash: string;
  spineHref: string;
  cfiRange: string;
}

export interface ResolvedAnchor {
  range: Range;
  via: 'position' | 'quote';
}

interface TextIndex {
  text: string;
  nodes: Text[];
  /** For each character of `text`: which node it came from, and where in it. */
  nodeOf: Uint32Array;
  offsetOf: Uint32Array;
}

const SKIPPED = 'script, style, rt, rp, [hidden]';
const INVISIBLE = /[\u00ad\u200b\u2060\ufeff]/;
const WHITESPACE = /\s/;
const BLOCK_BOUNDARY = new Set([
  'p', 'div', 'li', 'td', 'th', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote',
  'section', 'article', 'aside', 'figure', 'figcaption', 'pre', 'dt', 'dd', 'br', 'body',
]);

const indexes = new WeakMap<Document, TextIndex>();

const blockOf = (node: Node): Element | null => {
  let el = node.parentElement;
  while (el && !BLOCK_BOUNDARY.has(el.localName)) el = el.parentElement;
  return el;
};

export function getTextIndex(doc: Document): TextIndex {
  const cached = indexes.get(doc);
  if (cached) return cached;

  const nodes: Text[] = [];
  const nodeOf: number[] = [];
  const offsetOf: number[] = [];
  const chars: string[] = [];
  let lastWasSpace = false;
  let lastBlock: Element | null = null;
  const push = (char: string, node: number, offset: number) => {
    chars.push(char);
    lastWasSpace = char === ' ';
    nodeOf.push(node);
    offsetOf.push(offset);
  };

  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_CDATA_SECTION, (node) =>
    node.parentElement?.closest(SKIPPED) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  );
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const index = nodes.push(node) - 1;
    const block = blockOf(node);
    let crossedBlock = block !== lastBlock;
    lastBlock = block;
    for (let i = 0; i < node.data.length; i += 1) {
      const char = node.data[i]!;
      if (INVISIBLE.test(char)) continue;
      if (WHITESPACE.test(char)) {
        if (chars.length && !lastWasSpace) push(' ', index, i);
        continue;
      }
      // adjacent paragraphs must not run together when the markup has no whitespace
      if (crossedBlock && chars.length && !lastWasSpace) {
        push(' ', index, i);
      }
      crossedBlock = false;
      push(char, index, i);
    }
  }
  const built = { text: chars.join(''), nodes, nodeOf: Uint32Array.from(nodeOf), offsetOf: Uint32Array.from(offsetOf) };
  indexes.set(doc, built);
  return built;
}

const firstIndexWhere = (length: number, test: (i: number) => boolean): number => {
  let low = 0;
  let high = length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (test(mid)) high = mid;
    else low = mid + 1;
  }
  return low;
};

function toOffsets(index: TextIndex, range: Range): { start: number; end: number } {
  const { text, nodes, nodeOf, offsetOf } = index;
  const compare = (i: number, delta: number) => range.comparePoint(nodes[nodeOf[i]!]!, offsetOf[i]! + delta);
  let start = firstIndexWhere(text.length, (i) => compare(i, 0) >= 0);
  let end = firstIndexWhere(text.length, (i) => compare(i, 1) > 0);
  while (start < end && text[start] === ' ') start += 1;
  while (end > start && text[end - 1] === ' ') end -= 1;
  return { start, end };
}

function toRange(doc: Document, index: TextIndex, start: number, end: number): Range {
  const range = doc.createRange();
  range.setStart(index.nodes[index.nodeOf[start]!]!, index.offsetOf[start]!);
  range.setEnd(index.nodes[index.nodeOf[end - 1]!]!, index.offsetOf[end - 1]! + 1);
  return range;
}

/** The text a reader sees in a range, with whitespace and ruby readings normalized. */
export function getNormalizedText(doc: Document, range: Range): string {
  const index = getTextIndex(doc);
  const { start, end } = toOffsets(index, range);
  return index.text.slice(start, end);
}

/** Returns null when the range holds no readable text. */
export function createDualAnchor(
  doc: Document,
  range: Range,
  section: { editionHash: string; spineHref: string; toCFI: (range: Range) => string },
): DualAnchor | null {
  const index = getTextIndex(doc);
  const { start, end } = toOffsets(index, range);
  if (end <= start) return null;
  return {
    editionHash: section.editionHash,
    spineHref: section.spineHref,
    cfiRange: section.toCFI(toRange(doc, index, start, end)),
    ...describeQuote(index.text, start, end),
  };
}

function resolvePosition(doc: Document, anchor: DualAnchor): Range | null {
  try {
    const parts = CFI.parse(anchor.cfiRange) as any;
    // drop the package-document step; what is left is relative to this chapter
    (parts.parent ?? parts).shift();
    return CFI.toRange(doc, parts) as Range;
  } catch {
    return null;
  }
}

export function resolveDualAnchor(doc: Document, anchor: DualAnchor): ResolvedAnchor | null {
  const byPosition = resolvePosition(doc, anchor);
  // the edition hash alone is not trusted: the quotation has to agree as well
  if (byPosition && getNormalizedText(doc, byPosition) === anchor.exactQuote) {
    return { range: byPosition, via: 'position' };
  }
  const index = getTextIndex(doc);
  const match = locateQuote(index.text, anchor);
  return match ? { range: toRange(doc, index, match.start, match.end), via: 'quote' } : null;
}

export interface Highlight {
  id: string;
  color: string;
  anchor: DualAnchor;
}

interface SectionContents {
  doc: Document;
  overlayer?: Overlayer;
}

/** Keeps highlights drawn on whichever chapters are currently laid out. */
export class HighlightLayer {
  #highlights = new Map<string, Highlight>();
  #getContents: (spineHref: string) => SectionContents[];
  /** Highlights whose passage no longer exists in this copy of the book. */
  readonly unplaced = new Set<string>();

  /** `getContents` returns every loaded copy of a section, shown or still being laid out. */
  constructor(getContents: (spineHref: string) => SectionContents[]) {
    this.#getContents = getContents;
  }

  set(highlight: Highlight): ResolvedAnchor['via'] | 'not-loaded' | 'not-found' {
    this.#highlights.set(highlight.id, highlight);
    return this.#draw(highlight);
  }

  delete(id: string): void {
    const highlight = this.#highlights.get(id);
    if (!highlight) return;
    this.#highlights.delete(id);
    this.unplaced.delete(id);
    for (const { overlayer } of this.#getContents(highlight.anchor.spineHref)) overlayer?.remove(id);
  }

  clear(): void {
    for (const id of [...this.#highlights.keys()]) this.delete(id);
  }

  drawSection(spineHref: string): void {
    for (const highlight of this.#highlights.values()) {
      if (highlight.anchor.spineHref === spineHref) this.#draw(highlight);
    }
  }

  #draw(highlight: Highlight): ResolvedAnchor['via'] | 'not-loaded' | 'not-found' {
    let via: ResolvedAnchor['via'] | 'not-loaded' | 'not-found' = 'not-loaded';
    for (const { doc, overlayer } of this.#getContents(highlight.anchor.spineHref)) {
      if (!overlayer) continue;
      const resolved = resolveDualAnchor(doc, highlight.anchor);
      if (!resolved) {
        this.unplaced.add(highlight.id);
        return 'not-found';
      }
      this.unplaced.delete(highlight.id);
      overlayer.add(highlight.id, resolved.range, Overlayer.highlight, { color: highlight.color });
      via = resolved.via;
    }
    return via;
  }
}
