// Exercise the three surfaces with the same requests, including completed work.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { answer, book, host, library } from '../e2e/stand-in.mjs';

const site = await host();
try {
  for (const engine of [chromium, webkit]) {
    const browser = await engine.launch();
    try {
      const p = await browser.newPage({ viewport: { width: 393, height: 852 }, hasTouch: true, serviceWorkers: 'block' });
      const errors = [];
      p.on('pageerror', (error) => errors.push(error));
      const volumes = Array.from({ length: 15 }, (_, i) => ({
        id: 'v' + (i + 1), workId: 'solo', title: 'Solo Leveling', formatFamily: 'manga',
        unitKind: 'volume', unitStart: i + 1, unitEnd: i + 1,
        stageCode: i < 13 ? 'needs_attention' : 'downloading',
        stage: i < 13 ? 'Needs attention' : 'Downloading', canRetry: i < 13, canCancel: true,
        updatedAt: Date.now(), coverUrl: '/api/discover/cover/harbour-cat',
      }));
      const ready = { ...volumes[0], id: 'ready', title: 'Finished download', stageCode: 'ready', stage: 'Ready to read',
        editionId: 'done', canRetry: false, canCancel: false };
      const world = library({ requests: [...volumes, ready], books: [book('done', ready.title, 'manga')] });
      await answer(p.context(), world);
      const cancelled = [], retried = [];
      let refused;
      let refreshes = 0;
      p.on('request', (request) => {
        if (request.method() === 'GET' && request.url().endsWith('/acquire/requests')) refreshes++;
      });
      await p.route(/\/acquire\/requests\/v\d+(?:\/retry)?$/, async (route) => {
        const req = route.request();
        const id = new URL(req.url()).pathname.split('/')[4];
        if (req.method() === 'DELETE') {
          cancelled.push(id);
          if (id === refused) return route.fulfill({ status: 409, json: { message: 'Already changed.' } });
          world.requests = world.requests.filter((r) => r.id !== id);
        } else {
          retried.push(id);
          Object.assign(world.requests.find((r) => r.id === id), {
            canRetry: false, stage: 'Downloading', stageCode: 'downloading',
          });
        }
        await route.fulfill({ status: 204 });
      });
      const tab = (name) => p.locator('nav a.tab').getByText(name, { exact: true }).tap();
      const group = p.locator('.request-series');
      const tap = (name) => group.getByRole('button', { name, exact: true }).tap();
      async function inspect(where) {
        await p.locator(where + ' .request-series').waitFor();
        assert.equal(await group.count(), 1);
        assert.match(await group.innerText(), /15 volumes · 13 need attention, 2 downloading/);
        assert.equal(await group.locator('.volumes > li').count(), 0);
        if (process.env.READWAN_SCREENSHOT_DIR && engine === chromium)
          await p.screenshot({ path: process.env.READWAN_SCREENSHOT_DIR + '/' + where.slice(1) + '.png' });
        await tap('Show volumes');
        assert.equal(await group.locator('.volumes > li').count(), 15);
        assert.equal(await group.getByRole('button', { name: 'Cancel', exact: true }).count(), 15);
        assert.equal(await group.getByRole('button', { name: 'Pick another release' }).count(), 13);
        assert(await group.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
        if (process.env.READWAN_SCREENSHOT_DIR && engine === chromium)
          await p.screenshot({ path: process.env.READWAN_SCREENSHOT_DIR + '/' + where.slice(1) + '-open.png' });
        await tap('Hide volumes');
      }
      await p.goto(site.origin + '/#reading');
      await inspect('#coming');
      assert.equal(await p.locator('#coming h2').innerText(), 'On the way');
      assert.equal(await p.locator('#coming > ul > li').count(), 1);
      assert.equal(await p.locator('#coming').getByText(ready.title).count(), 0);
      await group.locator('.cover').tap();
      await inspect('#requests');
      await tab('Library');
      await inspect('.shelf');
      await group.locator('strong').tap();
      await p.locator('#requests .request-series').waitFor();
      await tap('Try all again');
      await p.locator('#requests section').filter({ has: p.getByRole('heading', { name: 'On the way', exact: true }) }).locator('.request-series').waitFor();
      assert.deepEqual(retried.sort(), volumes.slice(0, 13).map((r) => r.id).sort());
      refreshes = 0;
      await tap('Cancel all');
      await group.waitFor({ state: 'detached' });
      assert.equal(refreshes, 1);
      assert.deepEqual(cancelled.sort(), volumes.map((r) => r.id).sort());
      await tab('Reading');
      await p.locator('#coming').waitFor({ state: 'hidden' });
      await tab('Library');
      world.requests.push(volumes[0]);
      await tab('Reading');
      const single = p.locator('#coming .arriving');
      await single.waitFor();
      assert.equal(await group.count(), 0);
      await single.locator('.cover').tap();
      await p.locator('#requests .arrival').filter({ hasText: 'Solo Leveling' }).waitFor();
      // A shelf action must leave uncancellable and failed volumes available.
      world.requests.push(...volumes.slice(1, 4));
      world.requests.find((r) => r.id === 'v4').canCancel = false;
      await tab('Library');
      await group.waitFor();
      await tap('Show volumes');
      const rows = group.locator('.volumes > li');
      await rows.first().getByRole('button', { name: 'Cancel', exact: true }).tap();
      await group.getByText(/^3 volumes/).waitFor();
      assert.equal(cancelled.at(-1), 'v1');
      await tab('Reading');
      await group.waitFor();
      refused = 'v3';
      cancelled.length = 0;
      await tap('Cancel all');
      await group.getByText(/^2 volumes/).waitFor();
      assert.deepEqual(cancelled.sort(), ['v2', 'v3']);
      await tap('Show volumes');
      assert.equal(await rows.count(), 2);
      assert.match(await rows.first().innerText(), /Vol[.] 3/);
      assert.equal(await rows.last().getByRole('button', { name: 'Cancel', exact: true }).count(), 0);
      assert.deepEqual(errors, []);
      console.log('PASS', engine.name(), 'Reading, Library, management, 13 retries, 15 cancellations and single card');
    } finally {
      await browser.close();
    }
  }
} finally {
  await site.close();
}
