// 1,000 seeded stories against the browser's real IndexedDB and OPFS.
import fs from 'node:fs';
import { openBrowser, startServers } from './harness.mjs';

const REQUIRED = [
  'two-tab-download', 'download-crash-writing', 'download-crash-at', 'download-quota', 'download-corrupt',
  'download-truncated', 'quota-while-saving', 'clock-skew-48h', 'concurrent-body-edits', 'concurrent-edit-and-delete',
  'duplicate-request', 'late-request', 'late-response', 'lost-ack', 'lost-request', 'two-syncs-at-once',
  'account-switch', 'sign-out', 'sign-out-refused', 'wipe-and-restore',
];
const REPEATED = 12;

// These stories make thousands of durable writes. Keeping the profile in memory
// changes how long a flush takes, not what the storage code does.
const profileRoot = fs.existsSync('/dev/shm') ? '/dev/shm' : undefined;

/** One browser process working through a list of seeds, recycled periodically so WebKit profiles stay small. */
async function runProcess(name, servers, jobs) {
  const results = [];
  const limit = name === 'webkit' ? 50 : Infinity;
  let browser;
  let page;
  let handled = 0;
  const open = async () => {
    browser = await openBrowser(name, {}, profileRoot);
    page = await browser.context.newPage();
    await page.goto(`${servers.appOrigin}/fault.html`);
    await page.locator('body[data-ready=true]').waitFor({ state: 'attached', timeout: 20_000 });
    handled = 0;
  };
  const close = async () => {
    if (!browser) return;
    const current = browser;
    browser = undefined;
    page = undefined;
    await current.close();
  };
  let crashes = 0;
  try {
    await open();
    for (const { seeds, sabotage = null } of jobs) {
      // in slices, so a stuck story is reported instead of hanging the run
      for (let i = 0; i < seeds.length; i += 5) {
        if (handled >= limit) {
          await close();
          await open();
        }
        const slice = seeds.slice(i, i + 5);
        for (let attempt = 0; ; attempt++) {
          let timer;
          const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${name}: seeds ${slice[0]}-${slice.at(-1)} did not finish`)), 90_000);
          });
          try {
            const run = page.evaluate(([s, how]) => globalThis.runSeeds(s, how), [slice, sabotage]);
            results.push(...(await Promise.race([run, timeout])).map((result) => ({ ...result, sabotage })));
            clearTimeout(timer);
            handled += slice.length;
            break;
          } catch (error) {
            clearTimeout(timer);
            const closed = name === 'webkit' && /Target page, context or browser has been closed/.test(String(error?.message ?? error));
            if (!closed || attempt >= 2 || crashes >= 5) throw error;
            crashes += 1;
            console.warn(`     ${name}: WebProcess crashed on seeds ${slice[0]}-${slice.at(-1)} (recovery ${crashes}/5), reopening fresh browser`);
            await close().catch(() => {});
            await open();
          }
        }
      }
    }
    return results;
  } finally {
    await close().catch(() => {});
  }
}

export async function runFaults(name, { seeds, processes }) {
  const servers = await startServers();
  const started = performance.now();
  try {
    const workers = name === 'webkit' ? Math.min(processes, 2) : processes;
    const lists = Array.from({ length: Math.min(workers, seeds.length) }, () => []);
    seeds.forEach((seed, i) => lists[i % lists.length].push(seed));
    // the same seed must tell the same story, or a failure could not be replayed
    lists[0].push(...seeds.slice(0, REPEATED));
    const all = (await Promise.all(lists.map((list) => runProcess(name, servers, [{ seeds: list }])))).flat();

    const results = new Map();
    const unrepeatable = [];
    for (const result of all) {
      const earlier = results.get(result.seed);
      if (earlier && earlier.digest !== result.digest) unrepeatable.push(result.seed);
      results.set(result.seed, result);
    }
    const sum = (key) => {
      const total = {};
      for (const result of results.values()) {
        for (const [k, v] of Object.entries(result[key])) total[k] = (total[k] ?? 0) + v;
      }
      return total;
    };
    const total = (key) => [...results.values()].reduce((n, result) => n + result[key], 0);
    const faults = sum('faults');
    return {
      seeds: results.size,
      seconds: Math.round((performance.now() - started) / 1000),
      mutations: total('mutations'),
      violations: sum('violations'),
      faults,
      missing: seeds.length >= 200 ? REQUIRED.filter((fault) => !faults[fault]) : [],
      unrepeatable,
      unsentAtWipe: total('unsentAtWipe'),
      replacedConflictBodies: total('replacedConflictBodies'),
      details: all.flatMap((result) => result.details).slice(0, 40),
    };
  } finally {
    await servers.close();
  }
}

/** Break each promise on purpose; returns the checks that failed to notice. */
export async function runFaultControls(name, { processes }) {
  const servers = await startServers();
  try {
    const expected = {
      'ack-without-applying': 'lostAckedMutations',
      'apply-repeats-again': 'duplicateCommittedMutations',
      'edits-undo-deletion': 'resurrectedHighlights',
      'old-answers-overwrite-new': 'divergentReplicas',
      'accounts-share-storage': 'crossAccountExposure',
      'list-before-verifying': 'brokenPublications',
      'never-clean-up': 'strayFiles',
      'outbox-in-second-transaction': 'halfAppliedMutations',
      'wall-clock-event-ids': 'clockSkewReorderings',
    };
    const lists = Array.from({ length: processes }, () => []);
    Object.keys(expected).forEach((sabotage, i) => lists[i % processes].push({ sabotage, seeds: [1, 2, 3, 4] }));
    const results = (await Promise.all(lists.map((jobs) => runProcess(name, servers, jobs)))).flat();
    const caught = Object.fromEntries(
      Object.entries(expected).map(([sabotage, violation]) => [
        sabotage,
        results.filter((r) => r.sabotage === sabotage).reduce((n, r) => n + r.violations[violation], 0),
      ]),
    );
    return { caught, unnoticed: Object.keys(caught).filter((sabotage) => caught[sabotage] === 0) };
  } finally {
    await servers.close();
  }
}
