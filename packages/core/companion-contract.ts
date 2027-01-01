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

export type TaskId = 'define_here' | 'story_so_far' | 'explain_panel' | 'read_text' | 'ask';
export type BookLocator = { sectionIndex: number; offset: number; cfi?: string } | { pageIndex: number };

export interface CompanionAskRequest {
  taskId?: TaskId;
  locator?: BookLocator;
  selectionLocator?: BookLocator;
  after?: string[];
  threadId: string;
  editionId: string;
  editionHash: string;
  format: ReadingFormat;
  direction: ReadingDirection;
  task?: CompanionTaskKind;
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
      notSettledSoFar: boolean | null;
      nextScope?: SpoilerScope;
      citations?: BookLocator[];
      partial?: boolean;
      finishReason?: string;
      suggestions: string[];
      citedPages: number[];
      usage?: { inputTokens: number; outputTokens: number };
    }
  | { type: 'error'; code: string; message: string };

export interface CompanionAccountStatus {
  webSearchAvailable?: boolean;
  canAsk: boolean;
  catalogUnavailable?: boolean;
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
  taskId?: TaskId;
  citations?: BookLocator[];
  partial?: boolean;
  finishReason?: string;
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
