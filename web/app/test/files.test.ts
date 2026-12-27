import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// Run the worker entry against controlled file handles to exercise the two
// browser feature gaps independently of the installed browser versions.
test('worker uses directory and name for moves, verifies overwrites, rejects corruption and falls back without handles', async () => {
  const files = new Map<string, Uint8Array>();
  let handles = true,
    corrupt = false,
    movable = false,
    moves = 0;
  const dir = {
    async getDirectoryHandle() {
      return dir;
    },
    async removeEntry(name: string) {
      files.delete(name);
    },
    async getFileHandle(name: string, { create = false } = {}) {
      if (!files.has(name)) {
        if (!create) throw new DOMException('Missing', 'NotFoundError');
        files.set(name, new Uint8Array());
      }
      return {
        move: movable
          ? async (target: unknown, key: string) => {
              assert.equal(target, dir);
              assert.equal(key, hash);
              files.set(key, files.get(name)!);
              files.delete(name);
              moves++;
            }
          : undefined,
        getFile: async () => new Blob([new Uint8Array(files.get(name)!)]),
        createSyncAccessHandle: handles
          ? async () => ({
              truncate() {
                files.set(name, new Uint8Array());
              },
              write(chunk: Uint8Array, { at }: { at: number }) {
                const size = Math.min(chunk.length, 400000);
                const buf = new Uint8Array(at + size);
                buf.set(files.get(name)!);
                buf.set(chunk.subarray(0, size), at);
                files.set(name, buf);
                return size;
              },
              read(chunk: Uint8Array, { at }: { at: number }) {
                const buf = files.get(name)!.subarray(at, at + chunk.length);
                chunk.set(buf);
                if (corrupt && name.length === 64) chunk[0] ^= 1;
                return buf.byteLength;
              },
              getSize: () => files.get(name)!.length,
              flush() {},
              close() {},
            })
          : undefined,
      };
    },
  };
  type Reply = { hash: string; storage: string } | null;
  let answer: Reply | undefined;
  Object.defineProperty(navigator, 'storage', {
    value: { getDirectory: async () => dir },
    configurable: true,
  });
  Object.assign(globalThis, {
    self: globalThis,
    postMessage: (data: Reply) => {
      answer = data;
    },
  });
  await import('../src/files.worker.ts');
  const call = async (blob: Blob, expected?: string) => {
    answer = undefined;
    await self.onmessage!(new MessageEvent('message', { data: { blob, expected } }));
    return answer as Reply | undefined;
  };
  const bytes = new Uint8Array(1048600).fill(42);
  const blob = new Blob([bytes]);
  const hash = createHash('sha256').update(bytes).digest('hex');
  assert.equal(await call(blob, 'bad digest'), null);
  assert.equal(files.size, 0);
  assert.deepEqual(await call(blob, hash), { hash, storage: 'opfs' });
  assert.deepEqual(files.get(hash), bytes);
  assert.equal(files.size, 1);
  files.set(hash, new Uint8Array(2));
  corrupt = true;
  assert.equal(await call(blob, hash), null);
  assert.equal(files.size, 1);
  corrupt = false;
  movable = true;
  files.delete(hash);
  assert.deepEqual(await call(blob, hash), { hash, storage: 'opfs' });
  assert.equal(moves, 1);
  assert.deepEqual(files.get(hash), bytes);
  assert.equal(files.size, 1);
  handles = false;
  assert.deepEqual(await call(blob, hash), { hash, storage: 'idb' });
  assert.equal(files.size, 1);
});
