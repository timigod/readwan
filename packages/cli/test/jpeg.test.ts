import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { validateJpeg } from '../jpeg.ts';

const segment = (tag: number, ...data: number[]) => [0xff, tag, 0, data.length + 2, ...data];
const end = [0xff, 0xd9];
const table = (id: number, symbol = 0) => [id, 1, ...Array(15).fill(0), symbol];
const header = [
  0xff, 0xd8, ...segment(0xfe, ...end),
  ...segment(0xdb, 0, ...Array(64).fill(1)),
  ...segment(0xc0, 8, 0, 8, 0, 16, 1, 1, 0x11, 0),
];
const tables = segment(0xc4, ...table(0), ...table(16));
const scan = segment(0xda, 1, 1, 0, 0, 63, 0);
// A zero DC difference and end of block each use one zero bit. Pad with ones.
const sequential = Buffer.from([...header, ...tables, ...scan, 0x0f, ...end]);

test('every block must precede the real end marker, even when the comment contains one', () => {
  validateJpeg(sequential, 16, 8);
  validateJpeg(Buffer.concat([sequential, Buffer.from([0, 10, 32])]), 16, 8);
  assert.throws(() => validateJpeg(sequential, 15, 8));
  assert.throws(() => validateJpeg(sequential, 16, 7));
  assert.throws(() => validateJpeg(Buffer.concat([sequential, Buffer.from('junk')]), 16, 8));
  for (let i = 0; i < sequential.length - 2; i++) {
    const prefix = sequential.subarray(0, i);
    assert.throws(() => validateJpeg(prefix, 16, 8));
    assert.throws(() => validateJpeg(Buffer.concat([prefix, Buffer.from(end)]), 16, 8), 'cut at ' + i);
  }
});

test('restart intervals require the right marker, block count and one-bit padding', () => {
  const restarted = (...data: number[]) => validateJpeg(Buffer.from([
    ...header, ...tables, ...segment(0xdd, 0, 1), ...scan, ...data, ...end,
  ]), 16, 8);
  restarted(0x3f, 0xff, 0xd0, 0x3f);
  restarted(0x3f, 0xff, 0xff, 0xd0, 0x3f);
  assert.throws(() => restarted(0x3f, 0xff, 0xd1, 0x3f));
  assert.throws(() => restarted(0x3f, 0x3f));
  assert.throws(() => restarted(0x30, 0xff, 0xd0, 0x3f));
  assert.throws(() => restarted(0x3f, 0xff, 0xd0));
});

test('a scan cannot use absent or malformed Huffman tables or invalid coefficient sizes', () => {
  for (const bad of [[], table(0), [...table(0), ...table(20)], [...table(0, 12), ...table(16)],
    [...table(0), ...table(16, 11)], [...table(0), ...table(16, 0xf0)], [0, 2, ...Array(17).fill(0)]]) {
    assert.throws(() => validateJpeg(Buffer.from([...header, ...segment(0xc4, ...bad), ...scan, 0, 0, ...end]), 16, 8));
  }
});

test('interleaved and progressive scans include their last partial block and refinement bits', () => {
  const jpeg = readFileSync(new URL('../../../server/crates/readwan-acquire/src/verifier/progressive.jpg', import.meta.url));
  validateJpeg(jpeg, 23, 32);
  for (const cut of [jpeg.length >> 1, jpeg.length - 8, jpeg.length - 3]) {
    assert.throws(() => validateJpeg(Buffer.concat([jpeg.subarray(0, cut), Buffer.from(end)]), 23, 32));
  }
});

test('frame, table and scan headers must agree before the first encoded block', () => {
  const decode = (...body: number[]) => validateJpeg(Buffer.from([...body, ...end]), 16, 8);
  const tail = [...tables, ...scan, 0x0f];
  const frame = header.slice(-13);
  for (const extra of [
    segment(0xdc, 0, 8), segment(0xdb, 4, ...Array(64).fill(1)),
    segment(0xc4, 0, ...Array(16).fill(0)), segment(0xda, 0, 0, 63, 0),
    segment(0xda, 1, 2, 0, 0, 63, 0), segment(0xda, 1, 1, 4, 0, 63, 0),
  ]) assert.throws(() => decode(...header, ...extra, ...tail));
  assert.throws(() => decode(...header.slice(0, -13), ...segment(0xc0, 8, 0, 8, 0, 16, 2, 1, 17, 0), ...tail));
  assert.throws(() => decode(255, 216, ...frame, ...tail));
  decode(255, 216, ...segment(0xdb, 16, ...Array(128).fill(1)), ...frame, ...tail);
  assert.throws(() => decode(...header, ...tables, ...scan, 0xff, 0, 0xff, 0));
});

test('an end-of-band run must fit the scan and cannot span sequential blocks', () => {
  const runs = segment(0xc4, ...table(0), ...table(16, 0x10));
  assert.throws(() => validateJpeg(Buffer.from([...header, ...runs, ...scan, 0x1f, ...end]), 16, 8));
  const progressive = header.slice();
  progressive[progressive.length - 12] = 0xc2;
  const prefix = [...progressive, ...runs, ...segment(0xda, 1, 1, 0, 0, 0, 0), 0x3f,
    ...segment(0xda, 1, 1, 0, 1, 63, 0)];
  validateJpeg(Buffer.from([...prefix, 0x3f, ...end]), 16, 8);
  assert.throws(() => validateJpeg(Buffer.from([...prefix, 0x7f, ...end]), 16, 8));
});
