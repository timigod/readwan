import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { components as list, license, notices } from '../notices.mjs';

const app = resolve(import.meta.dirname, '..');
const installed = existsSync(resolve(app, 'node_modules/pdfjs-dist')) || 'web/app is not installed';
const built = existsSync(resolve(app, 'dist/assets')) || 'web/app is not built';
const skip = (ready: true | string) => (ready === true ? false : ready);

const components = () => list() as [string, string[]][];
function complete(text: string) {
  for (const [name, files] of components()) {
    assert(files.length, name);
    for (const file of files) {
      assert(license(file).length > 400, file);
      assert(text.includes(license(file)), `${name}: ${file}`);
    }
  }
  for (const owner of [
    'Gildas Lormeau',
    'Aditya Yadav',
    'Matthew Miller',
    'Paul Miller',
    'John Factotum',
    'Version 2.0, January 2004',
    'SIL OPEN FONT LICENSE',
    'WordNet 3.0 Copyright 2006 by Princeton University.  All rights reserved.',
  ])
    assert(text.includes(owner), owner);
}

test('every shipped package and font has its whole license in the notices', { skip: skip(installed) }, () => {
  const { dependencies } = JSON.parse(readFileSync(resolve(app, 'package.json'), 'utf8'));
  const shipped = components();
  const names = shipped.map(([name]) => name);
  for (const name of Object.keys(dependencies)) assert(names.includes(name), name + ' has no notice');
  const licenses = readdirSync(resolve(app, '../design-system/fonts')).filter((f) => f.startsWith('LICENSE'));
  assert.equal(licenses.length, 4);
  for (const file of licenses)
    assert(
      shipped.some(([, files]) => String(files).includes(file)),
      file,
    );
  complete(notices());
});
test('the built app carries them', { skip: skip(installed) || skip(built) }, () => {
  complete(readFileSync(resolve(app, 'dist/assets/THIRD-PARTY-NOTICES.txt'), 'utf8'));
});
test('the project license is the whole Apache License, not a pointer to it', () => {
  const text = readFileSync(resolve(app, '../../LICENSE-APACHE'), 'utf8');
  for (const part of ['1. Definitions.', '9. Accepting Warranty', 'END OF TERMS AND CONDITIONS', 'APPENDIX'])
    assert(text.includes(part), part);
});
