import { done, result } from '../../../../packages/reader-literary/offline/idb.ts';
import { dbFor, LivePack, loaded, name, packSignal } from './state.ts';
import { WordNet } from './wordnet.ts';
import manifest from './en-wordnet-3.0.manifest.json' with { type: 'json' };
import { lemmatize, normalizeWord } from './lemmatize.ts';
import type { Entry, Lexicon } from './starter-lexicon.ts';

export { purgePacks } from './state.ts';

type Index = { hash: string } & ({ file: string } | { bytes: ArrayBuffer });
type Stored = Index | { hash: string; header: ArrayBuffer; file?: string };
const directory = async (account: string) =>
  (await navigator.storage.getDirectory()).getDirectoryHandle(name(account), { create: true });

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
  const handle = await dir.getFileHandle(file);
  return (await handle.getFile()).arrayBuffer();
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

async function discard(account: string, index?: Stored) {
  if (index && 'file' in index && index.file) {
    try {
      await (await directory(account)).removeEntry(index.file);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
    }
  }
}

function remember(account: string, language: string, words?: Lexicon) {
  const packs = loaded.get(account) ?? new Map<string, LivePack>();
  const pack = packs.get(language) ?? new LivePack();
  pack.words = words;
  if (words) packs.set(language, pack);
  else packs.delete(language);
  if (packs.size) loaded.set(account, packs);
  else loaded.delete(account);
  return pack;
}

/** Publish an immutable file name or the complete byte array in a single transaction. */
async function publish(account: string, language: string, next?: Index, words?: Lexicon) {
  let db: IDBDatabase | undefined;
  let previous: Stored | undefined;
  try {
    db = await dbFor(account);
    const tx = db.transaction('packs', 'readwrite');
    const store = tx.objectStore('packs');
    const old = store.get(language);
    if (next && 'file' in next) store.put(true, ['opfs']);
    store.delete(IDBKeyRange.bound([language, 0], [language, Infinity]));
    if (next && words instanceof WordNet) {
      const file = 'file' in next ? next.file : undefined;
      // Keep the table small in either store. Private WebKit accepts ArrayBuffers, never Blobs.
      store.put({ hash: next.hash, file, header: words.header }, language);
      if (!file) for (const page of words.pages) store.put(page.data!.slice().buffer, [language, page.start]);
    } else if (next) store.put(next, language);
    else store.delete(language);
    await done(tx);
    previous = old.result;
  } catch (error) {
    await discard(account, next);
    throw error;
  } finally {
    db?.close();
  }
  const pack = remember(account, language, words);
  await discard(account, previous);
  return pack;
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

// No selection, book information, credentials or referrer ever leaves the reader.
async function fetchBytes(url: string, signal = AbortSignal.timeout(120000)) {
  const response = await fetch(url, {
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal,
    cache: 'no-store',
  });
  if (!response.ok) throw Error('Could not download the dictionary.');
  const bytes = await response.arrayBuffer();
  signal.throwIfAborted();
  return bytes;
}

export async function downloadPack(
  account: string,
  language: string,
  url: string,
  sha256: string,
  signal?: AbortSignal,
) {
  return navigator.locks.request(name(account), async () =>
    install(account, language, await fetchBytes(url, signal), sha256),
  );
}

// A cold selection reads only its lemma ranges. An explicit load without a query reads all pages.
async function readPack(account: string, language: string, query?: string) {
  const db = await dbFor(account);
  try {
    const index: Stored | undefined = await result(
      db.transaction('packs').objectStore('packs').get(language),
    );
    if (!index) return;
    if (!('header' in index)) {
      const bytes = 'bytes' in index ? index.bytes : await readFile(await directory(account), index.file);
      await verify(bytes, index.hash);
      return remember(account, language, decode(bytes));
    }
    if (index.hash !== manifest.unpackedSha256) return;
    await verify(index.header, manifest.headerSha256);
    const held = loaded.get(account)?.get(language)?.words;
    const words = held instanceof WordNet ? held : new WordNet(index.header);
    const pages = query ? new Set(lemmatize(query).map((word) => words.page(word))) : words.pages;
    const handle = index.file && (await (await directory(account)).getFileHandle(index.file));
    const file = handle && (await handle.getFile());
    const store = file ? undefined : db.transaction('packs').objectStore('packs');
    await Promise.all(
      Array.from(pages, async (page) => {
        if (page.data) return;
        const bytes: ArrayBuffer = file
          ? await file.slice(manifest.headerBytes + page.start, manifest.headerBytes + page.end).arrayBuffer()
          : await result(store!.get([language, page.start]));
        await verify(bytes, page.hash);
        page.data = new Uint8Array(bytes);
      }),
    );
    return remember(account, language, words);
  } finally {
    db.close();
  }
}

export function loadPack(account: string, language: string): Promise<Lexicon | undefined> {
  return navigator.locks.request(name(account), () => readPack(account, language));
}

export function ready(pack: LivePack, query?: string) {
  const words = pack.words;
  if (!(words instanceof WordNet)) return !!words;
  return query
    ? lemmatize(query).every((word) => words.page(word).data)
    : words.pages.every((page) => page.data);
}

// Some static hosts label the .gz file with Content-Encoding: gzip. In that case fetch
// has already decompressed it. Both paths must match the pinned unpacked digest.
async function unpack(download: ArrayBuffer) {
  let bytes = download;
  if (download.byteLength !== manifest.unpackedBytes) {
    await verify(download, manifest.sha256);
    const stream = new Response(download).body!.pipeThrough(new DecompressionStream('gzip'));
    bytes = await new Response(stream).arrayBuffer();
  }
  await verify(bytes, manifest.unpackedSha256);
  return bytes;
}

/** One install per account, including simultaneous readers in other tabs. */
export function ensureEnglishPack(account: string, query?: string): Promise<LivePack> {
  const active = packSignal(account);
  return navigator.locks.request(name(account), { signal: active }, async () => {
    const current = loaded.get(account)?.get('en');
    if (current && ready(current, query)) return current;
    const existing = await readPack(account, 'en', query).catch(() => undefined);
    if (existing) return existing;
    if (!navigator.onLine) throw Error('Dictionary unavailable offline.');
    const signal = AbortSignal.any([active, AbortSignal.timeout(30000)]);
    const bytes = await unpack(await fetchBytes('/assets/dictionaries/' + manifest.file, signal));
    signal.throwIfAborted();
    const next = await stage(account, bytes, manifest.unpackedSha256);
    return publish(account, 'en', next, new WordNet(bytes));
  });
}

export function removePack(account: string, language: string) {
  return navigator.locks.request(name(account), async () => {
    await publish(account, language);
  });
}
