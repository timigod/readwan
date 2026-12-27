// The full license text of everything the built web app ships that Readwan did not write.
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const modules = 'web/app/node_modules/';
const pdf = modules + 'pdfjs-dist/';
const fonts = 'web/design-system/fonts/';
const inside = (folder) =>
  readdirSync(resolve(root, folder))
    .filter((name) => /^LICENSE/.test(name))
    .sort()
    .map((name) => folder + name);

/** What it is, and the license files it came with. Looks in the packages, so install them first. */
export const components = () => [
  ['@zip.js/zip.js', [modules + '@zip.js/zip.js/LICENSE']],
  ['image-size', [modules + 'image-size/LICENSE']],
  ['@simplewebauthn/browser', [modules + '@simplewebauthn/browser/LICENSE.md']],
  ['@noble/hashes', [modules + '@noble/hashes/LICENSE']],
  ['Princeton WordNet 3.0', ['web/app/public/assets/dictionaries/WordNet-3.0-LICENSE.txt']],
  ['foliate-js', ['packages/foliate-fork/LICENSE']],
  // Its fonts, character maps, color profiles and decoders come from other projects.
  [
    'pdfjs-dist',
    ['', 'cmaps/', 'iccs/', 'standard_fonts/', 'wasm/'].flatMap((folder) => inside(pdf + folder)),
  ],
  ['Atkinson Hyperlegible', [fonts + 'LICENSE-atkinson-hyperlegible.txt']],
  ['Inter', [fonts + 'LICENSE-inter.txt']],
  ['Literata', [fonts + 'LICENSE-literata.txt']],
  ['Newsreader', [fonts + 'LICENSE-newsreader.txt']],
];
export const license = (file) => readFileSync(resolve(root, file), 'utf8').replace(/\n$/, '');

export function notices() {
  const line = '='.repeat(78);
  return (
    'Third-party software, data and fonts in the Readwan web app\n\n' +
    components()
      .flatMap(([name, files]) =>
        files.map((file) => `${line}\n${name}\n${file.split('/').at(-1)}\n${line}\n\n${license(file)}\n`),
      )
      .join('\n')
  );
}
