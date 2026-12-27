import { openDatabase, done, result, deleteDatabase } from '../../../spikes/literary/src/offline/idb.ts';
import { normalizeWord } from './lemmatize.ts';
import type { Entry, Lexicon } from './starter-lexicon.ts';

type Index = { hash: string } & ({ file: string } | { bytes: ArrayBuffer });
const name = (account: string) => 'readwan-words-' + encodeURIComponent(account);
const directory = async (account: string) =>
  (await navigator.storage.getDirectory()).getDirectoryHandle(name(account), { create: true });
const dbFor = (account: string) => openDatabase(name(account), 1, (db) => db.createObjectStore('packs'));

async function verify(bytes: ArrayBuffer, hash: string) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hex = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
  if (hex !== hash.toLowerCase()) throw Error('The dictionary did not download correctly.');
}

/** UTF-8 JSON keyed by headword. Copy only dictionary fields from a validated download. */
function decode(bytes: ArrayBuffer): Map<string, Entry> {
  const raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const words = new Map<string, Entry>();
  for (const [key, entry] of Object.entries<Entry>(raw)) {
    const word = normalizeWord(key);
    const { partOfSpeech, senses } = entry;
    if (
      !word ||
      typeof partOfSpeech !== 'string' ||
      !Array.isArray(senses) ||
      !senses.length ||
      words.has(word)
    )
      throw Error('Invalid dictionary entry.');
    words.set(word, {
      partOfSpeech,
      senses: senses.map(({ definition, usage }) => {
        if (typeof definition !== 'string' || typeof usage !== 'string') throw Error('Invalid meaning.');
        return { definition, usage };
      }),
    });
  }
  if (!words.size) throw Error('Empty dictionary.');
  return words;
}

async function readFile(dir: FileSystemDirectoryHandle, file: string) {
  return (await (await dir.getFileHandle(file)).getFile()).arrayBuffer();
}

async function stage(account: string, bytes: ArrayBuffer, hash: string): Promise<Index> {
  const file = crypto.randomUUID();
  let dir;
  try {
    dir = await directory(account);
    const output = await (await dir.getFileHandle(file, { create: true })).createWritable();
    try {
      await output.write(bytes);
      await output.close();
    } catch (error) {
      await output.abort().catch(() => {});
      throw error;
    }
    await verify(await readFile(dir, file), hash);
    return { file, hash };
  } catch {
    await dir?.removeEntry(file).catch(() => {});
    // Private windows may only accept structured-cloned bytes.
    return { bytes, hash };
  }
}

async function discard(account: string, index?: Index) {
  if (index && 'file' in index) {
    try {
      await (await directory(account)).removeEntry(index.file);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
    }
  }
}

const loaded = new Map<string, Map<string, Map<string, Entry>>>();
function remember(account: string, language: string, words?: Map<string, Entry>) {
  const packs = loaded.get(account) ?? new Map<string, Map<string, Entry>>();
  const previous = packs.get(language);
  // Open readers keep a reference. Replace the contents together on upgrade or removal.
  if (previous) {
    previous.clear();
    if (words) for (const [word, entry] of words) previous.set(word, entry);
  }
  if (words) packs.set(language, previous ?? words);
  else packs.delete(language);
  loaded.set(account, packs);
  return packs.get(language);
}

/** Publish an immutable file name or the complete byte array in a single transaction. */
async function publish(account: string, language: string, next?: Index, words?: Map<string, Entry>) {
  let db: IDBDatabase | undefined;
  let previous: Index | undefined;
  try {
    db = await dbFor(account);
    const tx = db.transaction('packs', 'readwrite');
    const store = tx.objectStore('packs');
    const old = store.get(language);
    if (next && 'file' in next) store.put(true, ['opfs']);
    if (next) store.put(next, language);
    else store.delete(language);
    await done(tx);
    previous = old.result;
  } catch (error) {
    await discard(account, next);
    throw error;
  } finally {
    db?.close();
  }
  remember(account, language, words);
  await discard(account, previous);
}

async function install(account: string, language: string, bytes: ArrayBuffer, hash: string) {
  await verify(bytes, hash);
  const words = decode(bytes);
  const next = await stage(account, bytes, hash);
  await publish(account, language, next, words);
  return 'file' in next ? 'opfs' : 'idb';
}

export function installPack(account: string, language: string, bytes: ArrayBuffer, sha256: string) {
  const snapshot = bytes.slice(0);
  return navigator.locks.request(name(account), () => install(account, language, snapshot, sha256));
}

/** A deliberate download is the only network entry point. No book or selection is sent. */
export async function downloadPack(
  account: string,
  language: string,
  url: string,
  sha256: string,
  signal?: AbortSignal,
) {
  return navigator.locks.request(name(account), async () => {
    const response = await fetch(url, {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: signal ?? AbortSignal.timeout(120000),
      cache: 'no-store',
    });
    if (!response.ok) throw Error('Could not download the dictionary.');
    const bytes = await response.arrayBuffer();
    signal?.throwIfAborted();
    return install(account, language, bytes, sha256);
  });
}

export function loadPack(account: string, language: string): Promise<Lexicon | undefined> {
  return navigator.locks.request(name(account), async () => {
    const db = await dbFor(account);
    try {
      const index: Index | undefined = await result(
        db.transaction('packs').objectStore('packs').get(language),
      );
      if (!index) return undefined;
      const bytes = 'bytes' in index ? index.bytes : await readFile(await directory(account), index.file);
      await verify(bytes, index.hash);
      const words = decode(bytes);
      return remember(account, language, words);
    } finally {
      db.close();
    }
  });
}

export function removePack(account: string, language: string) {
  return navigator.locks.request(name(account), () => publish(account, language));
}

export function purgePacks(account: string) {
  return navigator.locks.request(name(account), async () => {
    loaded.get(account)?.forEach((words) => words.clear());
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
