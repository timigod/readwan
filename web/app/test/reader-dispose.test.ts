import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { Probe } from '../../../packages/reader-visual/engine/probe.ts';
import { budgetFor } from '../../../packages/reader-visual/rules/residency.ts';

test('leaving retires stuck preloads and closes a late local bitmap exactly once', async () => {
  // The bundler supplies the default worker. Use a controllable one for this reader.
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (name.endsWith('?worker&inline'))
        return { shortCircuit: true, url: 'data:text/javascript,export default class {}' };
      return next(name, context);
    },
  });
  const { ResidentSet } = await import('../../../packages/reader-visual/engine/resident-set.ts');
  hooks.deregister();
  const workers: Worker[] = [];
  let terminated = 0;
  class Preload {
    constructor() { workers.push(this as unknown as Worker); }
    postMessage() {}
    terminate() { terminated++; }
  }
  const decoding = Promise.withResolvers<ImageBitmap>();
  const started = Promise.withResolvers<void>();
  const events = new EventTarget();
  Object.assign(globalThis, {
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    createImageBitmap() {
      started.resolve();
      return decoding.promise;
    },
  });
  let loading: AbortSignal | undefined;
  const probe = new Probe(false);
  const images = new ResidentSet(
    budgetFor('desktop'),
    probe,
    { kind: 'canvas', sampleEdges: false, bleedRows: 0, install: () => assert.fail(), release() {} },
    () => assert.fail('installed an image after closing'),
    {
      worker: Preload as unknown as new () => Worker,
      async load(_, signal) {
        loading = signal;
        return new Response('page');
      },
    },
  );
  images.want(['first', 'next'].map((key) => ({
    key, url: key, sourceW: 10, sourceH: 10, outW: 10, outH: 10, visible: key === 'first',
  })));
  workers[0].onmessage!(new MessageEvent('message', { data: { id: 0, error: 'retry', refused: false } }));
  await started.promise;
  assert.equal(probe.decodesInFlight, 2);
  images.dispose();
  images.dispose();
  assert.equal(loading?.aborted, true);
  assert.equal(terminated, 2);
  assert.equal(probe.decodesInFlight, 0);
  assert.equal(probe.bitmapBytes, 0);
  let closed = 0;
  decoding.resolve({ close() { closed++; } } as ImageBitmap);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed, 1);
  assert.equal(probe.decodesInFlight, 0);
  assert.equal(probe.bitmapBytes, 0);
});
