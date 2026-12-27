import type { ReadingDirection, ReadingFormat } from './interaction-contract.ts';
import type { NormRect } from './source-adapter.ts';

export type CompanionAudience = 'personal' | 'friends';
export type CompanionProviderKind =
  | 'device_openai'
  | 'device_anthropic'
  | 'device_google'
  | 'responses_api'
  | 'messages_api'
  | 'gemini_api'
  | 'local';
export type ThinkingDepth = 'short' | 'medium' | 'long';
export type SpoilerScope = 'through_here' | 'spoilers_allowed';
export type SpoilerDirective = 'allow' | 'keep_safe' | 'none';
export type CompanionFocusKind = 'word' | 'passage' | 'panel' | 'region' | 'page' | 'book';
export type CompanionTaskKind = 'define_here' | 'explain' | 'read_text' | 'discuss' | 'story_so_far';

export interface CompanionModelInfo {
  id: string;
  label: string;
  supportsVision: boolean;
  supportsThinkingDepth: boolean;
  tierNote?: string;
}

export interface CompanionAnchor {
  editionHash: string;
  format: ReadingFormat;
  chapterId?: string;
  pageIndex?: number;
  panelId?: string;
  normRect?: NormRect;
  locator?: string;
  quote?: string;
  placeLabel?: string;
}

export interface CompanionHistoryPair {
  question: string;
  answer: string;
  pastLimit: boolean;
  evidenceFraction: number;
}

export interface CompanionAskRequest {
  threadId: string;
  editionId: string;
  editionHash: string;
  format: ReadingFormat;
  direction: ReadingDirection;
  task: CompanionTaskKind;
  scope: SpoilerScope;
  horizonFraction: number;
  horizonLabel: string;
  currentPage?: number;
  bookTitle?: string;
  focus: {
    kind: CompanionFocusKind;
    text?: string;
    imageDataUrl?: string;
  };
  before: string[];
  earlier?: string[];
  later?: string[];
  question: string;
  history: CompanionHistoryPair[];
}

export type CompanionAskEvent =
  | { type: 'scope'; scope: SpoilerScope; reason: 'reader_opt_in' | 'reader_limit' }
  | { type: 'delta'; text: string }
  | {
      type: 'complete';
      answer: string;
      pastLimit: boolean;
      notSettledSoFar: boolean;
      suggestions: string[];
      citedPages: number[];
      usage?: { inputTokens: number; outputTokens: number };
    }
  | { type: 'error'; code: string; message: string };

export interface CompanionAccountStatus {
  canAsk: boolean;
  source: 'personal' | 'shared' | 'none';
  supportsVision: boolean;
  personal: {
    connected: boolean;
    provider?: CompanionProviderKind;
    modelId?: string;
    thinkingDepth?: ThinkingDepth;
    supportsVision?: boolean;
    supportsThinkingDepth?: boolean;
  };
  sharedByOwner: {
    enabled: boolean;
    providerLabel?: string;
    supportsVision?: boolean;
    retainsHistoryNote?: string;
  };
  ownerSharing?: {
    friendsModelId: string | null;
    friendsThinkingDepth: ThinkingDepth;
    shareWithNewFriends: boolean;
    sharedFriendCount: number;
  };
}

export interface DeviceAuthStartResponse {
  sessionId: string;
  provider: 'device_openai' | 'device_anthropic' | 'device_google';
  verificationUrl: string;
  userCode: string;
  expiresInSeconds: number;
  intervalSeconds: number;
  prerequisiteNote: string;
}

export interface DeviceAuthPollResponse {
  status: 'pending' | 'approved' | 'expired' | 'denied' | 'error';
  message?: string;
  models?: CompanionModelInfo[];
}

export interface CompanionTurnRecord {
  turnId: string;
  seq: number;
  question: string;
  answer: string;
  pastLimit: boolean;
  limitLabel?: string;
  evidenceFraction: number;
  citedPages: number[];
  createdAt: number;
}

export interface CompanionThreadRecord {
  id: string;
  editionId: string;
  color: string | null;
  anchor: CompanionAnchor;
  generation: number;
  head: number;
  deleted: boolean;
  updatedAt: number;
  turns: CompanionTurnRecord[];
}

const KEEP_SAFE_PHRASES: ReadonlyArray<string> = [
  ' no spoiler ',
  ' no spoilers ',
  ' without spoiler ',
  ' without spoilers ',
  ' dont spoil ',
  ' do not spoil ',
  ' never spoil ',
  ' spoiler free ',
  ' stop spoilers ',
  ' keep spoilers off ',
  ' avoid spoilers ',
  ' dont reveal the ending ',
  ' do not reveal the ending ',
  ' never reveal the ending ',
];

const NEGATIONS = new Set(
  'no not dont never without avoid havent didnt wont cant isnt arent stop'.split(' '),
);

const ALLOW_SPOILER_PHRASES: ReadonlyArray<string> = [
  ' dont mind spoilers ',
  ' do not mind spoilers ',
  ' dont mind spoiler ',
  ' spoilers are fine ',
  ' spoilers fine ',
  ' spoilers ok ',
  ' spoilers okay ',
  ' spoilers allowed ',
  ' allow spoilers ',
  ' turn on spoilers ',
  ' give me spoilers ',
  ' show me spoilers ',
  ' spoil it ',
  ' spoil me ',
  ' spoil the ending ',
  ' tell me the ending ',
  ' read this before ',
  ' rereading ',
  ' re reading ',
];

/**
 * Inspects ONLY the reader's current message for an explicit spoiler opt-in or safety limit.
 * Negations run first so "no spoilers" always wins; ambiguous questions ("Does he die?") return 'none'.
 */
export function detectSpoilerDirective(readerMessage: string): SpoilerDirective {
  const padded = ` ${readerMessage
    .toLowerCase()
    .replace(/['\u2018\u2019]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')} `;
  if (KEEP_SAFE_PHRASES.some((phrase) => padded.includes(phrase))) {
    return 'keep_safe';
  }
  // Check every occurrence before allowing a turn. A later refusal overrides earlier consent.
  let directive: SpoilerDirective = 'none';
  for (const phrase of ALLOW_SPOILER_PHRASES) {
    for (const match of padded.matchAll(new RegExp(phrase, 'g'))) {
      const before = padded.slice(0, match.index).split(' ').slice(-3);
      if (before.some((word) => NEGATIONS.has(word))) return 'keep_safe';
      directive = 'allow';
    }
  }
  return directive;
}

export function resolveTurnScope(
  requestedScope: SpoilerScope,
  readerMessage: string,
): { scope: SpoilerScope; changed: boolean } {
  const directive = detectSpoilerDirective(readerMessage);
  if (directive === 'keep_safe') {
    return { scope: 'through_here', changed: requestedScope !== 'through_here' };
  }
  if (directive === 'allow') {
    return { scope: 'spoilers_allowed', changed: requestedScope !== 'spoilers_allowed' };
  }
  return { scope: requestedScope, changed: false };
}

/**
 * Drops any earlier spoiler-bearing turn or turn with evidence past the reader's current place
 * whenever the active request is spoiler-safe.
 */
export function filterSafeHistory<T extends Pick<CompanionHistoryPair, 'pastLimit' | 'evidenceFraction'>>(
  history: ReadonlyArray<T>,
  scope: SpoilerScope,
  horizonFraction: number,
): T[] {
  if (scope === 'spoilers_allowed') {
    return [...history];
  }
  return history.filter((turn) => !turn.pastLimit && turn.evidenceFraction <= horizonFraction + 1e-6);
}

/** Strips any page link past the reader's current page on safe turns. */
export function validateSafePageCitations(
  citedPages: ReadonlyArray<number>,
  currentPage: number,
  scope: SpoilerScope,
): number[] {
  const valid = citedPages.filter((p) => Number.isInteger(p) && p >= 1);
  if (scope === 'spoilers_allowed') {
    return valid;
  }
  return valid.filter((p) => p <= currentPage);
}

/**
 * Picks the starting default model for shared friends: one step below the owner's chosen model
 * in the catalog (preferring vision-capable models when available), or the owner's model when alone.
 */
export function defaultFriendsModel(
  models: ReadonlyArray<Pick<CompanionModelInfo, 'id' | 'supportsVision'>>,
  personalModelId: string,
): string | null {
  const first = models[0];
  if (!first) {
    return null;
  }
  const index = models.findIndex((m) => m.id === personalModelId);
  if (index < 0) {
    return first.id;
  }
  const after = models.slice(index + 1);
  const visionBelow = after.find((m) => m.supportsVision);
  return (visionBelow ?? after[0] ?? models[index])!.id;
}
