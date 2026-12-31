/** What a catalogue can hold. */
export type Family = 'book' | 'manga' | 'webtoon' | 'comic';
export const FAMILIES = { book: 'Book', manga: 'Manga', webtoon: 'Webtoon', comic: 'Comic' };
/** A run of a series, both ends included. A book that stands alone is one `book`. */
export type Span = { kind: 'book' | 'volume' | 'issue' | 'chapter'; start: number; end: number };
const NUMBERED = {
  volume: ['Vol. ', 'Vol. '],
  issue: ['Issue #', 'Issues #'],
  chapter: ['Chapter ', 'Chapters '],
};
export function unitName({ kind, start, end }: Span) {
  if (kind === 'book') return 'Book';
  const [one, many] = NUMBERED[kind];
  return start === end ? one + start : `${many}${start} to ${end}`;
}
/** What each kind of series is counted in. */
export const COUNTED = { book: 'book', manga: 'volume', webtoon: 'chapter', comic: 'issue' };

export type Credit = { name: string; url: string };
export type Source = { provider?: string; name: string; url?: string | null; license?: string | null };
export type Work = {
  provider: string;
  externalId: string;
  workId?: string | null;
  formatFamily: Family;
  title: string;
  subtitle?: string | null;
  sources?: Source[];
  creators: string[];
  firstYear?: number | null;
  coverUrl?: string | null;
  /** Whether the server knows its cover is really there. */
  coverPresent?: boolean;
  status?: string | null;
  /** What the numbers of the series count, where the catalogue says. A collected comic counts volumes. */
  unitKind?: Span['kind'] | null;
  latestUnit?: number | null;
  unitCount?: number | null;
  /** Who published it, and for a collected comic how it is bound. */
  publisher?: string | null;
  alreadyOwned: boolean;
  onTheWay: boolean;
  attributionUrl?: string | null;
  credits: Credit[];
  /** One name for the work in every catalogue that has it. */
  workKey?: string | null;
  /** There is one thing to read, not a series of them. */
  standalone?: boolean;
  counts?: { volumes?: number; issues?: number; chapters?: number };
  /** Other forms the same story is known in. */
  secondaryFormats?: string[];
};
/** One book, or a story told in a single volume. */
export const standsAlone = ({ standalone, formatFamily }: Pick<Work, 'standalone' | 'formatFamily'>) =>
  standalone ?? formatFamily === 'book';
export const keyOf = ({ workKey, provider, externalId }: Work) => workKey ?? provider + ':' + externalId;
/** The length of a series, in short, or nothing where no catalogue counted it. */
function lengthOf({ formatFamily, unitKind, unitCount, latestUnit }: Work) {
  const total = unitCount ?? (formatFamily === 'comic' ? null : latestUnit);
  if (!total) return '';
  const short: Record<string, string> = {
    book: 'book',
    volume: 'vol',
    issue: total === 1 ? 'issue' : 'issues',
    chapter: 'ch',
  };
  return `${total}\u00a0${short[unitKind ?? COUNTED[formatFamily]]}`;
}
/**
 * The one line under a title: who made it, the year, then how long it is or what it is. `spare` goes
 * first where there is little room. Runs of a comic share a name and a maker, so they keep the year.
 */
export function cardLine(work: Work) {
  const { creators, publisher, firstYear, formatFamily } = work;
  const by = creators[0] ?? publisher ?? '',
    year = firstYear ? String(firstYear) : '',
    alone = standsAlone(work);
  const parts = [
    { text: by, spare: !!year && formatFamily === 'comic' && !alone },
    { text: year, spare: !!by && (formatFamily !== 'comic' || alone) },
    { text: (!alone && lengthOf(work)) || FAMILIES[formatFamily], spare: false },
  ];
  return parts.filter(({ text }) => text);
}
const STATUS: Record<string, string> = { ongoing: 'Ongoing', completed: 'Complete', hiatus: 'On hiatus' };
/**
 * What there is to say about a work: when it is from, what it is and who published it, then whether
 * it goes on and how long it is. The length is counted in what the catalogue says its numbers are.
 */
export function workFacts({
  firstYear,
  formatFamily,
  status,
  unitKind,
  unitCount,
  latestUnit,
  publisher,
}: Work) {
  const series = formatFamily !== 'book';
  const total = unitCount ?? (formatFamily === 'comic' ? null : latestUnit);
  const count = `${total}\u00a0${unitKind ?? COUNTED[formatFamily]}${total === 1 ? '' : 's'}`;
  const line = (facts: unknown[]) => facts.filter(Boolean).join(' · ');
  return [
    line([firstYear, FAMILIES[formatFamily], publisher]),
    line(series ? [STATUS[status!], total && count] : []),
  ].filter(Boolean);
}
export const SOURCES: Record<string, string> = {
  open_library: 'Open Library',
  apple_books: 'Apple Books',
  mangadex: 'MangaDex',
  hardcover: 'Hardcover',
  mangaupdates: 'MangaUpdates',
  anilist: 'AniList',
  metron: 'Metron',
  comic_vine: 'Comic Vine',
  gcd: 'Grand Comics Database',
};
/**
 * Everyone to thank for a record: the catalogue it is from, then whoever that catalogue names. Each
 * is thanked once, by its first link, when a catalogue names itself or gives one page twice. Names and
 * pages are told apart by their letters and numbers alone.
 */
export function creditsOf({ provider, attributionUrl, credits }: Work): Credit[] {
  const all = [
    ...(attributionUrl ? [{ name: SOURCES[provider] ?? 'Catalogue', url: attributionUrl }] : []),
    ...credits,
  ];
  return all.filter(
    (credit, i) =>
      !all
        .slice(0, i)
        .some((before) => bare(before.name) === bare(credit.name) || bare(before.url) === bare(credit.url)),
  );
}

/** Every catalogue behind an answer, once. */
export function cataloguesOf(works: Work[]) {
  const found = new Map<string, Credit>();
  for (const credit of works.flatMap(creditsOf))
    if (!found.has(bare(credit.name))) found.set(bare(credit.name), credit);
  return [...found.values()];
}

/** A title without its accents, capitals and signs, for telling whether two are the same. */
export const bare = (text: string) => {
  const normalized = text.normalize('NFKD').replace(/\p{M}/gu, '');
  return normalized.replace(/[^\p{L}\p{N}]+/gu, ' ').trim().toLowerCase();
};
/** Whether there is a real cover to show for a work. */
export const hasArt = ({ coverPresent, coverUrl }: Work) => !!coverUrl && coverPresent !== false;
// Preserve the server's ranking. A page of results can overlap the previous page.
export function rankedWorks(works: Work[]) {
  const ranked = new Map<string, Work>();
  for (const work of works) {
    const key = keyOf(work);
    if (!ranked.has(key)) ranked.set(key, work);
  }
  return [...ranked.values()];
}
export const SOUGHT = { book: 'books', manga: 'manga', webtoon: 'webtoons', comic: 'comics' };
/** What to say when nothing came back, about the format that was asked for and no other. */
export const lookupFailed = (family: Family | '') =>
  family ? `Could not look up ${SOUGHT[family]}.` : 'Could not search right now.';
/** Whether a catalogue that matters to this format did not answer. */
export const unanswered = (
  { partial, failedFamilies }: { partial?: boolean; failedFamilies?: string[] },
  family: Family | '',
) => (failedFamilies?.length ? !family || failedFamilies.includes(family) : !!partial);
/** The book on this shelf that a single book in the catalogue is. */
export function onShelf<T extends {workKey?:string|null}>(work: Work, books:T[]) {
  return work.workKey ? books.find(book => book.workKey === work.workKey) : undefined;
}
/** A description without the marks and lists of links of the page it was written for. */
export function paragraphs(text: string) {
  const [first] = text.split(/^ *[-_=*]{3,} *$/m).filter((part) => part.trim());
  return (first ?? '')
    .replace(/^\[\d+\]:.*/gm, '')
    .replace(/\[([^\]]+)\](?:\([^)]*\)|\[\d+\])/g, '$1')
    .replace(/\*/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}
