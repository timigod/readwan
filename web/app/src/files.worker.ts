import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
const chunk = 1024 * 1024;
async function digest(blob: Blob) {
  const hash = sha256.create();
  for (let i = 0; i < blob.size; i += chunk)
    hash.update(new Uint8Array(await blob.slice(i, i + chunk).arrayBuffer()));
  return bytesToHex(hash.digest());
}
async function write(file: FileSystemFileHandle, blob: Blob, hash: string) {
  const handle = await file.createSyncAccessHandle();
  try {
    handle.truncate(0);
    for (let i = 0; i < blob.size; i += chunk) {
      const bytes = new Uint8Array(await blob.slice(i, i + chunk).arrayBuffer());
      for (let at = 0; at < bytes.length;) {
        const n = handle.write(bytes.subarray(at), { at: i + at });
        if (!n) throw Error();
        at += n;
      }
    }
    handle.flush();
    const check = sha256.create(),
      buffer = new Uint8Array(chunk);
    for (let i = 0; i < blob.size;) {
      const n = handle.read(buffer, { at: i });
      if (!n) throw Error();
      check.update(buffer.subarray(0, n));
      i += n;
    }
    if (handle.getSize() !== blob.size || bytesToHex(check.digest()) !== hash) throw Error();
  } finally {
    handle.close();
  }
}
async function keep(directory: FileSystemDirectoryHandle, blob: Blob, hash: string) {
  const name = crypto.randomUUID();
  const temp = await directory.getFileHandle(name, { create: true });
  try {
    await write(temp, blob, hash);
    // A pre-existing verified object may already be open in a different tab.
    try {
      if ((await digest(await (await directory.getFileHandle(hash)).getFile())) === hash) return;
    } catch {}
    try {
      await temp.move!(directory, hash);
      return;
    } catch {
      // Not every browser can move a file. Write a second copy under its own name.
    }
    try {
      await write(await directory.getFileHandle(hash, { create: true }), blob, hash);
    } catch (e) {
      // Half a file would hold on to the space the next attempt needs.
      await directory.removeEntry(hash).catch(() => {});
      throw e;
    }
  } finally {
    await directory.removeEntry(name).catch(() => {});
  }
}
async function save(blob: Blob, expected?: string) {
  const hash = await digest(blob);
  if (!blob.size || (expected && expected !== hash)) throw Error();
  let directory: FileSystemDirectoryHandle | undefined;
  try {
    directory = await (
      await navigator.storage.getDirectory()
    ).getDirectoryHandle('readwan', { create: true });
    await keep(directory, blob, hash);
    return { hash, storage: 'opfs' };
  } catch (e) {
    // Whatever went wrong with files, the database may still take it. A browser that has files and
    // refuses to open them at all is in a private window.
    return { hash, storage: 'idb', temporary: !directory && e instanceof DOMException };
  }
}
// One at a time, because an open handle keeps everyone else out of its file.
let reading: Promise<void> = Promise.resolve();
async function read({ hash, start, end }: Reading) {
  const directory = await (await navigator.storage.getDirectory()).getDirectoryHandle('readwan');
  const handle = await (await directory.getFileHandle(hash)).createSyncAccessHandle();
  try {
    const bytes = new Uint8Array(end - start);
    for (let at = 0; at < bytes.length;) {
      const n = handle.read(bytes.subarray(at), { at: start + at });
      if (!n) throw Error();
      at += n;
    }
    return bytes.buffer;
  } finally {
    handle.close();
  }
}
export type Reading = { hash: string; start: number; end: number };
self.onmessage = async ({ data }) => {
  if (data.reading) {
    const answer = reading.then(() => read(data.reading)).catch(() => null);
    reading = answer.then(() => {});
    const bytes = await answer;
    data.port.postMessage(bytes, bytes ? [bytes] : []);
    return;
  }
  try {
    postMessage(await save(data.blob, data.expected));
  } catch {
    postMessage(null);
  }
};
