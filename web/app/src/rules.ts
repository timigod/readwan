import type {
  CompanionAnchor,
  CompanionTaskKind,
  CompanionTurnRecord,
} from '../../../packages/core/companion-contract.ts';
export * from './publication.ts';
export * from './catalogue.ts';
export * from './series.ts';
export * from './arrivals-rules.ts';
export * from './shelf-rules.ts';
export * from './positions.ts';

/** What a note or a question is about. */
export type Subject = 'word' | 'passage' | 'panel' | 'page' | 'book';
export const SO_FAR = 'The story so far';
export const MEANT = 'What does it mean here?';
export const SAYS = 'What does this say?';
export const HAPPENS = 'What is happening here?';
const LETTERS = '[\\p{Script=Latin}\\p{M}]+';
const WORD = new RegExp(`^${LETTERS}(?:[\'’-]${LETTERS})*$`, 'u');
/** The word that was chosen, when it is only one. The dictionary has words in Latin letters. */
export function oneWord(text: string) {
  const word = text.trim().replace(/^\p{P}+|\p{P}+$/gu, '');
  return WORD.test(word) ? word : undefined;
}
/** A capital makes a word that is not in the dictionary a name. */
export const isName = (word: string) => /^\p{Lu}/u.test(word);
export function subjectOf({ quote, normRect, pageIndex, locator }: CompanionAnchor): Subject {
  if (quote) return oneWord(quote) ? 'word' : 'passage';
  if (normRect) return 'panel';
  return pageIndex === undefined && !locator ? 'book' : 'page';
}
/** Something to begin with, about what was chosen. Never about what comes later. */
export function openers(subject: Subject, pictures: boolean) {
  if (subject === 'book') return [SO_FAR, 'Who is who so far?'];
  if (pictures) return [SAYS, HAPPENS];
  if (subject === 'word') return [MEANT];
  return subject === 'page' ? [HAPPENS] : ['What does this mean?', 'Why does it matter here?'];
}
export function taskOf(subject: Subject, question: string): CompanionTaskKind {
  if (question === SO_FAR) return 'story_so_far';
  if (question === SAYS) return 'read_text';
  if (subject === 'word') return 'define_here';
  return subject === 'passage' ? 'explain' : 'discuss';
}
/** The line to write on names what it is about. */
export function writingLine(subject: Subject | 'part', asks: boolean) {
  if (!asks) return 'Write a note';
  return `Ask about ${subject === 'book' ? 'the book' : 'this ' + subject}, or write a note`;
}
/** A note is something said without an answer. It is never sent as one. */
export const isNote = ({ answer }: Pick<CompanionTurnRecord, 'answer'>) => !answer;

type Box = { x: number; y: number; w: number; h: number };
const PANEL_FLOOR = 0.75;
/** The panel under a finger. Where two overlap, the smaller one was meant. */
export function panelAt(panels: { boxes: Box[]; confidence: number } | null, x: number, y: number) {
  if (!panels || panels.confidence < PANEL_FLOOR) return undefined;
  return panels.boxes
    .filter((b) => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h)
    .sort((a, b) => a.w * a.h - b.w * b.h)[0];
}
const within = (value: number, least: number, most: number) => Math.min(most, Math.max(least, value));
/** A part of the page around a finger, where no panels are known. */
export function regionAround(x: number, y: number, w = 0.6, h = 0.3): Box {
  return { x: within(x - w / 2, 0, 1 - w), y: within(y - h / 2, 0, 1 - h), w, h };
}
export type Corner = 'nw' | 'ne' | 'sw' | 'se';
/** Moves one corner of a frame. The one across from it stays, and the frame never closes. */
export function moveCorner(
  { x, y, w, h }: Box,
  corner: Corner,
  toX: number,
  toY: number,
  least: number[],
): Box {
  let right = x + w,
    bottom = y + h;
  const [leastW, leastH] = least;
  if (corner.endsWith('w')) x = within(toX, 0, right - leastW);
  else right = within(toX, x + leastW, 1);
  if (corner.startsWith('n')) y = within(toY, 0, bottom - leastH);
  else bottom = within(toY, y + leastH, 1);
  return { x, y, w: right - x, h: bottom - y };
}
/** Two frames drawn around the same thing by hand are never quite equal. */
export const sameBox = (a: Box, b: Box) =>
  (['x', 'y', 'w', 'h'] as const).every((side) => Math.abs(a[side] - b[side]) < 0.02);
/** Makes a link of each page an answer names, if it may be shown. Those it only lists come at the end. */
export function linkPages(
  paragraphs: string[],
  pages: number[],
  link: (page: number, words: string) => string,
): string[] {
  const named = new Set<number>();
  const linked = paragraphs.map((text) =>
    text.replace(/\b(?:p\. ?|page )(\d+)\b/gi, (words, digits) => {
      const page = Number(digits);
      if (!pages.includes(page)) return words;
      named.add(page);
      return link(page, words);
    }),
  );
  const rest = [...new Set(pages)].filter((page) => !named.has(page));
  const end = [linked.at(-1), ...rest.map((page) => link(page, 'p. ' + page))].join(' ');
  return [...linked.slice(0, -1), end];
}
/** Compares two places in a book by the steps that lead to them. */
export { compare as comparePlaces } from '../../../packages/foliate-fork/epubcfi.js';

import { clipped } from '../../../packages/reader-literary/excerpt.ts';
export { around, clipped } from '../../../packages/reader-literary/excerpt.ts';

/** What a bookmark is called: where it is, the chapter, and how the page begins. */
export function markName(place: string, chapter = '', page = '') {
  const words = page.replace(/\s+/g, ' ').trim();
  // A chapter begins with its own name, which was just said.
  const rest =
    chapter && words.toLowerCase().startsWith(chapter.toLowerCase()) ? words.slice(chapter.length) : words;
  return [place, chapter, clipped(rest, 48)].filter(Boolean).join(' · ');
}

/** Whether an answer kept from before gives away more than was read by now. */
export const givesAway = (seen: number | undefined, now: number) => (seen ?? 0) > now + 0.005;

/** Beyond this many pixels a line of print is too long to follow. */
const PAPER = 820;
/** How wide a page of print is shown. `shape` is its width for each unit of height. */
export function paperWidth(width: number, height: number, shape: number) {
  if (width < 900) return width;
  // A page that lies on its side may use the height there is.
  return shape > 1 ? Math.min(width, Math.max(PAPER, height * shape)) : PAPER;
}
/** Whether a page is dark print on pale paper, from a few of its pixels, and not a picture. */
export function printed(pixels: ArrayLike<number>) {
  const dots = Array.from({ length: pixels.length / 4 }, (_, dot) =>
    [0, 1, 2].map((colour) => pixels[dot * 4 + colour]),
  );
  const pale = dots.filter((dot) => Math.min(...dot) >= 190).length,
    coloured = dots.filter((dot) => Math.max(...dot) - Math.min(...dot) > 70).length;
  return pale > dots.length / 2 && coloured < dots.length / 12;
}

/** What keeps a key for itself. A button in the reader's own bars has no use for the arrows, so they still turn. */
export const ownKeys = (code: string) =>
  code.startsWith('Arrow') ? 'input,textarea,select,button:not(.hud *)' : 'input,textarea,select,button';
