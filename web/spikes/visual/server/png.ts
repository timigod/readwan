import { crc32, deflateSync } from 'node:zlib';
import type { Raster } from '../src/fixtures/raster.ts';

function chunk(type: string, body: Uint8Array): Buffer {
  const out = Buffer.alloc(body.length + 12);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, 'latin1');
  out.set(body, 8);
  out.writeUInt32BE(crc32(out.subarray(4, body.length + 8)), body.length + 8);
  return out;
}

export function encodePng(img: Raster): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(img.w, 0);
  header.writeUInt32BE(img.h, 4);
  header.set([8, img.channels === 1 ? 0 : 2, 0, 0, 0], 8);
  const stride = img.w * img.channels;
  const rows = Buffer.alloc((stride + 1) * img.h);
  for (let y = 0; y < img.h; y++) rows.set(img.data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 1 })),
    chunk('IEND', new Uint8Array()),
  ]);
}
