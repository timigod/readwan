import assert from 'node:assert/strict';
import test from 'node:test';
import { intentBatches } from '../src/intent-batches.ts';

test('cancel and retry split long follows at the server limit without losing or repeating IDs', () => {
  for (const [count, sizes] of [[0, []], [1, [1]], [500, [500]], [501, [500, 1]], [1001, [500, 500, 1]]] as const) {
    const ids = Array.from({ length: count }, (_, i) => String(i));
    const batches = [...intentBatches(ids)];
    assert.deepEqual(batches.map(batch => batch.length), sizes);
    assert.deepEqual(batches.flat(), ids);
  }
});
