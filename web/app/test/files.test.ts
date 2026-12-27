import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const installed = existsSync(resolve(import.meta.dirname, '../node_modules/@noble/hashes'));

// Run the worker entry against controlled file handles to exercise the two
// browser feature gaps independently of the installed browser versions.
test(
  'worker keeps verified files and hands everything else to the database',
  { skip: !installed && 'web/app is not installed' },
  async () => {
    const files = new Map<string, Uint8Array>();
    let handles = true,
      corrupt = false,
      movable = false,
      moves = 0;
    let refuses: Record<string, string> = {};
    const attempt = (step: string) => {
      if (refuses[step]) throw new DOMException('Refused', refuses[step]);
    };
    const dir = {
      async getDirectoryHandle() {
        attempt('getDirectoryHandle');
        return dir;
      },
      async removeEntry(name: string) {
        files.delete(name);
      },
      async getFileHandle(name: string, { create = false } = {}) {
        attempt('getFileHandle');
        if (!files.has(name)) {
          if (!create) throw new DOMException('Missing', 'NotFoundError');
          files.set(name, new Uint8Array());
        }
        return {
          move: movable
            ? async (target: unknown, key: string) => {
                attempt('move');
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
                  attempt('createSyncAccessHandle');
                  files.set(name, new Uint8Array());
                },
                write(chunk: Uint8Array, { at }: { at: number }) {
                  if (at) attempt('write');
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
    type Reply = { hash: string; storage: string; temporary?: boolean } | null;
    let answer: Reply | undefined;
    Object.defineProperty(navigator, 'storage', {
      value: {
        getDirectory: async () => {
          attempt('getDirectory');
          return dir;
        },
      },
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
    assert.equal(await call(new Blob([])), null);
    assert.equal(files.size, 0);
    assert.deepEqual(await call(blob, hash), { hash, storage: 'opfs' });
    assert.deepEqual(files.get(hash), bytes);
    assert.equal(files.size, 1);
    const database = { hash, storage: 'idb', temporary: false };
    files.set(hash, new Uint8Array(2));
    corrupt = true;
    assert.deepEqual(await call(blob, hash), database);
    assert.equal(files.size, 0, 'a copy that does not match is not kept');
    corrupt = false;
    movable = true;
    assert.deepEqual(await call(blob, hash), { hash, storage: 'opfs' });
    assert.equal(moves, 1);
    assert.deepEqual(files.get(hash), bytes);
    assert.equal(files.size, 1);
    files.clear();
    for (const name of ['NotSupportedError', 'UnknownError']) {
      refuses = { move: name };
      assert.deepEqual(await call(blob, hash), { hash, storage: 'opfs' }, 'copied where it cannot be moved');
      assert.deepEqual([...files.keys()], [hash]);
      files.clear();
    }
    // Whatever a browser gives as the reason, the file is still added.
    for (const name of [
      'UnknownError',
      'InvalidStateError',
      'NotSupportedError',
      'SecurityError',
      'QuotaExceededError',
      'NoModificationAllowedError',
    ]) {
      for (const step of [
        'getDirectory',
        'getDirectoryHandle',
        'getFileHandle',
        'createSyncAccessHandle',
        'write',
      ]) {
        refuses = { [step]: name };
        const temporary = step.startsWith('getDirectory');
        assert.deepEqual(await call(blob, hash), { ...database, temporary }, `${name} from ${step}`);
        assert.equal(await call(blob, 'bad digest'), null);
        assert.equal(files.size, 0);
      }
    }
    refuses = {};

    // The same files, read again without a Blob.
    await call(blob, hash);
    const read = async (start: number, end: number, name = hash) => {
      const { port1, port2 } = new MessageChannel();
      const answer = new Promise((resolve) => (port1.onmessage = (e) => resolve(e.data)));
      await self.onmessage!(
        new MessageEvent('message', { data: { reading: { hash: name, start, end }, port: port2 } }),
      );
      const data = await answer;
      port1.close();
      return data && new Uint8Array(data as ArrayBuffer);
    };
    files.get(hash)![7] = 1;
    assert.deepEqual(await read(6, 9), new Uint8Array([42, 1, 42]));
    assert.deepEqual(await read(0, bytes.length), files.get(hash));
    assert.equal(await read(bytes.length - 1, bytes.length + 1), null, 'past the end');
    const together = await Promise.all([read(0, 1), read(0, 1, 'f'.repeat(64)), read(7, 8)]);
    assert.deepEqual(together, [new Uint8Array([42]), null, new Uint8Array([1])]);
    files.clear();
    handles = false;
    assert.deepEqual(await call(blob, hash), database);
    assert.equal(files.size, 0);
    Object.defineProperty(navigator, 'storage', { value: undefined, configurable: true });
    assert.deepEqual(await call(blob, hash), database, 'a browser without files is not a private window');
  },
);
