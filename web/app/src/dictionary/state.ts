import { openDatabase, result, deleteDatabase } from '../../../../packages/reader-literary/offline/idb.ts';
import type { Lexicon } from './starter-lexicon.ts';

export const UNAVAILABLE = 'Connect once to save the dictionary on this device.';
export const NOT_FOUND = 'Not in the dictionary.';

export const name = (account: string) => 'readwan-words-' + encodeURIComponent(account);
export const dbFor = (account: string) =>
  openDatabase(name(account), 1, (db) => db.createObjectStore('packs'));

// Readers hold this reference across a replacement or revocation. Release the old bytes at once.
export class LivePack implements Lexicon {
  words?: Lexicon;
  get size() {
    return this.words?.size ?? 0;
  }
  get(word: string) {
    return this.words?.get(word);
  }
}

export const loaded = new Map<string, Map<string, LivePack>>();
const lifetimes = new Map<string, AbortController>();

// A queued install or a still-open reader must not bring back a revoked account's files.
export function packSignal(account: string) {
  const active = lifetimes.get(account) ?? new AbortController();
  lifetimes.set(account, active);
  return active.signal;
}

export function purgePacks(account: string) {
  lifetimes.get(account)?.abort();
  lifetimes.delete(account);
  return navigator.locks.request(name(account), async () => {
    loaded.get(account)?.forEach((pack) => (pack.words = undefined));
    loaded.delete(account);
    // A private WebKit window can refuse even the request for the root directory.
    // Probe it only when this account has actually published a file.
    const db = await dbFor(account);
    let files;
    try {
      files = await result(db.transaction('packs').objectStore('packs').get(['opfs']));
    } finally {
      db.close();
    }
    if (!files) return deleteDatabase(name(account));
    try {
      await (await navigator.storage.getDirectory()).removeEntry(name(account), { recursive: true });
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
    }
    await deleteDatabase(name(account));
  });
}
