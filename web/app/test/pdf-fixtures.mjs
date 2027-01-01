import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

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

// A classic one-page PDF. The final Adler-32 byte is CR, immediately
// followed by the LF that separates the data from endstream.
export function indirectPdf({ separator = '\n', comment = '', length = '/Length 5 0 R', eol = '\n' } = {}) {
  const bytes = deflateSync('0 0 50 50 re f\n%' + 'a'.repeat(150));
  assert.equal(bytes.at(-1), 13);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources <<>> /Contents 6 0 R >>',
    '<< /Filter /FlateDecode ' + length + ' >>\nstream\n' + bytes.toString('latin1') + eol + 'endstream\n',
    String(bytes.length) + ' ',
    '[4 0 R]',
  ];
  let data = '%PDF-1.7\n';
  const offsets = objects.map((body, i) => {
    const offset = data.length;
    data += (i + 1) + ' 0 obj' + comment + (i === 4 ? ' ' : '') + body + 'endobj' + separator;
    return String(offset).padStart(10, '0') + ' 00000 n \n';
  });
  const start = data.length;
  data += 'xref\n0 7\n0000000000 65535 f \n' + offsets.join('');
  return Buffer.from(data + 'trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n' + start + '\n%%EOF', 'latin1');
}

// Two leaves, with the first painting a rectangle unless testing a blank book.
// Unused streams let the same page tree exercise damaged arrays in either order.
export function blankLeaf(contents, first = '5 0 R') {
  const page = (ref) =>
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << >> ' +
    (ref ? '/Contents ' + ref : '') + ' >>';
  const stream = (bytes) =>
    '<< /Length ' + bytes.length + ' /Filter /FlateDecode >>\nstream\n' + bytes.toString('latin1') + '\nendstream';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    page(first), page(contents),
    stream(deflateSync('0 0 30 40 re f\n')),
    stream(deflateSync('1 2 3 4 re f\n').subarray(0, -2)),
    stream(deflateSync('\n')),
    '[5 0 R 6 0 R]',
    'null',
  ];
  let data = '%PDF-1.7\n';
  const rows = objects.map((body, i) => {
    const offset = data.length;
    data += (i + 1) + ' 0 obj\n' + body + '\nendobj\n';
    return String(offset).padStart(10, '0') + ' 00000 n \n';
  });
  const start = data.length;
  data += 'xref\n0 10\n0000000000 65535 f \n' + rows.join('');
  return Buffer.from(data + 'trailer\n<< /Size 10 /Root 1 0 R >>\nstartxref\n' + start + '\n%%EOF\n', 'latin1');
}

export const blankLeaves = [
  ['Omitted.pdf', blankLeaf('')],
  ['Empty array.pdf', blankLeaf('[]')],
  ['Indirect null.pdf', blankLeaf('9 0 R')],
  ['Direct null.pdf', blankLeaf('null')],
  ['Split.pdf', blankLeaf('[5 0 R 7 0 R]')],
];
export const invalidLeaves = [
  ['Broken reference.pdf', blankLeaf('99 0 R')],
  ['Null array member.pdf', blankLeaf('[9 0 R]')],
  ['Literal null member.pdf', blankLeaf('[null]')],
  ['All blank.pdf', blankLeaf('null', '9 0 R')],
  ['Broken first.pdf', blankLeaf('[6 0 R 5 0 R]')],
  ['Broken last.pdf', blankLeaf('[5 0 R 6 0 R]')],
  ['Broken indirect.pdf', blankLeaf('8 0 R')],
];

// Classic single-page witnesses, byte-for-byte reproducible without a renderer.
// Supplying resources puts them on the parent, exercising inheritance.
export function paintedPdf(program, resources = '', extra = []) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1' + (resources ? ' /Resources ' + resources : '') + ' >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400]' + (resources ? '' : ' /Resources << >>') + ' /Contents 4 0 R >>',
    '<< /Length ' + program.length + ' >>\nstream\n' + program + '\nendstream',
    ...extra,
  ];
  let data = '%PDF-1.7\n';
  const rows = objects.map((body, i) => {
    const offset = data.length;
    data += (i + 1) + ' 0 obj\n' + body + '\nendobj\n';
    return String(offset).padStart(10, '0') + ' 00000 n \n';
  });
  const start = data.length, size = objects.length + 1;
  data += 'xref\n0 ' + size + '\n0000000000 65535 f \n' + rows.join('');
  return Buffer.from(data + 'trailer\n<< /Size ' + size + ' /Root 1 0 R >>\nstartxref\n' + start + '\n%%EOF\n', 'latin1');
}

const form = program => paintedPdf('/Art Do', '5 0 R', [
  '<< /XObject << /Art 6 0 R >> >>',
  '<< /Type /XObject /Subtype /Form /BBox [0 0 90 90] /Length ' + program.length +
    ' >>\nstream\n' + program + '\nendstream',
]);
export const noInk = [
  ['EmptyPath.pdf', paintedPdf('q S Q')],
  ['Zero.pdf', paintedPdf('0 0 0 0 re f')],
  ['White.pdf', paintedPdf('1 g 0 0 300 400 re f')],
  ['MissingImage.pdf', paintedPdf('q /Im0 Do Q')],
  ['WhiteStroke.pdf', paintedPdf('1 1 1 RG 0 0 m 40 50 l S')],
  ['Reset.pdf', paintedPdf('0 0 40 40 re n f')],
  ['Invisible.pdf', paintedPdf('BT 3 Tr (ABC) Tj ET')],
  ['Spaces.pdf', paintedPdf('BT [( ) -30 <2020>] TJ ET')],
  ['Clear.pdf', paintedPdf('/Fade gs 0 0 40 40 re B', '<< /ExtGState << /Fade << /ca 0 /CA 0 >> >> >>')],
  ['EmptyForm.pdf', form('0 0 0 0 k 0 0 40 40 re f')],
];
export const realInk = [
  ['BlackRect.pdf', paintedPdf('0 0 40 40 re f')],
  ['Stroke.pdf', paintedPdf('q 1 G Q 5 5 m 90 5 l S')],
  ['Form.pdf', form('0 0 40 40 re f')],
];
