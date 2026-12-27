// Readwan addition: find a quotation in a chapter's normalized text.
// Pure string logic; the DOM side lives in `dual-anchor.ts`.

export interface QuoteAnchor {
  exactQuote: string;
  prefix: string;
  suffix: string;
  normalizedTextOffset: number;
}

export interface QuoteMatch {
  start: number;
  end: number;
}

export const CONTEXT_LENGTH = 32;
/** Context characters that must agree before a match is trusted. */
export const MIN_CONTEXT_MATCH = 8;
/** A quotation this long may stand on its own when it occurs exactly once. */
export const MIN_STANDALONE_QUOTE = 16;

export function describeQuote(text: string, start: number, end: number): QuoteAnchor {
  return {
    exactQuote: text.slice(start, end),
    prefix: text.slice(Math.max(0, start - CONTEXT_LENGTH), start),
    suffix: text.slice(end, end + CONTEXT_LENGTH),
    normalizedTextOffset: start,
  };
}

function matchingPrefixLength(text: string, at: number, expected: string): number {
  let n = 0;
  while (n < expected.length && text[at + n] === expected[n]) n += 1;
  return n;
}

function matchingSuffixLength(text: string, until: number, expected: string): number {
  let n = 0;
  while (n < expected.length && text[until - 1 - n] === expected[expected.length - 1 - n]) n += 1;
  return n;
}

/**
 * Returns null rather than guessing: a highlight that silently moves to the wrong
 * sentence is worse than one reported as no longer found.
 */
export function locateQuote(text: string, anchor: QuoteAnchor): QuoteMatch | null {
  const { exactQuote, prefix, suffix, normalizedTextOffset } = anchor;
  if (exactQuote === '') return null;

  let best: { start: number; context: number; distance: number } | null = null;
  let occurrences = 0;
  for (let start = text.indexOf(exactQuote); start !== -1; start = text.indexOf(exactQuote, start + 1)) {
    occurrences += 1;
    const context =
      matchingSuffixLength(text, start, prefix) +
      matchingPrefixLength(text, start + exactQuote.length, suffix);
    const distance = Math.abs(start - normalizedTextOffset);
    if (best === null || context > best.context || (context === best.context && distance < best.distance)) {
      best = { start, context, distance };
    }
  }
  if (best === null) return null;

  const requiredContext = Math.min(MIN_CONTEXT_MATCH, prefix.length + suffix.length);
  const standsAlone = occurrences === 1 && exactQuote.length >= MIN_STANDALONE_QUOTE;
  if (best.context < requiredContext && !standsAlone) return null;
  return { start: best.start, end: best.start + exactQuote.length };
}
