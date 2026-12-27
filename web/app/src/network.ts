import { evaluateSessionEpoch, type LocalSessionSnapshot } from '../../../packages/core/access-policy.ts';
import { store, close, purge, type Account } from './storage';
import { response, type Reply } from './rules';
import { notice } from './ui';
export let session: LocalSessionSnapshot | undefined;
export let locked = false;
export function identify(value: LocalSessionSnapshot) {
  session = value;
}
const channel = new BroadcastChannel('readwan-access');
channel.onmessage = ({ data }) => {
  if (data === 'lock') {
    locked = true;
    close();
    window.dispatchEvent(new Event('locked'));
  } else if (typeof data === 'number') void check(data).catch(() => {});
};
export async function lock() {
  if (locked) return;
  locked = true;
  localStorage.setItem('readwan-locked', '1');
  channel.postMessage('lock');
  window.dispatchEvent(new Event('locked'));
  await purge();
}
export async function check(serverStatus: number, serverAuthEpoch?: number) {
  if (session && evaluateSessionEpoch({ session, serverStatus, serverAuthEpoch }).action === 'purge-and-lock')
    await lock();
  if (locked) throw Error();
}
export async function request(path: string, init?: RequestInit) {
  if (locked) throw Error();
  const r = await fetch('/api/' + path, { ...init, cache: 'no-store' });
  await check(r.status);
  if (!r.ok) throw Error();
  return r;
}
export async function api<T = void>(
  path: string,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST',
): Promise<T> {
  const r = await request(path, {
    method,
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
  });
  if (r.status === 204) return undefined as T;
  const value = await r.json();
  if (path === 'account') {
    const account = value as Account;
    await check(session && account.account_id !== session.userId ? 401 : r.status, account.auth_epoch);
    if (document.body.dataset.offline) {
      delete document.body.dataset.offline;
      window.dispatchEvent(new Event('connected'));
    }
  }
  return value;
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
      cursor = state.revision;
    }
    for (let i = 0; i < mutations.length; i += 50) {
      const batch = mutations.slice(i, i + 50);
      const reply = await api<Reply>('sync/ops', {
        ops: batch.map((m) => ({ opId: m.mutationId, type: m.entity, editionId: m.editionId, op: m.op })),
      });
      const answer = response(reply, cursor);

      await store.applySyncResponse(answer);
      if (reply.results?.some((r) => r.status === 'rejected')) notice('A change could not be synced.');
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
