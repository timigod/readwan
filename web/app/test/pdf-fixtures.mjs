import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// The four content streams in the shipped Walden fixture. Preserve every
// length, byte offset, object stream, page dictionary and cross-reference.
export function lostContent(walden, lost = [0, 1, 2, 3]) {
  const bytes = Buffer.from(walden);
  const source = bytes.toString('latin1');
  const streams = source.matchAll(/\/Filter \/FlateDecode\n\/Length (\d+)\n>>\nstream\n/g);
  let count = 0;
  for (const match of streams) {
    const start = match.index + match[0].length;
    if (lost.includes(count)) bytes.fill(0, start, start + Number(match[1]));
    count++;
  }
  assert.equal(count, 4);
  if (lost.length === 4) assert.equal(createHash('sha256').update(bytes).digest('hex'),
    '3ade36b06efe13f08a4929a90fcd27d03fe37afccfaa7fdf1598205d8ad967ea');
  return bytes;
}

export function damagedPages(walden) {
  return [
    ['First.pdf', lostContent(walden, [0])],
    ['Later.pdf', lostContent(walden, [1, 2, 3])],
    ['All.pdf', lostContent(walden)],
  ];
}
