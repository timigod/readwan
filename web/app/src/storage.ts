import { OfflineStore, databaseName } from '../../spikes/literary/src/offline/store.ts';
import { deleteDatabase, openDatabase, done, result } from '../../spikes/literary/src/offline/idb.ts';
import type { ReadingFormat } from '../../../packages/core/interaction-contract.ts';
import type { ServerCapabilities, PublicationManifest } from '../../../packages/core/source-adapter.ts';
import type { ProgressLocator } from '../../../packages/core/sync-contract.ts';
import type { LocalSessionSnapshot } from '../../../packages/core/access-policy.ts';
export type Book = {
  editionId: string;
  title: string;
  creator?: string;
  format: ReadingFormat;
  defaultDirection: string;
  contentHash: string;
  pageCount: number;
  hasCover?: boolean;
  cover?: string;
  file?: string;
  geometry?: { width: number; height: number; boxes?: number[][] }[];
  progress?: { resumeLocator: ProgressLocator; updatedAt: number };
  local?: boolean;
  storage?: 'opfs' | 'idb';
  manifest?: PublicationManifest;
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
};
const name = 'readwan-shelf';
let db: IDBDatabase;
export let store: OfflineStore;
const writers = new Set<Worker>();
export async function init() {
  db = await openDatabase(name, 1, (db) => db.createObjectStore('files'));
  db.onversionchange = () => db.close();
}
export async function openStore(id: string) {
  if (id !== 'local' && id !== 'demo') localStorage.setItem('readwan-user', id);
  store = await OfflineStore.open({ account: id });
}
export async function get<T>(key: string): Promise<T | undefined> {
  return result(db.transaction('files').objectStore('files').get(key));
}
export async function put(key: string, value: unknown) {
  const tx = db.transaction('files', 'readwrite');
  tx.objectStore('files').put(value, key);
  await done(tx);
}
export async function saveFile(blob: Blob, expected?: string) {
  const worker = new Worker(new URL('./files.worker.ts', import.meta.url), { type: 'module' });
  writers.add(worker);
  try {
    const saved = await new Promise<{ hash: string; storage: 'idb' | 'opfs' }>((resolve, reject) => {
      worker.onmessage = (e) => (e.data ? resolve(e.data) : reject(Error()));
      worker.onerror = reject;
      worker.postMessage({ blob, expected });
    });
    if (saved.storage === 'idb') await put(saved.hash, blob);
    return saved;
  } finally {
    writers.delete(worker);
    worker.terminate();
  }
}
export async function fileFor(book: Book): Promise<Blob> {
  if (book.storage === 'idb') return (await get<Blob>(book.contentHash))!;
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('readwan');
  return (await dir.getFileHandle(book.contentHash)).getFile();
}
export function close() {
  writers.forEach((worker) => worker.terminate());
  store?.close();
  db?.close();
}
export async function purge() {
  close();
  const user = localStorage.getItem('readwan-user');
  const registration = await navigator.serviceWorker?.getRegistration().catch(() => undefined);
  for (const worker of [registration?.active, registration?.waiting, registration?.installing])
    worker?.postMessage({ path: 'lock' });
  await registration?.unregister().catch(() => false);
  await Promise.all([
    deleteDatabase(name),
    user && deleteDatabase(databaseName(user)),
    ...['demo', 'local'].map((id) => deleteDatabase(databaseName(id))),
    (async () => {
      if (!navigator.storage?.getDirectory) return;
      try {
        await (await navigator.storage.getDirectory()).removeEntry('readwan', { recursive: true });
      } catch (e) {
        if (!(
          e instanceof DOMException &&
          ['NotFoundError', 'NotSupportedError', 'SecurityError'].includes(e.name)
        ))
          throw e;
      }
    })(),
    (async () => {
      if ('caches' in window)
        for (const key of await caches.keys()) if (key.startsWith('readwan-')) await caches.delete(key);
    })(),
  ]);
  localStorage.removeItem('readwan-user');
  localStorage.removeItem('readwan-locked');
}
