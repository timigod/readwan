import { OfflineStore, databaseName } from '../../../packages/reader-literary/offline/store.ts';
import { deleteDatabase, openDatabase, done, result } from '../../../packages/reader-literary/offline/idb.ts';
import FilesWorker from './files.worker.ts?worker&inline';
import type { Reading } from './files.worker.ts';
import { backed } from './bytes.ts';
import { purgeMargin } from './companion/sync-client.ts';
import { purgePacks } from './dictionary/state.ts';
import type { ReadingFormat } from '../../../packages/core/interaction-contract.ts';
import type { ServerCapabilities, PublicationManifest } from '../../../packages/core/source-adapter.ts';
import type { ProgressLocator } from '../../../packages/core/sync-contract.ts';
import type { LibraryStack } from './rules.ts';
import type { LocalSessionSnapshot } from '../../../packages/core/access-policy.ts';
export type Saved = { hash: string; storage: 'opfs' | 'idb' | 'memory'; temporary?: boolean };
export type Book = {
  editionId: string;
  title: string;
  /** Raw filename without extension, kept so local PDF placeholder checks match the server. */
  fileStem?: string;
  creator?: string;
  format: ReadingFormat;
  formatFamily?: import('./catalogue').Family;
  unitKind?: import('./catalogue').Span['kind'];
  defaultDirection: string;
  contentHash: string;
  pageCount: number;
  /** One-based first page for a PDF sample. Saved positions take precedence. */
  openingPage?: number;
  hasCover?: boolean;
  cover?: string;
  file?: string;
  geometry?: { width: number; height: number; boxes?: number[][] }[];
  progress?: {
    resumeLocator: ProgressLocator;
    furthestLocator?: ProgressLocator;
    completed: boolean;
    updatedAt: number;
  };
  local?: boolean;
  workId?: string | null;
  workKey?: string | null;
  series?: string | null;
  seriesId?: string | null;
  seriesTitle?: string | null;
  seriesOrdinal?: number | null;
  /** What this part of its series is called: Vol. 3. */
  unitLabel?: string | null;
  /** The part after this one that is here. The server says null when there is none. */
  nextEditionId?: string | null;
  nextTitle?: string | null;
  /** The part after this one when it is out but not here. The server takes it back as a request. */
  nextUnowned?: NextUnowned | null;
  /** Goes up whenever the cover changes. */
  coverRevision?: number;
  /** Goes up whenever anything about the book changes. */
  manifestRevision?: number;
  qualityTier?: string | null;
  language?: string | null;
  byteLength?: number;
  addedAt?: number;
  /** Kept off this person's shelf by their own choice. */
  hidden?: boolean;
  /** How many pages the reader counted in a book of flowing text, on this device. */
  bookPages?: number;
  bookPage?: number;
  bookPageAt?: string;
  /** Whether its file was read for a title and a cover. Not there on what was added before that. */
  described?: boolean;
  /** `memory` lasts until the page closes and is never written down as saved. */
  storage?: Saved['storage'];
  manifest?: PublicationManifest;
};
export type NextUnowned = {
  workKey: string;
  workId: string;
  unitKind: 'volume' | 'issue' | 'chapter';
  number: number;
  label: string;
};
export type Account = {
  account_id: string;
  device_id: string | null;
  display_name: string;
  role: 'owner' | 'admin' | 'friend';
  auth_epoch?: number;
};
export type Snapshot = {
  session: LocalSessionSnapshot;
  account: Account;
  caps: ServerCapabilities;
  items: Book[];
  stacks?: LibraryStack[];
  hiddenCount?: number;
};
/** What a file of pictures is when nothing in it says so. Each person's own choice, on this device. */
export const usualFormat = {
  get: () => (localStorage.getItem('readwan-comic-files') === 'manga' ? 'manga' : 'comic'),
  set: (value: string) => localStorage.setItem('readwan-comic-files', value),
} as const;
const name = 'readwan-shelf';
let db: IDBDatabase;
export let store: OfflineStore;
const writers = new Set<Worker>();
const memory = new Map<string, Blob>();
let closed = false;
export async function init() {
  closed = false;
  db = await openDatabase(name, 1, (db) => db.createObjectStore('files'));
  db.onversionchange = () => db.close();
}
export async function openStore(id: string) {
  if (id !== 'local' && id !== 'demo') localStorage.setItem('readwan-user', id);
  store = await OfflineStore.open({ account: id });
  if (localStorage.getItem('readwan-files')) filesReader();
}

const pendingPrefix = 'readwan-pending:';
const pendingKey = (edition: string) => pendingPrefix + JSON.stringify([store.account, edition]);
type Pending = {
  locator: ProgressLocator;
  epoch: number;
  updatedAt: number;
  completed: boolean;
  kind?: 'restart' | 'explicit_resume';
};

function readPending(raw: string): Pending | undefined {
  try {
    const move = JSON.parse(raw) as Pending;
    const { locator, completed, kind, updatedAt } = move;
    if (
      typeof locator.canonical === 'string' &&
      Number.isFinite(locator.fraction) &&
      locator.fraction >= 0 &&
      locator.fraction <= 1 &&
      Number.isSafeInteger(updatedAt) &&
      typeof completed === 'boolean' &&
      (kind === undefined || kind === 'explicit_resume' || kind === 'restart')
    ) return move;
  } catch {
    // A damaged snapshot must never prevent opening the book.
  }
}

// A page can disappear before an IndexedDB transaction even starts. Keep just the
// unsaved move here. The offline store still owns ordering, completion and sync.
export async function readingProgress({ editionId: id, progress: remote }: Book) {
  const accountStore = store;
  const key = pendingKey(id);
  const time = 'time:' + id;
  let saved = await accountStore.getProgress(id);
  let epoch = saved?.epoch ?? 1;
  function clear(raw: string) {
    try {
      // Another turn may have arrived while this write was in flight.
      if (localStorage.getItem(key) === raw) localStorage.removeItem(key);
    } catch {}
  }
  async function commit(move: Pending) {
    const { locator, completed, kind, updatedAt } = move;
    const change = await accountStore.recordProgress(id, locator, { kind, completed });
    if (change.entity === 'progress') epoch = change.op.epoch;
    clear(JSON.stringify(move));
    await put(time, updatedAt);
  }

  let raw: string | null = null;
  try {
    raw = localStorage.getItem(key);
  } catch {}
  if (raw) {
    const pending = readPending(raw);
    // A negative shelf time means the user marked this book unread.
    const last = Math.max(Math.abs((await get<number>(time)) ?? 0), remote?.updatedAt ?? 0);
    if (pending && pending.epoch === epoch && pending.updatedAt > last) {
      // A transaction can commit just before unload, without its callback running.
      const { locator, kind, completed } = pending;
      if (
        kind === 'restart' ||
        locator.canonical !== saved?.resumeLocator.canonical ||
        locator.fraction !== saved.resumeLocator.fraction ||
        (completed && !saved.completed)
      ) {
        await commit(pending);
        saved = await accountStore.getProgress(id);
      }
    }
    clear(raw);
  }

  function stage(here: ProgressLocator, completed: boolean, kind?: Pending['kind']) {
    const locator = { canonical: here.canonical, fraction: here.fraction };
    const move = { locator, completed: completed && here.fraction >= 1, kind, epoch, updatedAt: Date.now() };
    try {
      localStorage.setItem(key, JSON.stringify(move));
    } catch {
      // Storage quota or private mode. IndexedDB may still work.
    }
    return move;
  }
  return { progress: saved ?? remote, stage, commit };
}

export async function get<T>(key: string): Promise<T | undefined> {
  return result(db.transaction('files').objectStore('files').get(key));
}
export async function put(key: string, value: unknown) {
  const tx = db.transaction('files', 'readwrite');
  tx.objectStore('files').put(value, key);
  await done(tx);
}
export async function drop(key: string) {
  const tx = db.transaction('files', 'readwrite');
  tx.objectStore('files').delete(key);
  await done(tx);
}
/** WebKit's private windows keep bytes in the database but refuse a Blob. */
export async function putBlob(key: string, blob: Blob) {
  try {
    await put(key, blob);
  } catch {
    await put(key, { bytes: await blob.arrayBuffer(), type: blob.type });
  }
}
export async function getBlob(key: string) {
  const value = await get<Blob | { bytes: ArrayBuffer; type: string }>(key);
  if (!value || value instanceof Blob) return value;
  let bytes: Promise<ArrayBuffer> | undefined;
  return backed(new Blob([value.bytes], { type: value.type }), async (start, end) => {
    bytes ??= get<{ bytes: ArrayBuffer }>(key).then((again) => again!.bytes);
    return (await bytes).slice(start, end);
  });
}
/** A cover is kept under the book and the revision it was sent with. */
export const coverKey = ({ editionId, coverRevision }: Pick<Book, 'editionId' | 'coverRevision'>) =>
  'cover:' + editionId + (coverRevision ? '@' + coverRevision : '');
/** Every cover kept for a book, whatever its revision. */
export async function coversOf(editionId: string) {
  const base = 'cover:' + editionId;
  const keys = await result(
    db
      .transaction('files')
      .objectStore('files')
      .getAllKeys(IDBKeyRange.bound(base, base + '@\uffff')),
  );
  return (keys as string[]).filter((key) => key === base || key.startsWith(base + '@'));
}
let reader: Worker | undefined;
/**
 * Reads kept files without a Blob. A disconnected browser may refuse to start a worker, so it runs
 * from the moment there is a file to read.
 */
function filesReader() {
  if (!reader) {
    const worker = (reader = new FilesWorker());
    worker.addEventListener('error', () => {
      worker.terminate();
      if (reader === worker) reader = undefined;
    });
  }
  return reader;
}
function readKept(reading: Reading) {
  const worker = filesReader(),
    { port1, port2 } = new MessageChannel(),
    settled = new AbortController();
  return new Promise<ArrayBuffer>((resolve, reject) => {
    port1.onmessage = ({ data }) => (data ? resolve(data) : reject(Error()));
    worker.addEventListener('error', reject, { signal: settled.signal });
    worker.postMessage({ reading, port: port2 }, [port2]);
  }).finally(() => {
    settled.abort();
    port1.close();
  });
}
export async function saveFile(blob: Blob, expected?: string): Promise<Saved> {
  const worker = new FilesWorker();
  writers.add(worker);
  try {
    const saved = await new Promise<Saved>((resolve, reject) => {
      worker.onmessage = (e) => (e.data ? resolve(e.data) : reject(Error()));
      worker.onerror = reject;
      worker.postMessage({ blob, expected });
    });
    if (saved.storage === 'opfs') {
      localStorage.setItem('readwan-files', '1');
      filesReader();
    } else
      try {
        await putBlob(saved.hash, blob);
      } catch (e) {
        if (closed) throw e;
        memory.set(saved.hash, blob);
        saved.storage = 'memory';
      }
    return saved;
  } finally {
    writers.delete(worker);
    worker.terminate();
  }
}
export async function fileFor(book: Book): Promise<Blob> {
  if (book.storage === 'memory') return memory.get(book.contentHash)!;
  if (book.storage === 'idb') return (await getBlob(book.contentHash))!;
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('readwan');
  const hash = book.contentHash,
    file = await (await dir.getFileHandle(hash)).getFile();
  return backed(file, (start, end) => readKept({ hash, start, end }));
}
/** Not there, or in a private window, which cannot open its files at all and so has none. */
const absent = (e: unknown) =>
  !localStorage.getItem('readwan-files') ||
  (e instanceof DOMException && ['NotFoundError', 'NotSupportedError', 'SecurityError'].includes(e.name));
/**
 * Deletes the file of a book. The same file can be two books, one opened from this device and one
 * saved from the library, and then it stays for the other. `rest` is every other book on the shelf.
 */
export async function removeFile({ editionId, contentHash: hash }: Book, rest: Book[]) {
  localStorage.removeItem(pendingKey(editionId));
  const files = db.transaction('files').objectStore('files');
  const range = IDBKeyRange.bound('saved:', 'saved;', false, true);
  const [keys, saved] = await Promise.all([result(files.getAllKeys(range)), result(files.getAll(range))]);
  const shared = keys.some((key, i) => {
    if (key === 'saved:' + editionId) return false;
    const other = saved[i].contentHash ?? rest.find((b) => key === 'saved:' + b.editionId)?.contentHash;
    // Saved before the file was written down with it, and not on this shelf. It may be this one.
    return !other || other === hash;
  });
  if (shared || rest.some((b) => b.storage && b.contentHash === hash)) return;
  try {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('readwan');
    await dir.removeEntry(hash);
  } catch (e) {
    if (!absent(e)) throw e;
  }
  await drop(hash);
  memory.delete(hash);
}
export function close() {
  closed = true;
  memory.clear();
  writers.forEach((worker) => worker.terminate());
  reader?.terminate();
  reader = undefined;
  store?.close();
  db?.close();
}
export async function purge() {
  close();
  for (const key of Object.keys(localStorage)) if (key.startsWith(pendingPrefix)) localStorage.removeItem(key);
  const user = localStorage.getItem('readwan-user');
  const registration = await navigator.serviceWorker?.getRegistration().catch(() => undefined);
  for (const worker of [registration?.active, registration?.waiting, registration?.installing])
    worker?.postMessage({ path: 'lock' });
  await registration?.unregister().catch(() => false);
  await Promise.all([
    deleteDatabase(name),
    ...[user, 'demo', 'local'].flatMap((id) =>
      id
        ? [
            deleteDatabase(databaseName(id)),
            purgeMargin(id),
            // Without locks, on a plain http address, no words were ever kept.
            ...(navigator.locks ? [purgePacks(id)] : []),
          ]
        : [],
    ),
    (async () => {
      if (!navigator.storage?.getDirectory) return;
      try {
        await (await navigator.storage.getDirectory()).removeEntry('readwan', { recursive: true });
      } catch (e) {
        if (!absent(e)) throw e;
      }
    })(),
    (async () => {
      if ('caches' in window)
        for (const key of await caches.keys()) if (key.startsWith('readwan-')) await caches.delete(key);
    })(),
  ]);
  localStorage.removeItem('readwan-user');
  localStorage.removeItem('readwan-files');
  localStorage.removeItem('readwan-locked');
}
