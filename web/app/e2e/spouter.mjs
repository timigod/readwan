// A short book for the companion suite: the opening of Moby-Dick, with the page numbers of a paper
// edition, someone who is in no dictionary, and an ending that must not get out early.
import { writeFileSync } from 'node:fs';
import { zipSync } from 'fflate';

/** Only the last chapter has it. */
export const ENDING = 'ORPHANCANARY';
const page = (n) => `<span epub:type="pagebreak" role="doc-pagebreak" id="p${n}" title="${n}"></span>`;
const chapters = [
  [
    'Loomings',
    `<p>${page(1)}Call me Ishmael. Some years ago, never mind how long precisely, having little or no money in my purse, and nothing particular to interest me on shore, I thought I would sail about a little and see the watery part of the world.</p>
<p>It is a way I have of driving off the spleen and regulating the circulation. Whenever I find myself growing grim about the mouth; whenever it is a damp, drizzly November in my soul; whenever I find myself involuntarily pausing before coffin warehouses, and bringing up the rear of every funeral I meet; then, I account it high time to get to sea as soon as I can.</p>
<p>This is my substitute for pistol and ball. With a philosophical flourish Cato throws himself upon his sword; I quietly take to the ship. There is nothing surprising in this.</p>
<p>${page(2)}There now is your insular city of the Manhattoes, belted round by wharves as Indian isles by coral reefs; commerce surrounds it with her surf. Right and left, the streets take you waterward. Its extreme downtown is the battery, where that noble mole is washed by waves, and cooled by breezes, which a few hours previous were out of sight of land.</p>
<p>Circumambulate the city of a dreamy Sabbath afternoon. Go from Corlears Hook to Coenties Slip, and from thence, by Whitehall, northward. What do you see? Posted like silent sentinels all around the town, stand thousands upon thousands of mortal men fixed in ocean reveries.</p>
<p>${page(3)}But look! here come more crowds, pacing straight for the water, and seemingly bound for a dive. Strange! Nothing will content them but the extremest limit of the land; loitering under the shady lee of yonder warehouses will not suffice.</p>`,
  ],
  [
    'The Spouter-Inn',
    `<p>${page(4)}Entering that gable-ended Spouter-Inn, you found yourself in a wide, low, straggling entry with old-fashioned wainscots, reminding one of the bulwarks of some condemned old craft.</p>
<p>Upon waking next morning about daylight, I found Queequeg thrown over me in the most loving and affectionate manner. You had almost thought I had been his wife. The counterpane was of patchwork, full of odd little parti-coloured squares and triangles.</p>
<p>${page(5)}Queequeg was a native of Rokovoko, an island far away to the West and South. It is not down in any map; true places never are.</p>
<p>His father was a High Chief, a King; his uncle a High Priest; and on the maternal side he boasted aunts who were the wives of unconquerable warriors.</p>`,
  ],
  [
    'A Bosom Friend',
    `<p>${page(6)}Returning to the Spouter-Inn from the Chapel, I found Queequeg there quite alone; he having left the Chapel before the benediction some time. He was sitting on a bench before the fire, with his feet on the stove hearth.</p>
<p>With much interest I sat watching him. Savage though he was, and hideously marred about the face, his countenance yet had a something in it which was by no means disagreeable. You cannot hide the soul.</p>
<p>${page(7)}As I sat there in that now lonely room; the fire burning low, in that mild stage when, after its first intensity has warmed the air, it then only glows to be looked at; I began to be sensible of strange feelings.</p>`,
  ],
  [
    'Epilogue',
    `<p>${page(8)}The drama is done. It so chanced that Ishmael floated on the margin of the ensuing scene, and in full sight of it, buoyed up by a coffin, until a sail drew near.</p><p>It was the devious-cruising Rachel, that in her retracing search after her missing children, only found another orphan. ${ENDING}.</p>`,
  ],
];
const files = chapters.map((_, i) => `part-${i + 1}.xhtml`);
const html = (title, body) =>
  `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>${title}</title><style>p{margin:0;text-indent:1.2em}h1+p{text-indent:0}h1{text-align:center;font-weight:400;margin:2em 0 1.5em}</style></head><body>${body}</body></html>`;
const pages = chapters.flatMap(([, body], i) =>
  [...body.matchAll(/id="p(\d+)"/g)].map(([, n]) => `<li><a href="${files[i]}#p${n}">${n}</a></li>`),
);
export const TITLE = 'The Spouter-Inn';
export function spouter(target) {
  const item = (file, i) => `<item id="c${i}" href="${file}" media-type="application/xhtml+xml"/>`;
  const book = {
    mimetype: 'application/epub+zip',
    'META-INF/container.xml':
      '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    'book.opf': `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${TITLE}</dc:title><dc:identifier id="id">urn:uuid:5c1a2d5e-0000-4000-8000-0000000000e2</dc:identifier><dc:language>en</dc:language><dc:creator>Herman Melville</dc:creator></metadata><manifest><item id="nav" properties="nav" href="nav.xhtml" media-type="application/xhtml+xml"/>${files.map(item).join('')}</manifest><spine>${files.map((_, i) => `<itemref idref="c${i}"/>`).join('')}</spine></package>`,
    'nav.xhtml': html(
      'Contents',
      `<nav epub:type="toc"><ol>${chapters.map(([name], i) => `<li><a href="${files[i]}">${name}</a></li>`).join('')}</ol></nav><nav epub:type="page-list"><ol>${pages.join('')}</ol></nav>`,
    ),
    ...Object.fromEntries(
      chapters.map(([name, body], i) => [files[i], html(name, `<h1>${name}</h1>${body}`)]),
    ),
  };
  const bytes = Object.fromEntries(Object.entries(book).map(([name, text]) => [name, Buffer.from(text)]));
  writeFileSync(target, zipSync(bytes, { level: 0 }));
}
