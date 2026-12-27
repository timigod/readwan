import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findArchiveProblem, MAX_ENTRIES, MAX_ENTRY_BYTES, MAX_RATIO, MAX_TOTAL_BYTES, RATIO_CHECK_BYTES } from '../src/archive-limits.ts';

const file = (name: string, size = 10, compressedSize = size) => ({ name, size, compressedSize });

test('an ordinary book has no problem', () => {
  assert.equal(findArchiveProblem([]), null);
  assert.equal(findArchiveProblem([file('a'), file('b')]), null);
});

test('too many files', () => {
  const many = Array.from({ length: MAX_ENTRIES }, (_, i) => file(String(i)));
  assert.equal(findArchiveProblem(many), null);
  assert.equal(findArchiveProblem([...many, file('one more')]), 'The book has too many files');
});

test('two files with one name', () => {
  assert.equal(findArchiveProblem([file('a'), file('b'), file('a')]), 'The book has two files with the same name');
});

test('one file that is too large', () => {
  assert.equal(findArchiveProblem([file('a', MAX_ENTRY_BYTES)]), null);
  assert.equal(findArchiveProblem([file('a', MAX_ENTRY_BYTES + 1)]), 'The book has a file that is too large');
});

test('a file that expands absurdly', () => {
  assert.equal(RATIO_CHECK_BYTES, 8_388_608);
  const compressed = 50_000;
  assert.equal(findArchiveProblem([file('a', compressed * MAX_RATIO, compressed)]), null);
  assert.equal(findArchiveProblem([file('a', compressed * MAX_RATIO + 1, compressed)]), 'The book expands to a suspicious size');
  assert.equal(findArchiveProblem([file('a', RATIO_CHECK_BYTES, 1)]), null);
});

test('too much in total', () => {
  const count = MAX_TOTAL_BYTES / MAX_ENTRY_BYTES;
  const full = Array.from({ length: count }, (_, i) => file(String(i), MAX_ENTRY_BYTES));
  assert.equal(findArchiveProblem(full), null);
  assert.equal(findArchiveProblem([...full, file('last', 1)]), 'The book is too large');
});
