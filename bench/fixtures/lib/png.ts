import zlib from 'node:zlib';
import { deflateZlib } from './deflate.ts';

export type Rgb = readonly [number, number, number];

/** One byte per pixel: a grey level, or an index into a palette supplied at encode time. */
export interface Raster {
  w: number;
  h: number;
  data: Uint8Array;
}

const SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

function chunk(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(body.length + 12);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  view.setUint32(body.length + 8, zlib.crc32(out.subarray(4, body.length + 8)));
  return out;
}

/** 8-bit greyscale PNG, or 8-bit palette PNG when `palette` is given. */
export function encodePng({ w, h, data }: Raster, palette?: readonly Rgb[]): Uint8Array {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, w);
  view.setUint32(4, h);
  ihdr[8] = 8;
  ihdr[9] = palette ? 3 : 0;
  const raw = new Uint8Array((w + 1) * h);
  raw.set(data.subarray(0, w), 1); // first row unfiltered, the rest "Up"
  const rows = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  for (let y = 1; y < h; y++) {
    const at = y * w;
    let op = y * (w + 1);
    raw[op++] = 2;
    if (rows.compare(rows, at - w, at, at, at + w) === 0) continue; // repeated row: the filtered bytes stay zero
    for (let ip = at; ip < at + w; ip++) raw[op++] = data[ip]! - data[ip - w]!;
  }
  const chunks = [SIGNATURE, chunk('IHDR', ihdr)];
  if (palette) chunks.push(chunk('PLTE', Uint8Array.from(palette.flat())));
  chunks.push(chunk('IDAT', deflateZlib(raw)), chunk('IEND', new Uint8Array(0)));
  return Buffer.concat(chunks);
}

export function pngSize(png: Uint8Array): { w: number; h: number } {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { w: view.getUint32(16), h: view.getUint32(20) };
}

/** Decodes the PNGs this module writes, inflating with Node's own zlib so the encoder is checked independently. */
export function decodePng(png: Uint8Array): { w: number; h: number; rgb: (x: number, y: number) => Rgb } {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const { w, h } = pngSize(png);
  const idat: Uint8Array[] = [];
  let palette: Uint8Array | undefined;
  for (let p = 8; p < png.length; ) {
    const len = view.getUint32(p);
    const type = String.fromCharCode(...png.subarray(p + 4, p + 8));
    const body = png.subarray(p + 8, p + 8 + len);
    if (view.getUint32(p + 8 + len) !== zlib.crc32(png.subarray(p + 4, p + 8 + len))) throw new Error(`bad CRC in ${type}`);
    if (type === 'PLTE') palette = body;
    if (type === 'IDAT') idat.push(body);
    p += len + 12;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const px = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (w + 1)];
    if (filter !== 0 && filter !== 2) throw new Error(`unsupported PNG filter ${filter}`);
    for (let x = 0; x < w; x++) {
      px[y * w + x] = raw[y * (w + 1) + 1 + x]! + (filter === 2 ? px[(y - 1) * w + x]! : 0);
    }
  }
  return {
    w,
    h,
    rgb(x, y) {
      const v = px[y * w + x]!;
      return palette ? [palette[v * 3]!, palette[v * 3 + 1]!, palette[v * 3 + 2]!] : [v, v, v];
    },
  };
}
