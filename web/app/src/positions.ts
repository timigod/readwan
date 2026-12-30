import {
  conflictsOf,
  type ProgressLocator,
  type ProgressState,
  type AnnotationState,
} from '../../../packages/core/sync-contract.ts';
import type { ReadingFormat } from '../../../packages/core/interaction-contract.ts';
import type { SyncResponse } from '../../../packages/reader-literary/offline/protocol.ts';
import type { PageManifest } from '../../../packages/core/source-adapter.ts';
import type { VisualPage } from '../../../packages/reader-visual/manifest.ts';
import { WHOLE_PAGE } from '../../../packages/reader-visual/rules/views.ts';
import { bookDetails } from './publication.ts';

export function pageIndex(locator: ProgressLocator | undefined, count: number) {
  const match = locator?.canonical.match(/^p:(\d+)$/);
  return Math.max(
    0,
    Math.min(count - 1, match ? Number(match[1]) : Math.floor((locator?.fraction ?? 0) * count)),
  );
}
/** Match verifier/title_page.rs even when PDF text runs lose their spaces. */
export function pdfDistributionNotice(text: string) {
  const header = text.toLowerCase().replace(/\s/g, '');
  return (
    header.startsWith('theprojectgutenbergebook') ||
    header.startsWith('thisebookisfortheuseofanyoneanywhere') ||
    header.startsWith('projectgutenberglicense') ||
    header.includes('***startoftheprojectgutenberg')
  );
}

export const PDF_FRONT_PAGES = 6;

function titleKey(text: string) {
  const words =
    text
      .toLowerCase()
      .normalize('NFD')
      .replaceAll('&', ' and ')
      .match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length > 1 && ['a', 'an', 'the'].includes(words[0]!)) words.shift();
  return words.join('');
}

/** The embedded book title, without a catalogue prefix, edition or subtitle. */
export function pdfTitleKey(title: unknown) {
  return titleKey(bookDetails({ title: '' }, title, undefined).title.split(/[,:]/)[0]);
}

/** Only after a distribution notice. Prefer a full title to the last matching half-title.
 * Without a match, keep the original cover but read from the first non-notice page. */
export function pdfNoticePages(title: unknown, later: readonly string[], notices: ReadonlySet<string>) {
  const name = pdfTitleKey(title);
  let cover = 1;
  let reading: number | undefined;
  for (const [i, text] of later.slice(0, PDF_FRONT_PAGES - 1).entries()) {
    if (!text.trim() || pdfDistributionNotice(text) || notices.has(String(i + 1))) continue;
    reading ??= i + 2;
    const [heading, ...subtitle] = text.split(':');
    if (name && titleKey(heading) === name) {
      cover = i + 2;
      if (subtitle.some((part) => part.trim())) break;
    }
  }
  return { cover, opening: cover === 1 ? reading : cover };
}

/** PDF outlines use zero-based destinations. A heading and its notice can share one page. */
export function pdfOpeningPage(
  outline: readonly { label: string; href: string }[],
  count: number,
  openingPage = 0,
  fallback?: (page: number, notices: ReadonlySet<string>) => Promise<number>,
) {
  if (Number.isInteger(openingPage) && openingPage >= 1 && openingPage <= count) return openingPage;
  const notices = new Set<string>();
  for (const { label, href } of outline) {
    switch (label.trim().toLowerCase()) {
      case 'boilerplate':
      case 'license':
      case 'licence':
      case 'project gutenberg license':
      case "transcriber's note":
      case 'transcriber’s note':
        notices.add(href);
    }
  }
  const first = outline.find(({ href }) => !notices.has(href));
  // A bookmark on Page 1 can point at the distribution notice even when labelled Cover.
  if (first && Number(first.href) !== 0) return Number(first.href) + 1;
  // Some editions bookmark only their notices. Keep the first unmarked page.
  let page = 1;
  while (page < count && notices.has(String(page - 1))) page++;
  return fallback ? fallback(page, notices) : page;
}

export function visualPage(page: PageManifest, file: string, second = false): VisualPage {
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
    wide: page.isSpread || page.width > page.height,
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
