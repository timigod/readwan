// Timings taken while other programs fight over the processor say nothing about
// the reader. Wait a while for a quiet moment, and always write down how it was.
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const PRESSURE = '/proc/pressure/cpu';
const QUIET = 20;

/** Share of the last 10 seconds in which something had to wait for a processor. */
export function readPressure() {
  try {
    return Number(/some avg10=([\d.]+)/.exec(fs.readFileSync(PRESSURE, 'utf8'))[1]);
  } catch {
    return null; // not Linux
  }
}

export async function waitForQuiet(seconds) {
  const giveUpAt = Date.now() + seconds * 1000;
  let pressure = readPressure();
  while (pressure !== null && pressure > QUIET && Date.now() < giveUpAt) {
    await sleep(2_000);
    pressure = readPressure();
  }
  return pressure;
}
