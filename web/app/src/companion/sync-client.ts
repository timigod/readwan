import { openDatabase, done, result, deleteDatabase } from '../../../spikes/literary/src/offline/idb.ts';
import { CompanionHttpError, companionJson } from './api.ts';
import {
  enqueueMargin,
  mergeMarginState,
  rebaseMargin,
  type MarginCache,
  type MarginState,
  type MarginChange,
} from './sync.ts';

const name = (account: string) => 'readwan-margin-' + encodeURIComponent(account);
const empty = (): MarginCache => ({ revision: 0, threads: [], outbox: [] });
const active = new Map<string, AbortController>();
let queue: Promise<unknown> = Promise.resolve();
/** One at a time. A plain http address has no locks, and there this page only waits for itself. */
function alone<T>(account: string, fn: () => Promise<T>): Promise<T> {
  if (navigator.locks) return navigator.locks.request(name(account), fn);
  const run = queue.then(fn);
  queue = run.catch(() => {});
  return run;
}
/** Not randomUUID, which a plain http address does not have either. */
export const newId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
type Receipt = {
  revision: number;
  results: { opId: string; status: 'applied' | 'duplicate'; head?: number }[];
};

async function access<T>(
  account: string,
  fn: (cache: MarginCache, write: (next: MarginCache) => Promise<void>) => Promise<T>,
) {
  return alone(account, async () => {
    const db = await openDatabase(name(account), 1, (db) => db.createObjectStore('margin'));
    try {
      const cache: MarginCache =
        (await result(db.transaction('margin').objectStore('margin').get('cache'))) ?? empty();
      return await fn(cache, async (next) => {
        const tx = db.transaction('margin', 'readwrite');
        tx.objectStore('margin').put(next, 'cache');
        await done(tx);
      });
    } finally {
      db.close();
    }
  });
}

export const readMargin = (account: string) => access(account, async (cache) => rebaseMargin(cache).threads);
export const queueMargin = (account: string, change: MarginChange, opId: string = newId()) =>
  access(account, async (cache, write) => {
    const next = enqueueMargin(cache, { ...change, opId });
    const { threads } = rebaseMargin(next);
    await write(next);
    return threads;
  });

/** The cursor always comes from a pull. An acknowledgement can skip other devices' revisions. */
export async function flushMargin(initial: MarginCache, signal: AbortSignal) {
  let cache = initial;
  const pull = async () => {
    const url = '/api/companion/state?since_revision=' + cache.revision;
    let cursor: string | undefined;
    do {
      const delta = await companionJson<MarginState>(
        cursor ? url + '&cursor=' + encodeURIComponent(cursor) : url,
        'GET',
        undefined,
        signal,
      );
      cache = mergeMarginState(cache, delta);
      cursor = delta.cursor;
    } while (cursor);
  };
  let conflicts = 0;
  while (cache.outbox.length) {
    // A lost receipt can leave an already accepted save in front of a new edit.
    // After conflict, settle that first identity alone before predicting the next head.
    const batch = cache.outbox.slice(0, conflicts ? 1 : 500);
    const { ops } = rebaseMargin({ ...cache, outbox: batch });
    if (ops.length) {
      try {
        const reply = await companionJson<Receipt>('/api/companion/ops', 'POST', { ops }, signal);
        if (
          !ops.every((op) =>
            reply.results.some((r) => r.opId === op.opId && ['duplicate', 'applied'].includes(r.status)),
          )
        )
          throw Error('Missing note receipt.');
      } catch (error) {
        if (!(error instanceof CompanionHttpError && error.status === 409 && conflicts++ < 2)) throw error;
        await pull();
        continue;
      }
    }
    conflicts = 0;
    cache = { ...cache, outbox: cache.outbox.slice(batch.length) };
    await pull();
  }
  if (!initial.outbox.length) await pull();
  return cache;
}

export async function syncMargin(account: string, signal?: AbortSignal) {
  try {
    return await access(account, async (cache, write) => {
      const controller = new AbortController();
      active.set(account, controller);
      try {
        const signals = [controller.signal, AbortSignal.timeout(30000)];
        if (signal) signals.push(signal);
        const stop = AbortSignal.any(signals);
        const who = await companionJson<{ account_id: string }>('/api/account', 'GET', undefined, stop);
        if (who.account_id !== account) throw new CompanionHttpError(401);
        const next = await flushMargin(cache, stop);
        stop.throwIfAborted();
        await write(next);
        return rebaseMargin(next).threads;
      } finally {
        active.delete(account);
      }
    });
  } catch (error) {
    if (error instanceof CompanionHttpError && error.status === 401) await purgeMargin(account);
    throw error;
  }
}

export function purgeMargin(account: string) {
  active.get(account)?.abort();
  return alone(account, () => deleteDatabase(name(account)));
}
