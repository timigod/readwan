import { evaluateSessionEpoch, type LocalSessionSnapshot } from '../../../packages/core/access-policy.ts';
import { store, close, purge, type Account } from './storage.ts';
import { response, type Reply } from './rules.ts';
import { notice } from './ui.ts';
export let session: LocalSessionSnapshot | undefined;
export let locked = false;
export function identify(value: LocalSessionSnapshot) {
  session = value;
}
/** The server refused this one thing, or no longer has it. The reader is still welcome. */
export class Unavailable extends Error {
  readonly account?: Account;
  readonly status?: number;
  constructor(account?: Account, status?: number) {
    super();
    this.account = account;
    this.status = status;
  }
}
/** The server said no, or not now, and why, in words for the reader. */
export class Refused extends Error {
  name = 'Refused';
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}
export const GONE = 'This book is no longer available.';
const channel = new BroadcastChannel('readwan-access');
channel.onmessage = ({ data }) => {
  if (data === 'lock') {
    locked = true;
    close();
    window.dispatchEvent(new Event('locked'));
  } else if (typeof data === 'number')
    void check(data).catch((e) => {
      if (e instanceof Unavailable && document.body.classList.contains('reader')) notice(GONE);
    });
};
export async function lock() {
  if (locked) return;
  locked = true;
  localStorage.setItem('readwan-locked', '1');
  channel.postMessage('lock');
  window.dispatchEvent(new Event('locked'));
  await purge();
}
async function settle(serverStatus: number, serverAuthEpoch?: number) {
  if (session && evaluateSessionEpoch({ session, serverStatus, serverAuthEpoch }).action === 'purge-and-lock')
    await lock();
  if (locked) throw Error();
}
async function settleAccount(status: number, account?: Account) {
  const other = session && account && account.account_id !== session.userId;
  // Servers count from 1. A session saved before they reported the number has 0, which says
  // nothing about whether access changed.
  await settle(other ? 401 : status, session?.authEpoch ? account?.auth_epoch : undefined);
}
let asking: Promise<Account | undefined> | undefined;
/**
 * A missing book and a person who was shut out both read as 404. An action someone may no longer
 * take and a person who was shut out both read as 403. The account tells them apart.
 */
function askAccount() {
  return (asking ??= (async () => {
    const r = await fetch('/api/account', { cache: 'no-store', signal: AbortSignal.timeout(15000) });
    const account: Account | undefined = r.ok ? await r.json() : undefined;
    await settleAccount(r.status, account);
    return account;
  })().finally(() => (asking = undefined)));
}
export async function check(serverStatus: number) {
  if (![403, 404].includes(serverStatus)) return settle(serverStatus);
  const account = session && !locked ? await askAccount() : undefined;
  if (locked) throw Error();
  throw new Unavailable(account, serverStatus);
}
export async function request(path: string, init?: RequestInit) {
  if (locked) throw Error();
  const r = await fetch('/api/' + path, {
    ...init,
    cache: 'no-store',
    signal: init?.signal ?? AbortSignal.timeout(120000),
  });
  await (path === 'account' ? settle(r.status) : check(r.status));
  if (!r.ok) {
    const body = await r.json().catch(() => null);
    const message = body?.message ?? body?.error?.message ?? body?.error;
    throw new Refused(
      typeof message === 'string' ? message : 'The server could not complete that request.',
      r.status,
    );
  }
  return r;
}
export async function api<T = void>(
  path: string,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST',
  signal?: AbortSignal,
): Promise<T> {
  const r = await request(path, {
    method,
    signal,
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
  });
  if (r.status === 204) return undefined as T;
  const value = await r.json();
  if (path === 'account') {
    const account = value as Account;
    await settleAccount(r.status, account);
    if (document.body.dataset.offline) {
      delete document.body.dataset.offline;
      window.dispatchEvent(new Event('connected'));
    }
  }
  return value;
}
/** Fetches a file and says how much of it is here, where its size is known. */
export async function download(path: string, size: number | undefined, moved: (at: number) => void) {
  const r = await request(path);
  const whole = size || Number(r.headers.get('content-length'));
  if (!r.body || !whole) return r.blob();
  let here = 0;
  const counted = r.body.pipeThrough(
    new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
      transform(part, to) {
        here += part.byteLength;
        moved(Math.min(1, here / whole));
        to.enqueue(part);
      },
    }),
  );
  return new Response(counted, { headers: { 'Content-Type': r.headers.get('content-type') ?? '' } }).blob();
}
let syncing = Promise.resolve();
export function sync(pull = false) {
  if (locked) return Promise.resolve();
  const run = syncing.then(async () => {
    let { cursor, mutations } = await store.createSyncRequest();
    const local = mutations.filter((m) => !session || m.editionId.startsWith('local-'));
    if (local.length)
      await store.applySyncResponse({ acked: local.map((m) => m.mutationId), cursor, changes: [] });
    if (!session || !navigator.onLine || document.body.dataset.offline) return;
    mutations = mutations.filter((m) => !m.editionId.startsWith('local-'));
    if (pull) {
      const state = await api<Reply>('sync/state?since_revision=' + cursor);
      await store.applySyncResponse(response(state, cursor));
      window.dispatchEvent(new Event('synced'));
      cursor = state.revision;
    }
    for (let i = 0; i < mutations.length; i += 50) {
      const batch = mutations.slice(i, i + 50);
      const reply = await api<Reply>('sync/ops', {
        ops: batch.map((m) => ({ opId: m.mutationId, type: m.entity, editionId: m.editionId, op: m.op })),
      });
      const answer = response(reply, cursor);

      await store.applySyncResponse(answer);
      window.dispatchEvent(new Event('synced'));
      if (reply.results?.some((r) => r.status === 'rejected')) notice('A change is saved on this device. Sync will try again.');
    }
  });
  syncing = run.catch(() => {});
  return run;
}
export function send() {
  void sync().catch(() => {
    if (!locked) notice('Saved on this device. Sync will try again.');
  });
}
