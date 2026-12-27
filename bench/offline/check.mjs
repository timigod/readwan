/** Collects named results, so one failure does not hide the others. */
export class Checks {
  results = [];
  constructor(suite, browser) {
    this.suite = suite;
    this.browser = browser;
  }
  expect(name, passed, detail = '') {
    this.results.push({ name, passed: Boolean(passed), detail: passed ? '' : String(detail).slice(0, 600) });
  }
  equal(name, actual, expected) {
    this.expect(name, JSON.stringify(actual) === JSON.stringify(expected),
      `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
  /**
   * Playwright's `evaluate` has no timeout; a stuck page must not hang the run. This
   * is no measure of speed, so there is plenty of room for a busy computer.
   */
  async within(expectedSeconds, name, run) {
    const seconds = expectedSeconds * 4;
    let timer;
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`did not finish in ${seconds}s`)), seconds * 1000);
    });
    try {
      return await Promise.race([run(), limit]);
    } catch (error) {
      this.expect(name, false, error.stack ?? error.message);
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }
}
