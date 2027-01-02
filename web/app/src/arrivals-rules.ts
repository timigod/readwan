import {bare, type Family, type Span} from './catalogue.ts';
export type Arrival = {
  id: string;
  workId: string;
  title: string;
  formatFamily: Family;
  span: Span;
  stage: string;
  stageCode?: string;
  unitKind?: Span['kind'];
  unitStart?: number;
  unitEnd?: number;
  qualityTier?: string | null;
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
  /** Why it waits or stopped, in words for the reader. */
  reason?: string | null;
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
export function transferOf({ phase, stageCode, percent, etaSeconds, stalled }: Arrival) {
  const status = phase ?? stageCode;
  const words = MOVING[String(status)];
  if (!words) return undefined;
  const at = percent == null ? undefined : Math.min(99, Math.max(0, Math.floor(percent)));
  const left = phase === 'downloading' && etaSeconds != null ? minutes(etaSeconds) : '';
  const detail = stalled
    ? 'Waiting for more'
    : [at !== undefined && at + '%', left].filter(Boolean).join(' · ');
  return { words, at, detail, left: stalled ? detail : left };
}
/**
 * Why a request stands still, where the server says so. What moves needs no reason, and one that only
 * repeats the stage says nothing.
 */
export function reasonOf({ reason, stage, stageCode, phase, editionId, stalled }: Arrival) {
  const said = reason?.trim() ?? '';
  if (editionId || (stageCode ?? phase) === 'cancelled') return '';
  if (stalled || phase === 'failed_retryable') return 'Download interrupted';
  // Exact legacy values from readwan-acquire/src/rules/stages.rs.
  if (said === 'No matching copy was found yet.') return 'No matching edition found yet';
  if (said === 'Download sources are temporarily busy.') return 'Download interrupted';
  return bare(said) === bare(stage) ? '' : said;
}
/** One copy that was found of a book. */
export type Release = {
  eligible?: boolean;
  blocked?: boolean;
  current?: boolean;
  reason?: string | null;
  rejectReason?: string | null;
};
/** What can be done with a copy: it is the one here, it can be had, or it cannot and why. */
export function releaseState({ eligible, blocked, current, reason, rejectReason }: Release) {
  if (current) return { state: 'current', why: '' } as const;
  if (blocked || eligible === false)
    return {
      state: 'refused',
      why: reason || rejectReason || (blocked ? 'Did not work before' : 'Not a match for this book'),
    } as const;
  return { state: 'open', why: '' } as const;
}
/** What is left of a request once everything that ticks is taken off. */
const standing = (requests: Arrival[]) =>
  JSON.stringify(requests, (key, value) =>
    ['percent', 'bytesDone', 'bytesTotal', 'rateBps', 'etaSeconds', 'updatedAt'].includes(key)
      ? undefined
      : value,
  );
/** Whether nothing happened but a bar that moved. */
export const onlyMoved = (before: Arrival[], after: Arrival[]) => standing(before) === standing(after);
const FORTNIGHT = 14 * 86_400_000;
export const needsAttention = (r: { stageCode?: string | null; phase?: string | null }) =>
  (r.stageCode ?? r.phase) === 'needs_attention';
/** Which requests wait for an answer, which are on their way, and what came of the latest others. */
export function arrange(requests: Arrival[], now: number) {
  const over = (r: Arrival) => !!r.editionId || ['ready', 'cancelled', 'failed'].includes(String(r.stageCode ?? r.phase));
  const pending = requests.filter((r) => !r.canApprove && !over(r));
  return {
    asking: requests.filter((r) => r.canApprove),
    attention: pending.filter(needsAttention),
    coming: pending.filter((r) => !needsAttention(r)),
    earlier: requests.filter((r) => over(r) && now - r.updatedAt < FORTNIGHT),
  };
}
// A mixed series appears once, under Needs attention. Keep different readers'
// requests separate so a bulk action never silently includes another reader.
export function requestGroups(items: Arrival[], me: string) {
  return [...Map.groupBy(items, (r) =>
    r.workId ? JSON.stringify([r.accountId ?? me, r.workId]) : r.id,
  ).values()];
}

/** Only outstanding requests for this reader belong on either shelf. */
export function expected(requests: Arrival[], me: string, now: number) {
  const { attention, coming } = arrange(requests, now);
  return [...attention, ...coming].filter((r) => (r.accountId ?? me) === me);
}

// Catalogue tier identifiers, including the three webtoon grades.
const grades = new Map(['C B1 M1 C1 W1','B B2 M2 C2','A B3 M3 C3 W2','S B4 M4 C4 W3']
  .flatMap((codes,i) => codes.split(' ').map(code => [code,['Readable','Good','Very good','Best'][i]] as const)));
export const tierWords = (tier?:string|null) => grades.get(String(tier)) ?? '';
