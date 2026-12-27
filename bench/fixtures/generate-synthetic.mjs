#!/usr/bin/env node
/**
 * Builds every synthetic fixture into bench/fixtures/cache/ and proves it matches the committed pins.
 *
 *   node bench/fixtures/generate-synthetic.mjs          build and verify
 *   node bench/fixtures/generate-synthetic.mjs --pin    rewrite manifest digests and golden files after a deliberate change
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIXTURES_DIR, MANIFEST_PATH, assertPinned, loadManifest, readJson, sha256, writeCache } from './lib/registry.ts';
import { generateSynthetic } from './lib/synthetic.ts';

/** One line per top-level key and per array row, so golden diffs stay readable. */
function formatGolden(golden) {
  const body = Object.entries(golden).map(([key, value]) => {
    const rows = Array.isArray(value) && value.some((v) => typeof v === 'object');
    const text = rows ? `[\n${value.map((v) => `    ${JSON.stringify(v)}`).join(',\n')}\n  ]` : JSON.stringify(value);
    return `  ${JSON.stringify(key)}: ${text}`;
  });
  return `{\n${body.join(',\n')}\n}\n`;
}

export function buildSynthetic({ pin = false } = {}) {
  const { files, goldens } = generateSynthetic();
  const manifest = pin ? readJson(MANIFEST_PATH) : loadManifest();
  const synthetic = manifest.fixtures.filter((f) => f.sourceUrl === 'synthetic');
  const missing = [...files.keys()].filter((id) => !synthetic.some((f) => f.id === id));
  if (missing.length || synthetic.length !== files.size) throw new Error(`manifest and generator disagree: ${missing.join(', ') || 'extra manifest entries'}`);

  for (const [name, golden] of goldens) {
    const file = path.join(FIXTURES_DIR, 'golden', name);
    const text = formatGolden(golden);
    if (pin) fs.writeFileSync(file, text);
    else if (fs.readFileSync(file, 'utf8') !== text) throw new Error(`golden/${name} does not match the generator`);
  }
  for (const fixture of synthetic) {
    const bytes = files.get(fixture.id);
    if (pin) Object.assign(fixture, { bytes: bytes.length, sha256: sha256(bytes) });
    assertPinned(fixture, bytes);
    writeCache(fixture.path, bytes);
  }
  if (pin) fs.writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`);
  return synthetic;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const built = buildSynthetic({ pin: process.argv.includes('--pin') });
  for (const f of built) console.log(`ok  ${f.id}  ${f.sha256}`);
}
