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
export type ThinkingDepth = string;
export type SpoilerScope = 'through_here' | 'spoilers_allowed';
export type SpoilerDirective = 'allow' | 'keep_safe' | 'none';
export type CompanionFocusKind = 'word' | 'passage' | 'panel' | 'region' | 'page' | 'book';
export type CompanionTaskKind = 'define_here' | 'explain' | 'read_text' | 'discuss' | 'story_so_far';

export interface CompanionModelInfo {
  id: string;
  label: string;
  supportsVision: boolean;
  supportsThinkingDepth: boolean;
  thinkingLevels?: string[];
  defaultThinkingLevel?: string;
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
  models?: CompanionModelInfo[];
  personal: {
    connected: boolean;
    managed?: boolean;
    hasKey?: boolean;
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
    managed: boolean;
    friendsModelId: string | null;
    friendsThinkingDepth: ThinkingDepth;
    friendsSupportsVision: boolean;
    friendsSupportsThinkingDepth: boolean;
    friendsModels: CompanionModelInfo[];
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

const WITHDRAW = new Set(
  [
    'no not dont never without avoid havent didnt wont cant isnt arent stop shouldnt wouldnt',
    'couldnt disable deactivate off hide block mask mute pause reset revert restore cancel',
    'withdraw revoke retract skip leave save hold keep withhold nothing nevermind forget scratch',
  ]
    .join(' ')
    .split(' '),
);
const TOPICS = new Set(
  [
    'spoil spoiler spoilers ending later ahead next future ruin reveal beyond read rereading',
    'reading happen happens plot twist outcome fate dies die secret secrets surprise limit',
    'spoilerfree',
  ]
    .join(' ')
    .split(' '),
);
const LIMITS = [
  'no spoilers|spoiler free|give anything away|happens next|past here',
  'further ahead|a surprise|only up to|up to page|up to chapter|for chapter|for this chapter',
  'for this page|chapter only|page only|scene only|only this chapter|only this page|only this scene',
  'stick to this|just in this|only in this|just on this|only on this',
  'for volume|for part|for act|for scene|for section|about chapter|for page',
  'minor spoilers|mild spoilers|rereading chapter|re reading chapter',
  'for chapters|for pages|about chapters|just chapter|just page|through chapter|through page',
]
  .join('|')
  .split('|');
const SCOPED = [
  'only|until|up to|up through|so far|except|just the|of chapter|of this|of the|for this|for the',
  'but|however|though|although|unless|on second thought|changed my mind',
  'after chapter|after page|after volume|after part|past chapter|past page|past volume|past part',
  'before chapter|before page|before the ending',
]
  .join('|')
  .split('|');
const REPORTED = new Set('said says say asked asks wrote writes if'.split(' '));
const LEADING = 'no problem at all|oh|no|yes|yeah|yep|sure|ok|okay|actually|well|hey|please|honestly'.split(
  '|',
);
const WHOLE_BOOK = [
  'for the whole book|for the entire book|for the full book|for the whole story|for the whole series',
  'about the whole book|of the whole book|from the whole book|throughout the book',
]
  .join('|')
  .split('|');
const TRAILING = [
  ...WHOLE_BOOK,
  ...'please|thanks|thank you|just tell me|go ahead|thats fine|its fine|for me|anyway|now|already'.split('|'),
];
const CONSENT = new Set(
  [
    'spoilers are fine|spoilers fine|spoilers ok|spoilers okay|spoilers allowed|allow spoilers',
    'turn on spoilers|enable spoilers|i want spoilers|give me spoilers|show me spoilers|spoil it',
    'spoil me|spoil the book|spoil the ending|tell me the ending',
    'i dont mind spoilers|i do not mind spoilers|dont mind spoilers|dont mind spoiler',
    'do not mind spoilers|im rereading|i am rereading|im re reading|i am re reading',
    'im rereading this book|i am rereading this book|im rereading it|i am rereading it',
    'i read this before|ive read this before|i have read this before|i already read this',
    'ive read this book before|i have read this book before',
  ]
    .join('|')
    .split('|'),
);

const padded = (phrase: string) => ' ' + phrase + ' ';

function statement(text: string) {
  let clause = padded(text);
  for (;;) {
    const prefix = LEADING.find((phrase) => clause.startsWith(padded(phrase)));
    if (!prefix) break;
    clause = clause.slice(prefix.length + 1);
  }
  for (;;) {
    const suffix = TRAILING.find((phrase) => clause.endsWith(padded(phrase)));
    if (!suffix) break;
    clause = clause.slice(0, -suffix.length - 1);
  }
  return clause.trim();
}

/** Only complete statements grant permission. A limit anywhere in the message wins. */
export function detectSpoilerDirective(readerMessage: string): SpoilerDirective {
  let directive: SpoilerDirective = 'none';
  const message = readerMessage
    .replace(/"[^"]+"|\u201c[^\u201d]+\u201d/g, ' ')
    .toLowerCase()
    .replace(/['\u2018\u2019]/g, '');
  // Every consent phrase includes a topic. A later refusal need not repeat it.
  const hasTopic = message.split(/[^\p{Alphabetic}\p{Number}]/u).some((word) => TOPICS.has(word));
  for (const sentence of message.split(/(?<=[.!?])/)) {
    const clauses = sentence
      .split(/[,;]/)
      .map((part) =>
        part
          .split(/[^\p{Alphabetic}\p{Number}]/u)
          .filter(Boolean)
          .join(' '),
      )
      .filter(Boolean)
      .flatMap((part) => {
        const at = part.indexOf(' and ');
        if (at === -1 || !CONSENT.has(statement(part.slice(0, at)))) return [part];
        return [part.slice(0, at), part.slice(at + ' and '.length)];
      });
    const text = padded(clauses.join(' '));
    const scoped = WHOLE_BOOK.reduce((value, phrase) => value.replaceAll(padded(phrase), ' '), text);
    if (LIMITS.some((phrase) => scoped.includes(padded(phrase)))) return 'keep_safe';
    if (hasTopic && SCOPED.some((phrase) => scoped.includes(padded(phrase)))) return 'keep_safe';
    const hasConsent = clauses.some((part) => CONSENT.has(statement(part)));
    let allowed = false;
    let followed = false;
    let qualified = false;
    for (const part of clauses) {
      const clause = statement(part);
      if (CONSENT.has(clause)) allowed = true;
      else {
        // Ignore conversational lead-ins only before a complete opt-in in this sentence.
        if (!clause && !allowed && hasConsent) continue;
        if (allowed) followed = true;
        const words = part.split(' ');
        // Distinguish a quoted or conditional permission from a follow-up question.
        if (part.startsWith('if ')) {
          qualified = true;
          if (CONSENT.has(statement(part.slice(3)))) continue;
        }
        if (!allowed && words.some((word) => REPORTED.has(word))) qualified = true;
        // An aside about what the reader knows is not a request to stop.
        const aside = part.match(/^(?:i dont know|no problem)(?= |$)/);
        const request = aside ? part.slice(aside[0].length) : part;
        if (hasTopic && request.split(' ').some((word) => WITHDRAW.has(word))) return 'keep_safe';
      }
    }
    // Asking about later events alone does not grant permission.
    if (!allowed && text.includes(' happens later ')) return 'keep_safe';
    if (allowed && qualified) return 'keep_safe';
    if (allowed && (followed || !sentence.endsWith('?'))) directive = 'allow';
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
