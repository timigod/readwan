import {
  conflictsOf,
  type ProgressLocator,
  type ProgressState,
  type AnnotationState,
} from '../../../packages/core/sync-contract.ts';
import type { ReadingFormat } from '../../../packages/core/interaction-contract.ts';
import type { SyncResponse } from '../../spikes/literary/src/offline/protocol.ts';
import type { PageManifest } from '../../../packages/core/source-adapter.ts';
import type { FixturePage } from '../../spikes/visual/src/fixtures/spec.ts';
import type {
  CompanionAnchor,
  CompanionTaskKind,
  CompanionTurnRecord,
} from '../../../packages/core/companion-contract.ts';
import { WHOLE_PAGE } from '../../spikes/visual/src/rules/views.ts';

export function pageIndex(locator: ProgressLocator | undefined, count: number) {
  const match = locator?.canonical.match(/^p:(\d+)$/);
  return Math.max(
    0,
    Math.min(count - 1, match ? Number(match[1]) : Math.floor((locator?.fraction ?? 0) * count)),
  );
}
export function visualPage(page: PageManifest, file: string, second = false): FixturePage {
  const panels = page.panels;
  const ordered = panels && page.readingOrder?.map((id) => panels.find((p) => p.id === id));
  return {
    file,
    w: page.width,
    h: page.height,
    chapter: 0,
    chapterTop: 0,
    crop: page.cropRect ?? WHOLE_PAGE,
    isGreyscale: page.isGreyscale,
    split: second ? 'second' : page.pairedWithNext ? 'first' : null,
    panels:
      panels &&
      ordered?.length &&
      ordered.length === panels.length &&
      new Set(ordered).size === panels.length &&
      ordered.every(Boolean)
        ? {
            boxes: ordered.map((p) => p!.rect),
            confidence: Math.min(...panels.map((p) => p.confidence)),
            orderConfidence: page.orderConfidence ?? 0,
          }
        : null,
  };
}
/**
 * Turning back moves the place a book opens at, on every device. What was read past it, here or on
 * another device, is offered instead of lost. `seen` is the furthest place that needs no mention.
 */
export function furtherAhead(
  progress: Pick<ProgressState, 'resumeLocator'> & Partial<Pick<ProgressState, 'furthestLocator'>>,
  seen = 0,
): ProgressLocator | undefined {
  const far = progress.furthestLocator;
  return far && far.fraction > progress.resumeLocator.fraction + 0.01 && far.fraction > seen
    ? far
    : undefined;
}
/**
 * How to name a place further ahead while reading at `here`, or nothing once it is on screen.
 * `facing` is how many more pages are open beside this one. A PDF page can be many screens tall, so
 * a place further down the same one still counts there.
 */
export function aheadBy(
  format: ReadingFormat,
  far: ProgressLocator,
  here: ProgressLocator,
  count: number,
  facing = 0,
): 'place' | 'page' | 'percent' | undefined {
  if (format === 'epub' || format === 'webtoon')
    return here.fraction < far.fraction - 0.01 ? 'place' : undefined;
  const pages = pageIndex(far, count) - pageIndex(here, count);
  if (pages > facing) return 'page';
  return format === 'pdf' && pages === 0 && far.fraction - here.fraction > 0.05 ? 'percent' : undefined;
}
/** Alerts go to a signed-in device, so an owner who never signed in has nowhere to receive them. */
export function alertState(
  device: string | null | undefined,
  supported: boolean,
  permission: NotificationPermission,
  subscribed: boolean,
) {
  if (!device) return 'signed-out';
  if (!supported) return 'unavailable';
  if (permission === 'denied') return 'blocked';
  return subscribed ? 'on' : 'off';
}
const members = { owner: 'owner', admin: 'delegated-admin', friend: 'member' } as const;
export const memberRole = (role: keyof typeof members) => members[role];
export const pagesLeft = (count: number) => `${count} ${count === 1 ? 'page' : 'pages'} left`;
/** Which way the pages of a comic are read: a panel at a time, or whole. */
export type PageView = 'panels' | 'page';
/**
 * How a book of pictures opens. A comic opens on its panels wherever they are known, on every
 * screen. Manga is drawn to be read whole. What this person chose last wins over both.
 */
export function openingView(format: ReadingFormat, known: boolean, chosen: string | null): PageView {
  if (!known) return 'page';
  if (chosen === 'page' || chosen === 'panels') return chosen;
  return format === 'comic' ? 'panels' : 'page';
}
type Revision = { editionId: string; syncRevision: number };
export type Reply = {
  revision: number;
  progress: (ProgressState & Revision)[];
  annotations: (AnnotationState & Revision)[];
  results?: { opId: string; status: 'applied' | 'duplicate' | 'rejected' }[];
};
export function response(reply: Reply, cursor: number): SyncResponse {
  // A write reply only contains touched rows. Only a full pull can advance the cursor.
  return {
    cursor: reply.results ? cursor : reply.revision,
    acked:
      reply.results
        ?.filter((r) => ['applied', 'duplicate', 'rejected'].includes(r.status))
        .map((r) => r.opId) ?? [],
    changes: [
      ...reply.progress.map((state) => ({
        entity: 'progress' as const,
        key: state.editionId,
        editionId: state.editionId,
        state,
        seq: state.syncRevision,
      })),
      ...reply.annotations.map((state) => ({
        entity: 'annotation' as const,
        key: state.id,
        editionId: state.editionId,
        state: { ...state, conflictBodies: conflictsOf(state) },
        seq: state.syncRevision,
      })),
    ],
  };
}

// Keep downloaded pages in the same order as readwan-archive::natural_cmp,
// including ties between different spellings of the same page number.
export function comparePages(a: string, b: string) {
  const segments = (value: string) =>
    Array.from(value.replace(/[A-Z]/g, (c) => c.toLowerCase()).matchAll(/\d+|\D/gu), (m) => m[0]);
  const x = segments(a),
    y = segments(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const left = x[i],
      right = y[i];
    if (left === right) continue;
    if (/\d/.test(left) && /\d/.test(right)) {
      const difference = BigInt(left) - BigInt(right);
      if (difference) return Number(difference);
    } else return left.codePointAt(0)! - right.codePointAt(0)!;
  }
  return x.length - y.length || Number(a > b) - Number(a < b);
}

/** What the `Manga` line of a ComicInfo.xml says. "Unknown" says nothing. */
export function statedFormat(manga: string | null | undefined) {
  const value = manga?.trim().toLowerCase();
  if (value === 'yes' || value === 'yesandrighttoleft') return 'manga';
  return value === 'no' ? 'comic' : undefined;
}
/**
 * What a file of pictures opened on this device is. The pages themselves count first, then what the
 * file states, then its name. `usual` is this person's own choice for files that say nothing.
 */
export function pictureFormat(
  path: string,
  tall: boolean,
  stated: 'manga' | 'comic' | undefined,
  usual: 'manga' | 'comic',
) {
  if (tall) return 'webtoon';
  if (stated) return stated;
  const word = path.toLowerCase().match(/(?<![a-z])(manga|webtoon|manhwa)s?(?![a-z])/)?.[1];
  if (word === 'manga') return word;
  return word ? 'webtoon' : usual;
}

/** What a book is called, and who made it. */
export type Named = { title: string; creator?: string };
/** The site a file came from, at the end of its name. */
const SITE = /\s*[-([]+\s*(libgen|z-?lib|1lib|anna.?s archive)[^()[\]]*[)\]]?$/i;
/** A year in brackets, and what else is in brackets after it: the publisher, or who made the file. */
const RELEASE = / \([^()]*(?:1[5-9]|20)\d\d[^()]*\)(?:\s*[([][^()[\]]*[)\]])*$/;
const JOINING = 'and & de da di du del della der den van von la le bin ibn al el y'.split(' ');
/** Two words or more, each with a capital, the way a person is written. */
function isPerson(text: string) {
  const words = text.split(/,? /);
  return (
    words.length > 1 &&
    !/^(?:the|an?) /i.test(text) &&
    words.every((word) => JOINING.includes(word) || /^\p{Lu}\D*$/u.test(word))
  );
}
/** What the name of a file says about the book in it. The ending is already gone. */
export function namedFile(name: string, pictures: boolean): Named {
  // Written for an address, with neither spaces nor capitals.
  const slug = !/[\s\p{Lu}]/u.test(name);
  const words = (slug ? name.replace(/-/g, '_').replace(/./, (first) => first.toUpperCase()) : name)
    // A file name cannot hold every sign. A low line stands where one was.
    .replace(/_s\b/g, '’s')
    .replace(/_ (?=[\p{L}\d])/gu, ': ')
    .replace(/[_\s]+/g, ' ')
    .trim();
  const site = words.match(SITE)?.[1].toLowerCase() ?? '';
  const bare = words.replace(SITE, '').replace(RELEASE, '');
  const plain = { title: bare || 'Untitled' };
  // Each of these writes the two its own way.
  const dashed = !site || site === 'libgen';
  const found = bare.match(
    dashed
      ? /(?<creator>.+?) - (?<title>.+)/
      : site.startsWith('anna')
        ? /(?<title>.+?) -- (?<creator>.+?)(?: -- |$)/
        : /(?<title>.+) \((?<creator>[^()]+)\)$/,
  )?.groups;
  if (!found) return plain;
  // "Saga - Volume 1" is not by Saga.
  if (dashed && (pictures || !(site || isPerson(found.creator)))) return plain;
  return { title: found.title, creator: found.creator };
}
/** What a program left in a file, where a title or a name should be. */
const LEFTOVERS = [
  /^(?:untitled|unknown|unknown author|title|document|layout|author|user|admin|administrator|owner)[-\s\d]*$/i,
  /^microsoft \w+ - /i,
  /\.(?:docx?|pdf|indd|qx[dp]|rtf|odt|tex|dvi|ps|html?|txt|epub|cb[zr])$/i,
  /^www\.|^\S*(?:_|\\|:\/\/)\S*$/i,
  /^[\d-]{10,}$/,
  /^[^\p{L}\d]*$/u,
];
function stated(value: unknown) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return LEFTOVERS.some((leftover) => leftover.test(text)) ? undefined : text;
}
/** What a file says about itself wins over its name, wherever it says something of use. */
export function bookDetails(known: Named, title: unknown, creator: unknown): Named {
  const by = stated(creator);
  return {
    title: stated(title)?.replace(/^The Project Gutenberg eBook (?:#\d+:|of) /i, '') ?? known.title,
    // One word in small letters is how someone signs in to a computer.
    creator: by && !/^[a-z\d.@-]+$/.test(by) ? by : known.creator,
  };
}
/** What a comic is called, from the lines of its ComicInfo.xml. */
export function comicTitle(series?: string, number?: string, title?: string) {
  if (!series || title?.includes(series)) return title;
  if (number) return series + ' #' + number;
  return title ? series + ': ' + title : series;
}

// Follow the server's strip detection for drops with no enclosing folder.
export function isStrip(pages: { width: number; height: number }[]) {
  const sample = pages.slice(0, 8);
  return sample.filter((p) => p.height * 2 > p.width * 5).length * 2 > sample.length;
}

export type InstallGuide = 'desktop' | 'ios27' | 'ios26' | 'safari' | 'top' | 'chrome' | 'menu';

export const INSTALL_COOLDOWN_MS = 86_400_000;

/** Where a phone or tablet browser keeps its Add to Home Screen control, or desktop when none applies. */
export function installGuide(agent: string, maxTouchPoints = 0): InstallGuide {
  if (/Android/i.test(agent)) return /SamsungBrowser|Firefox/i.test(agent) ? 'menu' : 'chrome';
  if (/iPad/i.test(agent) || (/Macintosh/i.test(agent) && maxTouchPoints > 1)) return 'top';
  if (!/iPhone|iPod/i.test(agent)) return 'desktop';
  if (/CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo/i.test(agent)) return 'top';
  const safari = agent.match(/\bVersion\/(\d+)(?:\.\d+)*\s.*\bSafari\b/i);
  if (!safari) return 'top';
  const major = Number(safari[1]);
  if (major >= 27) return 'ios27';
  if (major === 26) return 'ios26';
  return 'safari';
}

/** Prompt immediately after signup, or once a day on mobile browser tabs until installed on the Home Screen. */
export function shouldPromptInstall(
  guide: InstallGuide,
  standalone: boolean,
  justSignedUp: boolean,
  dismissedAt: number | null,
  now: number,
) {
  if (guide === 'desktop' || standalone) return false;
  if (justSignedUp) return true;
  return dismissedAt === null || now - dismissedAt >= INSTALL_COOLDOWN_MS;
}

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
const COUNTED = { book: 'book', manga: 'volume', webtoon: 'chapter', comic: 'issue' };

export type Credit = { name: string; url: string };
export type Work = {
  provider: string;
  externalId: string;
  workId?: string | null;
  formatFamily: Family;
  title: string;
  creators: string[];
  firstYear?: number | null;
  coverUrl?: string | null;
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
  /** One name for the work in every catalogue that has it. An older server gives none. */
  workKey?: string | null;
  /** There is one thing to read, not a series of them. */
  standalone?: boolean;
  counts?: { volumes?: number; issues?: number; chapters?: number };
};
/** One book, or a story told in a single volume. */
export const standsAlone = ({ standalone, formatFamily }: Pick<Work, 'standalone' | 'formatFamily'>) =>
  standalone ?? formatFamily === 'book';
export const keyOf = ({ workKey, provider, externalId }: Work) => workKey ?? provider + ':' + externalId;
/** The one line under a title. Runs of a comic share a name and differ by year, so that goes first. */
export function cardLine(work: Work) {
  const { creators, publisher, firstYear, formatFamily } = work;
  // An older server writes how a comic is bound behind its publisher.
  const by = creators[0] ?? publisher?.split(' · ')[0];
  const line = formatFamily === 'comic' && !standsAlone(work) ? [firstYear, by] : [by, firstYear];
  return line.filter(Boolean).join(' · ');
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
const SOURCES: Record<string, string> = {
  open_library: 'Open Library',
  hardcover: 'Hardcover',
  mangaupdates: 'MangaUpdates',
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
const bare = (text: string) =>
  text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .toLowerCase();
/** Words after a title that say which kind or part is wanted. The server reads them the same way. */
const KIND =
  /(?: (?:(?:vol|volume|issue) \d+|trade paperback|volumes?|vol|tpb|hardcover|hc|omnibus|issues?|comics?|manga|webtoon))+$/;
/** The title in what was typed: "Absolute Batman volumes" asks for Absolute Batman. One word alone is a title. */
export const titleAsked = (query: string) => bare(query).replace(KIND, '');
/** The answers come one format after another. The title that was asked for goes first, then each in turn. */
export function ranked(works: Work[], query: string) {
  const wanted = titleAsked(query),
    seen: Record<string, number> = {};
  return works
    .map((work) => {
      const title = bare(work.title);
      const near = title === wanted ? 0 : title.startsWith(wanted) ? 1 : 2;
      return { work, near, turn: (seen[work.formatFamily] = (seen[work.formatFamily] ?? 0) + 1) };
    })
    .sort((a, b) => a.near - b.near || a.turn - b.turn)
    .map(({ work }) => work);
}
/** The book on this shelf that a single book in the catalogue is. */
export function onShelf<T extends Named & { format: ReadingFormat }>(work: Work, books: T[]) {
  if (work.formatFamily !== 'book') return undefined;
  const by = work.creators.map(bare);
  return books.find(
    ({ format, title, creator }) =>
      ['epub', 'pdf'].includes(format) &&
      bare(title) === bare(work.title) &&
      (!creator || !by.length || by.includes(bare(creator))),
  );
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

/** One part of a series that can be asked for. A catalogue that only counts gives no `editionId`. */
export type Unit = {
  editionId?: string;
  span: Span;
  title?: string | null;
  releaseDate?: string | null;
  alreadyOwned: boolean;
  onTheWay: boolean;
  /** The work this part belongs to, where volumes and issues are kept as two. */
  workId?: string | null;
  /** The book on the shelf that is this part, or holds it. */
  ownedEditionId?: string | null;
  containedIn?: { label: string; editionId: string } | null;
  activeRequestId?: string | null;
};
/** Whether a part is here or coming, however the server says it. */
export const unitState = ({ alreadyOwned, ownedEditionId, containedIn, onTheWay, activeRequestId }: Unit) =>
  alreadyOwned || ownedEditionId || containedIn
    ? 'owned'
    : onTheWay || activeRequestId
      ? 'coming'
      : 'missing';
/** What a part is inside of, in the words used for parts everywhere else. */
export function holderName(label: string) {
  const found = label.match(/^(volume|issue|chapter) (\S+) to (\S+)$/i);
  return found
    ? unitName({ kind: found[1].toLowerCase() as Span['kind'], start: +found[2], end: +found[3] })
    : label;
}
const KINDS = { book: 'Books', volume: 'Volumes', issue: 'Issues', chapter: 'Chapters' };
/** One choice for each way a series is cut up, the usual one first, with how many there are. */
export function unitTabs(groups: Unit[][], first?: Span['kind'] | null, counts: Work['counts'] = {}) {
  const tabs = groups.map((units) => {
    const { kind } = units[0].span;
    const count = counts[(kind + 's') as keyof typeof counts] ?? units.length;
    return { kind, units, name: `${KINDS[kind]} (${count})` };
  });
  return [...tabs.filter(({ kind }) => kind === first), ...tabs.filter(({ kind }) => kind !== first)];
}
const ORDER = ['volume', 'issue', 'chapter'];
/**
 * The parts of a series in the order they are read, each once: the shelf can add a part that the
 * catalogue lists too. A collection comes before the parts it holds. Volumes, issues and chapters
 * stay apart.
 */
export function partsOf(units: Unit[]) {
  const found = new Map<string, Unit>();
  for (const unit of units) {
    const name = unitName(unit.span);
    const prior = found.get(name);
    if (!prior || (!prior.title && unit.title)) found.set(name, unit);
  }
  const all = [...found.values()].sort(({ span: a }, { span: b }) => a.start - b.start || b.end - a.end);
  return ORDER.map((kind) => all.filter(({ span }) => span.kind === kind)).filter((part) => part.length);
}
/** A long run is shown a stretch at a time, opening where the first missing part is. */
export function stretches(units: Unit[], size = 25, whole = 30) {
  if (units.length <= whole) return { names: [''], parts: [units], opening: 0 };
  const parts = Array.from({ length: Math.ceil(units.length / size) }, (_, i) =>
    units.slice(i * size, (i + 1) * size),
  );
  return {
    names: parts.map((part) => {
      const from = part[0].span.start,
        to = part.at(-1)!.span.end;
      return from === to ? `${from}` : `${from} to ${to}`;
    }),
    parts,
    opening: Math.max(
      0,
      parts.findIndex((part) => part.some((unit) => unitState(unit) === 'missing')),
    ),
  };
}
/** The title of one part, unless it only repeats the name of the series and the number. */
export function ownTitle({ title }: { title?: string | null }, series: string) {
  const left = bare(title ?? '')
    .replace(bare(series), '')
    .replace(/\d|\b(?:vol|volume|issue|chapter)\b/g, '');
  return left.trim() ? title! : '';
}
/** Whether what is on its way brings this part too: volumes 1 to 3 bring volume 2. */
export const brings = (span: Span, part: Span) =>
  span.kind === part.kind && span.start <= part.start && part.end <= span.end;

export type FollowPolicy = 'pilot_rolling' | 'all_released' | 'ongoing_only';
/** Each way to follow a series: its name where there is little room, and its name in a list. */
export const POLICIES: [FollowPolicy, string, string][] = [
  ['pilot_rolling', 'As you read', 'One ahead as you read'],
  ['all_released', 'All released', 'Every release'],
  ['ongoing_only', 'New only', 'New releases only'],
];
/** Nothing new comes out of a series that is complete. */
export const policiesFor = (status?: string | null, now?: FollowPolicy) =>
  POLICIES.filter(([key]) => key !== 'ongoing_only' || status !== 'completed' || now === key);
/** What following does. Someone whose requests are answered by another person asks. */
export function followWords(
  policy: FollowPolicy,
  family: Family,
  asks: boolean,
  unitKind?: Work['unitKind'],
) {
  const verb = asks ? 'Asks for' : 'Gets',
    unit = unitKind ?? COUNTED[family];
  if (policy === 'all_released') return `${verb} every ${unit} that is out.`;
  if (policy === 'ongoing_only') return `${verb} only the ${unit}s that come out from now on.`;
  return `${verb} the first ${unit}, then the next one when you are past halfway.`;
}

export type Arrival = {
  id: string;
  workId: string;
  title: string;
  formatFamily: Family;
  span: Span;
  stage: string;
  editionId?: string | null;
  updatedAt: number;
  canCancel: boolean;
  accountId?: string;
  canApprove?: boolean;
  canRetry?: boolean;
  /** How far it is, where the server measures that. */
  phase?: string | null;
  percent?: number | null;
  etaSeconds?: number | null;
  stalled?: boolean;
  coverUrl?: string | null;
  workKey?: string | null;
};
const MOVING: Record<string, string> = {
  searching: 'Looking for a copy',
  queued: 'Queued',
  downloading: 'Downloading',
  unpacking: 'Unpacking',
  saving: 'Saving to the library',
  verifying: 'Checking file',
  indexing: 'Adding to the library',
};
const minutes = (seconds: number) =>
  seconds < 60
    ? 'under a minute left'
    : seconds < 5400
      ? `${Math.round(seconds / 60)} min left`
      : `${Math.round(seconds / 3600)} h left`;
/**
 * What there is to show of a request on its way. Only what was measured is a number: a server that
 * says nothing gets a bar that says nothing. All of it is not here until it can be read.
 */
export function transferOf({ phase, stage, percent, etaSeconds, stalled }: Arrival) {
  const words = phase ? MOVING[phase] : Object.values(MOVING).find((name) => name === stage);
  if (!words) return undefined;
  const at = percent == null ? undefined : Math.min(99, Math.max(0, Math.floor(percent)));
  const left = phase === 'downloading' && etaSeconds != null ? minutes(etaSeconds) : '';
  const detail = stalled
    ? 'Waiting for more'
    : [at !== undefined && at + '%', left].filter(Boolean).join(' · ');
  return { words, at, detail, left: stalled ? detail : left };
}
/** What is left of a request once everything that ticks is taken off. */
const standing = (requests: Arrival[]) =>
  JSON.stringify(requests, (key, value) =>
    ['percent', 'bytesDone', 'bytesTotal', 'rateBps', 'etaSeconds', 'stalled', 'updatedAt'].includes(key)
      ? undefined
      : value,
  );
/** Whether nothing happened but a bar that moved. */
export const onlyMoved = (before: Arrival[], after: Arrival[]) => standing(before) === standing(after);
const FORTNIGHT = 14 * 86_400_000;
/** Which requests wait for an answer, which are on their way, and what came of the latest others. */
export function arrange(requests: Arrival[], now: number) {
  const over = (r: Arrival) => !!r.editionId || r.stage === 'Cancelled';
  return {
    asking: requests.filter((r) => r.canApprove),
    coming: requests.filter((r) => !r.canApprove && !over(r)),
    earlier: requests.filter((r) => over(r) && now - r.updatedAt < FORTNIGHT),
  };
}
/** What this person waits for, after what came in and was not opened yet. An owner sees everyone's. */
export function expected(requests: Arrival[], me: string, opened: (id: string) => boolean, now: number) {
  const { asking, coming, earlier } = arrange(requests, now);
  const ready = earlier.filter((r) => r.editionId && !opened(r.editionId));
  return [...ready, ...asking, ...coming].filter((r) => (r.accountId ?? me) === me);
}

/** What the shelf needs to know of a book to put it in its place. */
export type Shelved = {
  editionId: string;
  title: string;
  creator?: string | null;
  format: ReadingFormat;
  pageCount?: number;
  /** How many pages the reader counted in a book of flowing text. */
  bookPages?: number;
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
/** Where someone is in a book, in the words of its own kind. */
export function placeOf(b: Shelved) {
  if (b.progress?.completed) return 'Finished';
  const fraction = b.progress?.resumeLocator.fraction ?? 0;
  // What a server counts in a book of flowing text are its chapters.
  const flows = b.format === 'epub' ? b.bookPages : undefined;
  if (flows) return `Page ${Math.min(flows, Math.floor(fraction * flows) + 1)} of ${flows}`;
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
export function stackLine<T extends Shelved>(books: T[], part: (b: T) => string) {
  const next = upNext(books);
  if (next && readState(next) === 'reading')
    return `${part(next)} · ${Math.round(next.progress!.resumeLocator.fraction * 100)}%`;
  const kind = { epub: 'books', pdf: 'files', manga: 'volumes', comic: 'comics', webtoon: 'parts' };
  return `${books.length} ${kind[books[0].format]}${next ? '' : ' · Finished'}`;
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
export type StatusKey = 'all' | ReadState | 'saved';
export const STATUSES: [StatusKey, string][] = [
  ['all', 'All'],
  ['unread', 'Unread'],
  ['reading', 'Reading'],
  ['finished', 'Finished'],
  ['saved', 'Saved offline'],
];
export const hasStatus = (b: Shelved, status: StatusKey) =>
  status === 'all' || (status === 'saved' ? !!b.storage && b.storage !== 'memory' : readState(b) === status);
/** How good a copy is. The number stands at the end of what the server calls it. */
export const tierWords = (tier?: string | null) =>
  ['Readable', 'Good', 'Very good', 'Best'][Number(tier?.at(-1)) - 1] ?? '';

/** What a note or a question is about. */
export type Subject = 'word' | 'passage' | 'panel' | 'page' | 'book';
export const SO_FAR = 'The story so far';
export const MEANT = 'What does it mean here?';
const SAYS = 'What does this say?';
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
  if (pictures) return [SAYS, 'What is happening here?'];
  if (subject === 'word') return [MEANT];
  return subject === 'page'
    ? ['What is happening here?']
    : ['What does this mean?', 'Why does it matter here?'];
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
export function comparePlaces(a: string, b: string) {
  const [left, right] = [a, b].map((place) => (place.match(/\d+/g) ?? []).map(Number));
  const i = left.findIndex((step, at) => step !== right[at]);
  return i < 0 ? left.length - right.length : left[i] - (right[i] ?? -1);
}
