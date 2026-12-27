/** After the build: the page's words go into its HTML, addresses into the text files, licences beside them. */
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const dist = join(root, 'dist');
const read = (...path) => readFileSync(join(root, ...path), 'utf8');
const { render, IMAGE, REPO, SITE } = await import(join(root, 'dist-ssr/server.js'));

const html = read('dist/index.html');
if (!html.includes('<!--app-->')) throw new Error('index.html has lost its place for the page');
writeFileSync(join(dist, 'index.html'), html.replace('<!--app-->', () => render()));

for (const file of ['install.md', 'llms.txt'])
  writeFileSync(join(dist, file), read('dist', file).replaceAll('{{REPO}}', REPO).replaceAll('{{IMAGE}}', IMAGE).replaceAll('{{SITE}}', SITE));

const fonts = '../design-system/fonts';
const parts = [
  ['Stageshow, the animation kit', read('src/stageshow/LICENSE')],
  ...['react', 'react-dom', 'scheduler'].map((name) => [name, read('node_modules', name, 'LICENSE')]),
  ...readdirSync(join(root, fonts))
    .filter((file) => file.startsWith('LICENSE'))
    .map((file) => [file.replace(/^LICENSE-|\.txt$/g, '') + ' typeface', read(fonts, file)]),
];
writeFileSync(join(dist, 'licenses.txt'), parts.map(([name, text]) => `${name}\n${'='.repeat(name.length)}\n\n${text.trim()}\n`).join('\n\n'));
rmSync(join(root, 'dist-ssr'), { recursive: true });
console.log('Page finished in dist/');
