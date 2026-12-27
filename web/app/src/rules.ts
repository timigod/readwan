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
/** With more panels than this on it, a page is too fine to read whole on any screen. */
const CROWDED = 8;
/**
 * How a book of pictures opens. `panels` holds how many are known on each page, and 0 where the
 * reader is not sure of them. What this person chose last wins. Otherwise a comic opens on its
 * panels where the whole page would be too small to read.
 */
export function openingView(
  format: ReadingFormat,
  panels: number[],
  phone: boolean,
  chosen: string | null,
): PageView {
  const known = panels.filter(Boolean).sort((a, b) => a - b);
  if (!known.length || chosen === 'page') return 'page';
  if (chosen === 'panels') return 'panels';
  if (format !== 'comic' || known.length * 2 < panels.length) return 'page';
  return phone || known[known.length >> 1] > CROWDED ? 'panels' : 'page';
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
