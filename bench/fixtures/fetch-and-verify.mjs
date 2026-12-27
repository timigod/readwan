#!/usr/bin/env node
/**
 * Fills bench/fixtures/cache/ and verifies every file against bench/fixtures/manifest.json.
 *
 *   node bench/fixtures/fetch-and-verify.mjs --synthetic-only   offline, deterministic
 *   node bench/fixtures/fetch-and-verify.mjs --all              also downloads the open-licensed works
 *   ... --all --refresh                                         ignores the cache and downloads everything again
 */
import { buildSynthetic } from './generate-synthetic.mjs';
import { goldenMismatches, inspect } from './lib/inspect.ts';
import { buildReal, checkLicense } from './lib/real.ts';
import { assertPinned, loadManifest, readCached, writeCache } from './lib/registry.ts';

const args = process.argv.slice(2);
const known = ['--synthetic-only', '--all', '--refresh'];
if (args.some((a) => !known.includes(a)) || args.includes('--all') === args.includes('--synthetic-only')) {
  console.error('Usage: fetch-and-verify.mjs --synthetic-only | --all [--refresh]');
  process.exit(2);
}

async function verifyReal(fixture) {
  const cached = args.includes('--refresh') ? undefined : readCached(fixture);
  if (!cached) await checkLicense(fixture);
  const bytes = cached ?? (await buildReal(fixture));
  assertPinned(fixture, bytes);
  const wrong = goldenMismatches(fixture.golden, inspect(fixture.format, bytes));
  if (wrong.length) throw new Error(`${fixture.id}: ${wrong.join('; ')}`);
  if (!cached) writeCache(fixture.path, bytes);
  return cached ? 'cached' : 'fetched';
}

const started = performance.now();
let failed = 0;
const report = (state, f) => console.log(`${state.padEnd(9)} ${f.id.padEnd(34)} ${f.license.padEnd(14)} ${f.sha256}`);

for (const f of buildSynthetic()) report('generated', f);
if (args.includes('--all')) {
  const real = loadManifest().fixtures.filter((f) => f.sourceUrl !== 'synthetic');
  const results = await Promise.allSettled(real.map(verifyReal));
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') return report(result.value, real[i]);
    failed++;
    console.error(`FAILED    ${real[i].id}: ${result.reason.message}${result.reason.cause ? ` (${result.reason.cause.message})` : ''}`);
  });
}
console.log(`${failed ? `${failed} fixture(s) FAILED` : 'All fixtures verified'} in ${((performance.now() - started) / 1000).toFixed(1)} s.`);
process.exitCode = failed ? 1 : 0;
