import assert from 'node:assert/strict';
import test from 'node:test';
import { backCorner, readerKey } from '../reader-input.ts';

test('the reveal corner stops at the edges of the back control', () => {
  assert(backCorner(87, 99));
  assert(!backCorner(88, 99));
  assert(!backCorner(87, 100));
});

test('reader keys preserve shortcuts and accept key or code', () => {
  const key = (event: Partial<KeyboardEvent>) => readerKey(event as KeyboardEvent);
  for (const code of ['Home', 'End', 'PageUp', 'PageDown', 'ArrowLeft', 'ArrowRight', 'Escape', 'Space']) {
    assert.equal(key({code}), code);
    assert.equal(key({key:code}), code);
    for (const modifier of ['altKey','metaKey','ctrlKey']) assert.equal(key({code,[modifier]:true}),undefined);
  }
  assert.equal(key({code:'Space',shiftKey:true}), 'Shift+Space');
  assert.equal(key({code:'Home',shiftKey:true}), undefined);
  assert.equal(key({code:'KeyA'}), undefined);
});
