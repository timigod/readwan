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
