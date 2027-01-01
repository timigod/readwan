import type {ReadingFormat} from '../../../packages/core/interaction-contract.ts';
import type {ProgressLocator} from '../../../packages/core/sync-contract.ts';
import {bare} from './catalogue.ts';
import {pageIndex} from './positions.ts';
/** What the shelf needs to know of a book to put it in its place. */
export type Shelved = {
  editionId: string;
  title: string;
  creator?: string | null;
  format: ReadingFormat;
  formatFamily?: import('./catalogue.ts').Family;
  unitKind?: import('./catalogue.ts').Span['kind'];
  pageCount?: number;
  /** How many pages the reader counted in a book of flowing text. */
  bookPages?: number;
  /** The exact screen page number recorded by the reader at `bookPageAt`. */
  bookPage?: number;
  bookPageAt?: string;
  series?: string | null;
  seriesId?: string | null;
  seriesTitle?: string | null;
  seriesOrdinal?: number | null;
  nextEditionId?: string | null;
  addedAt?: number;
  storage?: string;
  progress?: { resumeLocator: ProgressLocator; completed?: boolean; updatedAt: number };
};
export type ReadState = 'unread' | 'reading' | 'finished';
export const readState = ({ progress }: Pick<Shelved, 'progress'>): ReadState =>
  progress?.completed ? 'finished' : progress?.resumeLocator.fraction ? 'reading' : 'unread';
/** Rounded for display only. An explicit finish still owns filtering and what opens next. */
export function cardProgress({ progress }: Pick<Shelved, 'progress'>) {
  if (!progress) return '';
  const { fraction } = progress.resumeLocator;
  const percent = Math.round(fraction * 100);
  if (progress.completed || percent >= 100) return 'Done';
  return fraction ? `${percent}%` : '';
}
/** Where someone is in a book, in the words of its own kind. */
export function placeOf(b: Shelved) {
  if (b.progress?.completed) return 'Done';
  const fraction = b.progress?.resumeLocator.fraction ?? 0;
  // What a server counts in a book of flowing text are its chapters.
  const flows = b.format === 'epub' ? b.bookPages : undefined;
  if (flows) {
    const exact =
      b.bookPage && b.bookPageAt && b.bookPageAt === b.progress?.resumeLocator.canonical
        ? b.bookPage
        : Math.floor(fraction * flows) + 1;
    return `Page ${Math.min(flows, Math.max(1, exact))} of ${flows}`;
  }
  return b.pageCount && !['webtoon', 'epub'].includes(b.format)
    ? `Page ${pageIndex(b.progress?.resumeLocator, b.pageCount) + 1} of ${b.pageCount}`
    : `${Math.round(fraction * 100)}% read`;
}
/** Two titles in the order of a shelf: 2 before 10, and "The" says nothing. */
const letters = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const filed = (title: string) => title.replace(/^(?:the|an?)\s+/i, '');
const byTitle = (a: string, b: string) => letters.compare(filed(a), filed(b));

/** A series as the server knows it. */
export type LibraryStack = { seriesId: string; title: string; creator?: string | null; editionIds: string[] };
/** Everything here of one series, in order, or one book that stands alone. */
export type Stack<T> = { key: string; seriesId?: string; title: string; creator?: string | null; books: T[] };
/**
 * Puts the books of a series on one pile. The server knows best which belong together. Without its
 * word, books of one format that name the same series do.
 */
export function stacked<T extends Shelved>(books: T[], known: LibraryStack[] = []): Stack<T>[] {
  const piles = new Map<string, Stack<T>>();
  for (const b of books) {
    const own = known.find((stack) => stack.editionIds.includes(b.editionId));
    const seriesId = own?.seriesId ?? b.seriesId ?? undefined,
      name = own?.title ?? b.seriesTitle ?? b.series;
    const key = seriesId ? 'id ' + seriesId : name ? `${b.format} ${bare(name)}` : 'book ' + b.editionId;
    const pile = piles.get(key);
    if (pile) pile.books.push(b);
    else
      piles.set(key, {
        key,
        seriesId,
        title: name ?? b.title,
        creator: own?.creator ?? b.creator,
        books: [b],
      });
  }
  for (const { books } of piles.values())
    books.sort((a, b) => {
      const apart = (a.seriesOrdinal ?? NaN) - (b.seriesOrdinal ?? NaN);
      return apart || byTitle(a.title, b.title);
    });
  return [...piles.values()];
}
/** The book after this one. A server that knows of a gap says there is none. */
export function following<T extends Shelved>(b: T, stacks: Stack<T>[]): T | undefined {
  const pile = stacks.find(({ books }) => books.includes(b))?.books ?? [];
  return b.nextEditionId === undefined
    ? pile[pile.indexOf(b) + 1]
    : pile.find(({ editionId }) => editionId === b.nextEditionId);
}
const touched = (b: Shelved) => b.progress?.updatedAt ?? 0;
/** Where a series goes on: the book that is open, or the first one after the last that is finished. */
export function upNext<T extends Shelved>(books: T[]): T | undefined {
  const open = books
    .filter((b) => readState(b) === 'reading')
    .reduce<T | undefined>((last, b) => (last && touched(last) >= touched(b) ? last : b), undefined);
  if (open) return open;
  const done = books.findLastIndex((b) => readState(b) === 'finished');
  const left = (from: number) => books.slice(from).find((b) => readState(b) !== 'finished');
  return left(done + 1) ?? left(0);
}
/**
 * The line under a series: the part someone is in the middle of, and otherwise how many there are.
 * `part` is what the open one is called.
 */
export function stackCount(books: Shelved[], count = books.length) {
  const first = books[0];
  const unit = books.find(b => b.unitKind)?.unitKind ??
    ({ epub: 'book', pdf: 'book', book: 'book', manga: 'volume', comic: 'volume', webtoon: 'chapter' })[first.formatFamily ?? first.format];
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}
export function stackLine<T extends Shelved>(
  books: T[],
  part: (b: T) => string,
  line = (name: string, progress: string) => progress ? `${name} · ${progress}` : name,
) {
  const next = upNext(books);
  if (next && readState(next) === 'reading') return line(part(next), cardProgress(next));
  return line(stackCount(books), next ? '' : 'Done');
}
/** The series with something that just came in, and the others. Both stay in order. */
export function apart<T extends Shelved>(stacks: Stack<T>[], came: ReadonlySet<string>) {
  const fresh = ({ books }: Stack<T>) => books.some(({ editionId }) => came.has(editionId));
  return [stacks.filter(fresh), stacks.filter((stack) => !fresh(stack))];
}
/** Cards in the order they stood in. `from` is the name one had before. A new one goes behind them. */
export function inPlace<T extends { key: string; from?: string }>(cards: T[], stood: (string | undefined)[]) {
  const place = ({ key, from }: T) => {
    const at = stood.findIndex((name) => name === key || (!!name && name === from));
    return at < 0 ? stood.length : at;
  };
  return [...cards].sort((a, b) => place(a) - place(b));
}
/**
 * What someone is reading, latest first. A book that is finished gives its place to the one after
 * it. One that was put back to its beginning from the shelf has no place in it.
 */
export function readingNow<T extends Shelved>(books: T[], next: (b: T) => T | undefined): T[] {
  const list = new Set<T>();
  const opened = books.filter(
    (b) =>
      b.progress && (b.progress.completed || b.progress.resumeLocator.canonical || readState(b) !== 'unread'),
  );
  for (const b of opened.sort((a, b) => touched(b) - touched(a))) {
    let now: T | undefined = b;
    for (let left = books.length; now && left && readState(now) === 'finished'; left--) now = next(now);
    if (now && readState(now) !== 'finished') list.add(now);
  }
  return [...list];
}

export type SortKey = 'recent' | 'added' | 'title' | 'author';
export const SORTS: [SortKey, string][] = [
  ['recent', 'Recent'],
  ['added', 'Date added'],
  ['title', 'Title'],
  ['author', 'Author'],
];
export function sortStacks<T extends Shelved>(stacks: Stack<T>[], by: SortKey) {
  const latest = ({ books }: Stack<T>, of: (b: T) => number) => Math.max(...books.map(of));
  const added = (b: T) => b.addedAt ?? 0;
  const surname = ({ creator }: Stack<T>) => creator?.split(',')[0].split(' ').at(-1) ?? '\uffff';
  return [...stacks].sort((a, b) => {
    const first =
      by === 'recent'
        ? latest(b, touched) - latest(a, touched)
        : by === 'author'
          ? letters.compare(surname(a), surname(b))
          : 0;
    const then = by === 'recent' || by === 'added' ? latest(b, added) - latest(a, added) : 0;
    return first || then || byTitle(a.title, b.title);
  });
}
export type StatusKey = 'all' | ReadState | 'saved' | 'hidden';
export const STATUSES: [StatusKey, string][] = [
  ['all', 'All'],
  ['unread', 'Unread'],
  ['reading', 'Reading'],
  ['finished', 'Finished'],
  ['saved', 'Saved offline'],
  ['hidden', 'Hidden'],
];
export const hasStatus = (b: Shelved, status: StatusKey) =>
  status === 'all' || (status === 'saved' ? !!b.storage && b.storage !== 'memory' : readState(b) === status);
