// JPEG decoders can silently fill missing blocks. Walk the entropy-coded data
// before rendering, as in readwan-acquire's verifier (T.81 annexes B, F and G).
function invalid(): never {
  throw Error('Invalid or incomplete JPEG');
}

class Reader {
  data: Uint8Array;
  pos = 0;
  constructor(data: Uint8Array) {
    this.data = data;
  }
  byte(): number {
    return this.data[this.pos++] ?? invalid();
  }
  word() {
    return (this.byte() << 8) | this.byte();
  }
  slice(length: number) {
    const start = this.pos;
    if (length < 0 || start + length > this.data.length) invalid();
    this.pos += length;
    return this.data.subarray(start, this.pos);
  }
  marker() {
    if (this.byte() !== 0xff) invalid();
    while (this.data[this.pos] === 0xff) this.pos++;
    return this.byte();
  }
}

type Table = { counts: Uint8Array; symbols: Uint8Array };

class Bits {
  input: Reader;
  buffer = 0;
  left = 0;
  constructor(input: Reader) {
    this.input = input;
  }
  take(n: number) {
    while (this.left < n) {
      const byte = this.input.byte();
      if (byte === 0xff && this.input.byte() !== 0) invalid();
      this.buffer = (this.buffer << 8) | byte;
      this.left += 8;
    }
    this.left -= n;
    return (this.buffer >>> this.left) & ((1 << n) - 1);
  }
  symbol(table?: Table): number {
    if (!table) invalid();
    let code = 0, offset = 0;
    for (let i = 0; i < 16; i++) {
      code = code * 2 + this.take(1);
      const count = table.counts[i];
      if (code < count) return table.symbols[offset + code];
      code -= count;
      offset += count;
    }
    invalid();
  }
  align() {
    const mask = (1 << this.left) - 1;
    if (this.take(this.left) !== mask) invalid();
  }
}

type Component = {
  id: number; h: number; v: number; quant: number; dcSeen: boolean;
  // Two words per progressive block. Refinement consumes a correction bit
  // for each coefficient already present, even during an end-of-band run.
  nonzero?: Uint32Array;
};

function readAc(bits: Bits, table: Table | undefined, start: number, end: number, refine: boolean,
  map: Uint32Array | undefined, unit: number, run: number) {
  let k = Math.max(1, start);
  while (k <= end && !run) {
    const symbol = bits.symbol(table);
    let zeros = symbol >> 4;
    const n = symbol & 15;
    if (!n && zeros < 15) {
      run = (1 << zeros) + bits.take(zeros);
      break;
    }
    if (n > 10 || (refine && n > 1)) invalid();
    bits.take(n);
    // A zero size with run length 15 skips sixteen zero coefficients.
    for (;;) {
      if (k > end) invalid();
      const index = unit * 2 + (k >> 5), mask = 1 << (k & 31);
      k++;
      if (refine && (map![index] & mask)) bits.take(1);
      else if (zeros) zeros--;
      else {
        if (n && map) map[index] |= mask;
        break;
      }
    }
  }
  if (run) {
    run--;
    if (refine) {
      for (; k <= end; k++)
        if (map![unit * 2 + (k >> 5)] & (1 << (k & 31))) bits.take(1);
    }
  }
  return run;
}

export function validateJpeg(data: Uint8Array, width: number, height: number) {
  const input = new Reader(data);
  if (width <= 0 || height <= 0 || width * height > 64 * 1024 * 1024 || input.word() !== 0xffd8) invalid();
  const components: Component[] = [];
  const dc: Table[] = [], ac: Table[] = [];
  const quant = new Set<number>();
  let progressive = false, restart = 0, scans = 0;

  function scan(header: Reader) {
    const count = header.byte();
    if (!count || count > components.length || header.data.length !== count * 2 + 4) invalid();
    const selectors = header.slice(count * 2);
    const start = header.byte(), end = header.byte(), approx = header.byte();
    const refine = (approx >> 4) !== 0;
    if (start > end || end > 63 ||
        (!progressive && (start !== 0 || end !== 63 || approx !== 0)) ||
        (progressive && (start === 0 ? end !== 0 : count !== 1))) invalid();

    // An interleaved MCU holds h * v blocks per component. A scan of a
    // single component has one block per MCU at its own sampling rate.
    let x = width, y = height;
    const blocks = [];
    const selected = new Set<number>();
    for (let i = 0; i < selectors.length; i += 2) {
      const id = selectors[i], tables = selectors[i + 1];
      const c = components.find(component => component.id === id);
      if (!c || selected.has(id) || !quant.has(c.quant) || ((start || refine) && !c.dcSeen)) invalid();
      selected.add(id);
      c.dcSeen = true;
      const d = tables >> 4, a = tables & 15;
      if (d > 3 || a > 3) invalid();
      if (count === 1) {
        x *= c.h;
        y *= c.v;
      }
      const block = { c, dcTable: dc[d], acTable: ac[a] };
      for (let n = count === 1 ? 1 : c.h * c.v; n; n--) blocks.push(block);
    }
    const units = Math.ceil(x / (8 * Math.max(...components.map(c => c.h)))) *
      Math.ceil(y / (8 * Math.max(...components.map(c => c.v))));
    if (progressive && end) blocks[0].c.nonzero ??= new Uint32Array(units * 2);
    const bits = new Bits(input);
    let run = 0;
    for (let unit = 0; unit < units; unit++) {
      if (unit && restart && unit % restart === 0) {
        bits.align();
        if (run || input.marker() !== 0xd0 + ((unit / restart - 1) % 8)) invalid();
      }
      for (const { c, dcTable, acTable } of blocks) {
        if (!start) {
          const n = refine ? 1 : bits.symbol(dcTable);
          if (n > 11) invalid();
          bits.take(n);
        }
        if (end) {
          run = readAc(bits, acTable, start, end, refine, c.nonzero, unit, run);
          if (!progressive && run) invalid();
        }
      }
    }
    bits.align();
    if (run) invalid();
  }

  for (;;) {
    const tag = input.marker();
    if (tag === 0xd9) {
      if (!scans || components.some(c => !c.dcSeen)) invalid();
      while (input.pos < data.length)
        if (![0, 9, 10, 12, 13, 32].includes(input.byte())) invalid();
      return;
    }
    const part = new Reader(input.slice(input.word() - 2));
    if (tag >= 0xc0 && tag <= 0xc2 && !components.length) {
      progressive = tag === 0xc2;
      if (part.byte() !== 8 || part.word() !== height || part.word() !== width) invalid();
      const count = part.byte();
      if (!count || count > 4 || part.data.length !== 6 + 3 * count) invalid();
      for (let i = 0; i < count; i++) {
        const id = part.byte(), sampling = part.byte(), h = sampling >> 4, v = sampling & 15;
        if (!h || !v || h > 4 || v > 4 || components.some(c => c.id === id)) invalid();
        components.push({ id, h, v, quant: part.byte(), dcSeen: false });
      }
    } else if (tag === 0xc4) {
      while (part.pos < part.data.length) {
        const id = part.byte(), index = id & 15;
        if (id > 0x13 || index > 3) invalid();
        const counts = part.slice(16);
        let n = 0, space = 1;
        for (const count of counts) {
          space = space * 2 - count;
          if (space <= 0) invalid();
          n += count;
        }
        if (!n || n > 256) invalid();
        (id < 16 ? dc : ac)[index] = { counts, symbols: part.slice(n) };
      }
    } else if (tag === 0xdb) {
      while (part.pos < part.data.length) {
        const id = part.byte();
        if (id > 0x13 || (id & 15) > 3) invalid();
        part.slice(id < 16 ? 64 : 128);
        quant.add(id & 15);
      }
    } else if (tag === 0xdd && part.data.length === 2) restart = part.word();
    else if (tag === 0xda && ++scans <= 100) scan(part);
    else if (tag !== 0xfe && (tag < 0xe0 || tag > 0xef)) invalid();
  }
}
