import {
  validateSafePageCitations,
  type CompanionAccountStatus,
  type CompanionAskEvent,
  type CompanionAskRequest,
  type CompanionAudience,
  type CompanionModelInfo,
  type CompanionProviderKind,
  type DeviceAuthStartResponse,
  type DeviceAuthPollResponse,
  type ThinkingDepth,
} from '../../../../packages/core/companion-contract.ts';
import { encodeAsk } from './request.ts';

type Status = CompanionAccountStatus;
type DeviceProvider = DeviceAuthStartResponse['provider'];
export interface Connection {
  provider: Exclude<CompanionProviderKind, DeviceProvider>;
  baseUrl?: string;
  key?: string;
  modelId?: string;
  thinkingDepth?: ThinkingDepth;
}
export interface FriendGrants {
  friends: { accountId: string; displayName: string; enabled: boolean; questionCount: number }[];
}
export class CompanionHttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code = String(status), message = 'Could not complete the request.') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const account = '/api/account/companion/';
const owner = '/api/owner/companion/';
async function send(url: string, method: string, body?: string, signal?: AbortSignal) {
  const response = await fetch(url, {
    method,
    body,
    signal,
    credentials: 'same-origin',
    // Not mode: 'same-origin'. This server sends no referrers, and then WebKit withholds the origin
    // of such a request too, so the server refuses it. The addresses here are all its own.
    redirect: 'error',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
  });
  if (!response.ok) {
    let payload: { code?: string; message?: string; error?: string } | undefined;
    try {
      payload = await response.json();
    } catch {}
    throw new CompanionHttpError(response.status, payload?.code, payload?.message ?? payload?.error);
  }
  return response;
}

export async function companionJson<T>(
  url: string,
  method = 'GET',
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  return (await send(url, method, JSON.stringify(body), signal)).json();
}

export const fetchCompanionStatus = () => companionJson<Status>(account + 'status');
export const connectCompanion = (connection: Connection) =>
  companionJson<Status & { models: CompanionModelInfo[] }>(account + 'connect', 'POST', connection);
export const startDeviceSignIn = (provider: DeviceProvider) =>
  companionJson<DeviceAuthStartResponse>(account + 'device/start', 'POST', { provider });
export const pollDeviceSignIn = (sessionId: string, signal?: AbortSignal) =>
  companionJson<DeviceAuthPollResponse>(
    account + 'device/poll/' + encodeURIComponent(sessionId),
    'GET',
    undefined,
    signal,
  );
export const completeDeviceSignIn = (sessionId: string, code: string) =>
  companionJson<DeviceAuthPollResponse>(account + 'device/complete', 'POST', { sessionId, code });
export const updateCompanionModel = (choice: {
  audience: CompanionAudience;
  modelId: string;
  thinkingDepth: ThinkingDepth;
}) => companionJson<Status>(account + 'model', 'PUT', choice);
export const disconnectCompanion = () => companionJson<Status>(account + 'connection', 'DELETE');
export const listOwnerCompanionFriends = () => companionJson<FriendGrants>(owner + 'friends');
export const setOwnerFriendGrant = (accountId: string, enabled: boolean) =>
  companionJson<FriendGrants>(owner + 'friends/' + encodeURIComponent(accountId), 'PUT', { enabled });
export const setOwnerShareNewFriends = (shareWithNewFriends: boolean) =>
  companionJson<Status>(owner + 'sharing', 'PUT', { shareWithNewFriends });

type AskEvent<T extends CompanionAskEvent['type']> = Extract<CompanionAskEvent, { type: T }>;
export interface AskHandlers {
  signal?: AbortSignal;
  onScope?: (event: AskEvent<'scope'>) => void;
  onDelta?: (text: string) => void;
  onDone?: (event: AskEvent<'complete'>) => void;
  onError?: (event: AskEvent<'error'>) => void;
}

/** Handles CRLF split over reads, keep-alive comments, folded data and partial UTF-8. */
async function* events(response: Response, signal?: AbortSignal) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    let buffer = '',
      data: string[] = [];
    while (!signal?.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let end;
      while ((end = buffer.search(/[\r\n]/)) >= 0) {
        if (buffer[end] === '\r' && end === buffer.length - 1) break;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + (buffer.startsWith('\r\n', end) ? 2 : 1));
        if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        if (!line && data.length) {
          yield JSON.parse(data.join('\n')) as CompanionAskEvent;
          data = [];
        }
      }
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

/** A closed slip is silent, including when two events arrived in the same network chunk. */
export async function streamCompanionAsk(request: CompanionAskRequest, handlers: AskHandlers) {
  const { onScope, onDelta, onDone, onError } = handlers;
  const timeout = AbortSignal.timeout(120_000);
  const signal = handlers.signal ? AbortSignal.any([handlers.signal, timeout]) : timeout;
  if (signal?.aborted) return;
  try {
    const response = await send('/api/companion/ask', 'POST', encodeAsk(request), signal);
    for await (const event of events(response, signal)) {
      if (signal?.aborted) return;
      switch (event.type) {
        case 'scope':
          onScope?.(event);
          break;
        case 'delta':
          if (typeof event.text !== 'string') throw Error();
          onDelta?.(event.text);
          break;
        case 'complete':
          if (typeof event.answer !== 'string') throw Error();
          onDone?.({
            ...event,
            citedPages: validateSafePageCitations(
              event.citedPages,
              request.currentPage ?? 0,
              event.nextScope ?? (event.pastLimit ? 'spoilers_allowed' : 'through_here'),
            ),
          });
          return;
        case 'error':
          onError?.(event);
          return;
        default:
          throw Error();
      }
    }
    if (!handlers.signal?.aborted) throw Error();
  } catch (error) {
    if (handlers.signal?.aborted) return;
    if (!onError) throw error;
    if (error instanceof CompanionHttpError) {
      onError({ type: 'error', code: error.code, message: error.message });
      return;
    }
    const code = timeout.aborted
      ? 'timeout'
      : globalThis.navigator?.onLine === false
        ? 'offline'
        : error instanceof TypeError
          ? 'network'
          : error instanceof RangeError
            ? 'invalid_request'
            : 'stream';
    const message = error instanceof RangeError ? error.message : 'Could not finish the answer. Try again.';
    onError({ type: 'error', code, message });
  }
}
