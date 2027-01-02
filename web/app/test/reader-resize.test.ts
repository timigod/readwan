import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { Probe } from '../../../packages/reader-visual/engine/probe.ts';

test('strip layout is immediate on open, coalesced on resize and cancelled on close', async () => {
  const { window } = new JSDOM();
  let width = 390;
  Object.defineProperties(window.HTMLElement.prototype, {
    clientWidth: { get: () => width },
    clientHeight: { value: 844 },
  });
  let resize!: () => void;
  let id = 0;
  const frames = new Map<number, () => void>();
  Object.assign(globalThis, {
    window,
    document: window.document,
    AbortController: window.AbortController,
    devicePixelRatio: 1,
    ResizeObserver: class {
      constructor(callback: () => void) { resize = callback; }
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame(callback: () => void) {
      frames.set(++id, callback);
      return id;
    },
    cancelAnimationFrame: (key: number) => frames.delete(key),
  });

  // Exercise real layout and scrolling without starting image decoding workers.
  registerHooks({
    resolve(name, context, next) {
      if (name === './resident-set.ts')
        return { shortCircuit: true, url: 'data:text/javascript,export class ResidentSet { want() {} get() {} dispose() {} }' };
      return next(name, context);
    },
  });
  const { StripReader } = await import('../../../packages/reader-visual/engine/strip.ts');
  const reader = new StripReader(
    window.document.body,
    {
      id: 'webtoon', format: 'webtoon', direction: 'ltr',
      pages: [{
        file: 'page.jpg', w: 390, h: 2400, chapter: 1, chapterTop: 0,
        crop: { x: 0, y: 0, w: 1, h: 1 }, isGreyscale: false, split: null, panels: null,
      }],
    },
    { device: 'phone', startPage: 0, onToggleChrome() {}, onProgress() {} },
    new Probe(false),
  );
  const column = reader.scroller.querySelector<HTMLElement>('.column')!;
  assert.equal(column.style.width, '390px');
  resize();
  assert.equal(frames.size, 0);
  width = 360;
  resize();
  width = 320;
  resize();
  assert.equal(column.style.width, '390px');
  assert.equal(frames.size, 1);
  const [paint] = frames.values();
  frames.clear();
  paint();
  assert.equal(column.style.width, '320px');
  width = 390;
  resize();
  assert.equal(frames.size, 1);
  await reader.dispose();
  assert.equal(frames.size, 0);
  window.close();
});
