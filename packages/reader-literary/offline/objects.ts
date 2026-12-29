import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { OfflineStore, PublicationRecord } from './store.ts';

/*
 * /accounts/{account}/objects/{sha256}     complete, verified, never modified
 * /accounts/{account}/partial/{sha}.{id}   being written by exactly one tab
 *
 * A file in `objects/` is only reachable once its record is in IndexedDB, so a
 * crash at any point leaves either nothing or a stray file for `cleanUp`.
 */

const VERIFY_CHUNK = 1 << 20;

export type DownloadStage = 'writing' | 'verifying' | 'placing' | 'committing';

export class IntegrityError extends Error {}

interface Scope {
  account: string;
  namespace: string;
}

const isMissing = (error: unknown) => error instanceof DOMException && error.name === 'NotFoundError';

async function accountDirectory({ account, namespace }: Scope, create: boolean): Promise<FileSystemDirectoryHandle> {
  let directory = await navigator.storage.getDirectory();
  // encoding keeps an account name from ever being a path
  for (const name of [`${namespace}accounts`, encodeURIComponent(account)]) {
    directory = await directory.getDirectoryHandle(name, { create });
  }
  return directory;
}

async function subdirectory(scope: Scope, name: 'objects' | 'partial'): Promise<FileSystemDirectoryHandle> {
  return (await accountDirectory(scope, true)).getDirectoryHandle(name, { create: true });
}

const lockName = ({ account, namespace }: Scope) => `${namespace}files:${account}`;

/** Null if this device does not have a complete copy. */
export async function getObject(scope: Scope, publication: PublicationRecord): Promise<File | null> {
  try {
    const objects = await (await accountDirectory(scope, false)).getDirectoryHandle('objects');
    const file = await (await objects.getFileHandle(publication.sha256)).getFile();
    return file.size === publication.size ? file : null;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

function hashFile(handle: FileSystemSyncAccessHandle): string {
  const hash = sha256.create();
  const buffer = new Uint8Array(VERIFY_CHUNK);
  for (let at = 0; ; ) {
    const count = handle.read(buffer, { at });
    if (count === 0) return bytesToHex(hash.digest());
    hash.update(buffer.subarray(0, count));
    at += count;
  }
}

/**
 * Worker only (`createSyncAccessHandle`). Two tabs may download the same book at
 * once: each writes its own partial file and the finished files are identical.
 */
export async function savePublication(
  store: OfflineStore,
  publication: PublicationRecord,
  source: AsyncIterable<Uint8Array<ArrayBuffer>>,
  onStage: (stage: DownloadStage) => void | Promise<void> = () => {},
): Promise<void> {
  await navigator.locks.request(lockName(store), { mode: 'shared' }, async () => {
    if (await getObject(store, publication)) {
      await store.commitPublication(publication);
      return;
    }
    const partial = await subdirectory(store, 'partial');
    const name = `${publication.sha256}.${crypto.randomUUID()}`;
    const file = await partial.getFileHandle(name, { create: true });
    try {
      const handle = await file.createSyncAccessHandle();
      try {
        await onStage('writing');
        let size = 0;
        for await (const chunk of source) {
          if (size + chunk.byteLength > publication.size) throw new IntegrityError('The file is larger than expected');
          for (let written = 0; written < chunk.byteLength; ) {
            const count = handle.write(chunk.subarray(written), { at: size + written });
            if (count === 0) throw new DOMException('No space left', 'QuotaExceededError');
            written += count;
          }
          size += chunk.byteLength;
        }
        handle.flush();
        await onStage('verifying');
        // read back what is on disk, not what was sent to it
        if (handle.getSize() !== publication.size || hashFile(handle) !== publication.sha256) {
          throw new IntegrityError('The file did not arrive intact');
        }
      } finally {
        handle.close();
      }
      await onStage('placing');
      await navigator.locks.request(`${lockName(store)}:${publication.sha256}`, async () => {
        // another tab may have finished first; replacing its file would pull it
        // out from under a reader that already has it open
        if (await getObject(store, publication)) await partial.removeEntry(name);
        else await file.move(await subdirectory(store, 'objects'), publication.sha256);
      });
    } catch (error) {
      await partial.removeEntry(name).catch(() => {});
      throw error;
    }
    await onStage('committing');
    await store.commitPublication(publication);
  });
}

/** Remove what interrupted downloads left behind. Skipped while one is running. */
export async function cleanUp(store: OfflineStore): Promise<{ partial: number; orphaned: number } | null> {
  return navigator.locks.request(lockName(store), { mode: 'exclusive', ifAvailable: true }, async (lock) => {
    if (!lock) return null;
    const known = new Set((await store.listPublications()).map((p) => p.sha256));
    const removed = { partial: 0, orphaned: 0 };
    const partial = await subdirectory(store, 'partial');
    for (const name of await listNames(partial)) {
      await partial.removeEntry(name);
      removed.partial += 1;
    }
    const objects = await subdirectory(store, 'objects');
    for (const name of await listNames(objects)) {
      if (known.has(name)) continue;
      await objects.removeEntry(name);
      removed.orphaned += 1;
    }
    return removed;
  });
}

export async function deletePublication(store: OfflineStore, editionId: string): Promise<void> {
  // forget it first: a crash in between leaves a stray file, never a broken book
  if (await store.removePublication(editionId)) await cleanUp(store);
}

async function listNames(directory: FileSystemDirectoryHandle): Promise<string[]> {
  const names: string[] = [];
  for await (const name of directory.keys()) names.push(name);
  return names;
}

export async function listFiles(scope: Scope): Promise<string[]> {
  try {
    const account = await accountDirectory(scope, false);
    const names: string[] = [];
    for (const directory of ['objects', 'partial']) {
      try {
        for (const name of await listNames(await account.getDirectoryHandle(directory))) names.push(`${directory}/${name}`);
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    return names;
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

export async function removeAccountFiles({ account, namespace }: Scope): Promise<void> {
  try {
    const accounts = await (await navigator.storage.getDirectory()).getDirectoryHandle(`${namespace}accounts`);
    await accounts.removeEntry(encodeURIComponent(account), { recursive: true });
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}
