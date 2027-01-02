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
export function paintedPdf(program, resources = '', extra = [], boxes = '/MediaBox [0 0 300 400]') {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1' + (resources ? ' /Resources ' + resources : '') + ' >>',
    '<< /Type /Page /Parent 2 0 R ' + boxes + (resources ? '' : ' /Resources << >>') + ' /Contents 4 0 R >>',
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

// Scan bytes and layout match the direct and indirect admission witnesses.
const scanProgram = 'q 300 0 0 400 0 0 cm /Scan Do Q';
const scanResources = '<< /XObject << /Scan 5 0 R >> >>';
function scan(value) {
  return paintedPdf(scanProgram, scanResources, [
    '<< /Type /XObject /Subtype /Image /Width 100 /Height 100 /ColorSpace /DeviceGray /BitsPerComponent 8 ' +
      '/Length 10000 >>\nstream\n' + String.fromCharCode(value).repeat(10000) + '\nendstream',
  ]);
}
const pixels = Buffer.alloc(300 * 400, 255);
for (let y = 30; y < 350; y++) if (y % 20 < 6) pixels.fill(0, y * 300 + 35, y * 300 + 250);
const compressed = deflateSync(pixels).toString('latin1');
function dimensions(width, height, w = '300', h = '400', indirect = false) {
  const samples = indirect ? '/ColorSpace 8 0 R /BitsPerComponent 9 0 R /Filter 10 0 R' :
    '/ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode';
  return paintedPdf(scanProgram, indirect ? '12 0 R' : scanResources, [
    '<< /Type /XObject /Subtype /Image /Width ' + width + ' /Height ' + height + ' ' + samples +
      ' /Length ' + compressed.length + ' >>\nstream\n' + compressed + '\nendstream',
    w, h, ...(indirect ? ['/DeviceGray', '8', '[11 0 R]', '/FlateDecode', '<< /XObject 13 0 R >>', '<< /Scan 5 0 R >>'] : []),
  ]);
}
const nested = paintedPdf('/Art Do', '<< /XObject << /Art 5 0 R >> >>', [
  '<< /Subtype /Form /BBox [0 0 90 90] /Resources << /XObject << /Line 6 0 R >> >> /Length 8 >>\nstream\n/Line Do\nendstream',
  '<< /Subtype /Form /BBox [0 0 90 90] /Length 14 >>\nstream\n0 0 40 40 re f\nendstream',
]);
function maskedScan(alpha) {
  const image = (value, mask = '') =>
    '<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 ' +
    mask + '/Length 1 >>\nstream\n' + String.fromCharCode(value) + '\nendstream';
  return paintedPdf(scanProgram, scanResources, [image(0, '/SMask 6 0 R '), image(alpha)]);
}
const cropped = (x) => paintedPdf(x + ' 5 20 20 re f', '', [
  '[0 0 300 400]', '[0 0 7 0 R 400]', '50',
], '/MediaBox 5 0 R /CropBox 6 0 R');
export const rejectedPaint = [
  ['ClipTriangle.pdf', paintedPdf('0 0 m 200 0 l 0 200 l h W n 150 150 20 20 re f')],
  ['CoveredTwice.pdf', paintedPdf('0 0 300 400 re f 1 g 0 0 150 400 re f 150 0 150 400 re f')],
  ['OffPageText.pdf', paintedPdf('BT /F1 24 Tf 350 60 Td (A page of text) Tj ET',
    '<< /Font << /F1 5 0 R >> >>', ['<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'])],
  ['WhiteScan.pdf', scan(255)],
  ['Masked.pdf', maskedScan(0)],
  ['Cropped.pdf', cropped(80)],
  ['Clipped.pdf', paintedPdf('q 0 0 0 0 re W n 0 0 300 400 re f Q')],
  ['OffPage.pdf', paintedPdf('320 20 40 40 re f')],
  ['Covered.pdf', paintedPdf('0 0 40 40 re f 1 g 0 0 300 400 re f')],
  ['MissingFont.pdf', paintedPdf('BT /F1 24 Tf 50 60 Td (A page of text) Tj ET')],
  ['Translated.pdf', paintedPdf('q 1 0 0 1 450 0 cm 0 0 30 40 re f Q')],
  ['PathClip.pdf', paintedPdf('0 0 m 30 0 l 30 30 l h W* n 70 70 40 40 re f')],
  ['ClearScan.pdf', paintedPdf('/Fade gs ' + scanProgram, '<< /XObject << /Scan 5 0 R >> /ExtGState 6 0 R >>', [
    '<< /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 1 >>\nstream\n\0\nendstream',
    '<< /Fade 7 0 R >>', '<< /ca 8 0 R >>', '0',
  ])],
  ['MissingWidth.pdf', dimensions('99 0 R', '400')],
  ['CyclicHeight.pdf', dimensions('300', '7 0 R', '7 0 R', '6 0 R')],
  ['ZeroWidth.pdf', dimensions('6 0 R', '400', '0')],
  ['NegativeHeight.pdf', dimensions('300', '7 0 R', '300', '-400')],
  ['BadWidth.pdf', dimensions('6 0 R', '400', '3.5')],
];
export const admittedPaint = [
  ['BlackScan.pdf', scan(0)],
  ['Opaque.pdf', maskedScan(255)],
  ['CropInk.pdf', cropped(5)],
  ['Direct.pdf', dimensions('300', '400')],
  ['Indirect.pdf', dimensions('6 0 R', '7 0 R')],
  ['Width.pdf', dimensions('6 0 R', '400')],
  ['Height.pdf', dimensions('300', '7 0 R')],
  ['Resources.pdf', dimensions('6 0 R', '7 0 R', '300', '400', true)],
  ['Hairline.pdf', paintedPdf('0.1 w 10 10 m 80 70 l S')],
  ['Nested.pdf', nested],
  ['Partial.pdf', paintedPdf('0 0 40 40 re f 1 g 0 0 20 40 re f')],
  ['Inherited.pdf', paintedPdf('BT /F1 24 Tf 50 60 Td (A page of text) Tj ET', '5 0 R', [
    '<< /Font 6 0 R >>', '<< /F1 7 0 R >>', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ])],
];

export async function jpegScan(background, { indirect = false, truncated = false } = {}) {
  const { default: sharp } = await import('sharp');
  const image = await sharp({ create: { width: 32, height: 32, channels: 3, background } }).jpeg().toBuffer();
  const jpeg = truncated ? image.subarray(0, -2) : image;
  const size = indirect ? '/Width 6 0 R /Height 7 0 R' : '/Width 32 /Height 32';
  return paintedPdf(scanProgram, scanResources, [
    '<< /Type /XObject /Subtype /Image ' + size + ' /ColorSpace /DeviceRGB /BitsPerComponent 8 ' +
    '/Filter /DCTDecode /Length ' + jpeg.length + ' >>\nstream\n' + jpeg.toString('latin1') + '\nendstream',
    ...(indirect ? ['32', '32'] : []),
  ]);
}

export async function jpegScans() {
  const { default: sharp } = await import('sharp');
  const { PDFDocument } = await import('pdf-lib');
  const archive = await PDFDocument.create();
  for (let i = 1; i <= 3; i++) {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1240" height="1754">' +
      '<rect width="100%" height="100%" fill="white"/>' +
      '<text x="80" y="100" font-size="48">Three pages from the archive. Page ' + i + '</text>' +
      Array.from({ length: 25 }, (_, k) => '<text x="80" y="' + (220 + 56 * k) + '" font-size="28">Sample line ' +
        k + '. A page of ordinary black type on white paper.</text>').join('') + '</svg>';
    const image = await archive.embedJpg(await sharp(Buffer.from(svg)).jpeg({ quality: 88 }).toBuffer());
    archive.addPage([620, 877]).drawImage(image, { x: 0, y: 0, width: 620, height: 877 });
  }
  return {
    valid: [
      ['Archive.pdf', Buffer.from(await archive.save({ useObjectStreams: false })), 3],
      ['BlackJPEG.pdf', await jpegScan('black'), 1],
      ['RedJPEG.pdf', await jpegScan('red'), 1],
      ['IndirectJPEG.pdf', await jpegScan('black', { indirect: true }), 1],
    ],
    invalid: [
      ['WhiteJpeg.pdf', await jpegScan('white')],
      ['TruncatedJPEG.pdf', await jpegScan('black', { truncated: true })],
    ],
  };
}
