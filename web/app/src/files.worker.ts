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
async function save(blob: Blob, expected?: string) {
  const hash = await digest(blob);
  if (!blob.size || (expected && expected !== hash)) throw Error();
  let directory: FileSystemDirectoryHandle;
  try {
    directory = await (
      await navigator.storage.getDirectory()
    ).getDirectoryHandle('readwan', { create: true });
  } catch {
    return { hash, storage: 'idb' };
  }
  const name = crypto.randomUUID();
  const temp = await directory.getFileHandle(name, { create: true });
  try {
    if (!temp.createSyncAccessHandle) return { hash, storage: 'idb' };
    try {
      await write(temp, blob, hash);
    } catch (e) {
      if (e instanceof DOMException && ['NotSupportedError', 'SecurityError'].includes(e.name))
        return { hash, storage: 'idb' };
      throw e;
    }
    // A pre-existing verified object may already be open in a different tab.
    try {
      if ((await digest(await (await directory.getFileHandle(hash)).getFile())) === hash)
        return { hash, storage: 'opfs' };
    } catch {}
    if (temp.move) {
      try {
        await temp.move(directory, hash);
        return { hash, storage: 'opfs' };
      } catch (e) {
        if (!(e instanceof DOMException && e.name === 'NotSupportedError')) throw e;
      }
    }
    await write(await directory.getFileHandle(hash, { create: true }), blob, hash);
    return { hash, storage: 'opfs' };
  } finally {
    await directory.removeEntry(name).catch(() => {});
  }
}
self.onmessage = async ({ data }) => {
  try {
    postMessage(await save(data.blob, data.expected));
  } catch {
    postMessage(null);
  }
};
