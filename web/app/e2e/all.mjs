// Every browser suite. The parts share nothing but the built server, so they run side by side.
import { execFile } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { build, env } from './harness.mjs';

build();
env.READWAN_BUILT = '1';
const parts = [
  ['daily-driver-gate.mjs'],
  ...['chromium', 'webkit'].flatMap((browser) => [
    ['reader-reality.mjs', browser],
    ['repairs.mjs', browser],
    ['real-world-feel.mjs', browser],
    ['finish.mjs', browser],
    ...[390, 768, 1280].flatMap((width) => [
      ['app.e2e.mjs', `${browser}-${width}`],
      ['acquire.mjs', `${browser}-${width}`],
      ['companion.mjs', `${browser}-${width}`],
    ]),
    ['acquire.mjs', `${browser}-without`],
  ]),
  ['app.e2e.mjs', 'friends'],
  ['local.mjs'],
  ['image.mjs'],
];
const total = parts.length;
let passed = 0;
await Promise.all(
  Array.from({ length: Math.max(1, Math.min(5, Math.floor(availableParallelism() / 4))) }, async () => {
    while (parts.length) {
      const [file, ...args] = parts.shift();
      await new Promise((done) =>
        execFile('node', ['e2e/' + file, ...args], { env, maxBuffer: 2 ** 26 }, (error, stdout, stderr) => {
          console.log(`${error ? 'FAIL' : 'PASS'} ${file} ${args}\n${stdout}${error ? stderr : ''}`);
          if (!error) passed++;
          done();
        }),
      );
    }
  }),
);
console.log(`${passed} of ${total} suites passed`);
if (passed !== total) process.exitCode = 1;
