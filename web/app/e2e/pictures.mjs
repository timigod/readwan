// Every view of finding, asking and following, as pictures to look at: each at three sizes, on paper
// and on black. `node e2e/acquire.mjs pictures <folder>`, with a width behind it for one size only.
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { check } from './check.mjs';
import { toLibrary } from './harness.mjs';

export async function capture({ folder, opened, visitor, api, sizes }) {
  mkdirSync(folder, { recursive: true });
  const home = await opened('pictures');
  const { world } = home;
  for (const title of ['Middlemarch', 'Walden']) world.copies.set(title, [1]);
  world.copies.set('Harbour Cat', [1]);
  const browser = await chromium.launch();
  const problems = [];
  try {
    const seats = await Promise.all(
      sizes.map(async ([width, height]) => {
        const size = { width, height };
        const seat = { width };
        for (const who of ['friend', 'owner']) {
          seat[who] = await visitor(browser, size, home, who, problems);
          seat[who].width = width;
        }
        return seat;
      }),
    );
    /** The same moment at every size, in both themes, held to the same rules as the walks. */
    const each = (who, fn) => Promise.all(seats.map((seat) => fn(seat[who])));
    async function save(p, name) {
      await check(p).catch((e) => problems.push(`${name} ${p.width} ${e.message}`));
      for (const theme of ['paper', 'oled-dark']) {
        await p.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
        await p.screenshot({ path: resolve(folder, `${name}-${p.width}-${theme}.png`) });
      }
      await p.evaluate(() => (document.documentElement.dataset.theme = 'paper'));
    }
    const view = async (who, name, go = () => {}) => {
      await each(who, async (p) => {
        await go(p);
        // Covers fade in on their own time.
        await p.waitForTimeout(500);
        await save(p, name);
      });
      console.log(name);
    };
    const ask = async (who, provider, id, spans) => {
      const [p] = seats.map((seat) => seat[who]);
      const { body } = await api(p, `discover/work/${provider}/${id}`);
      for (const span of spans)
        await api(p, 'acquire/requests', 'POST', { workId: body.workId, ...(span && { span }) });
      return body.workId;
    };
    const down = (p) => p.locator('.scroll').evaluate((el) => el.scrollTo(0, el.scrollHeight));
    const close = (p) => p.keyboard.press('Escape');
    const more = async (p) => {
      await p.tab('Find');
      await p.locator('.finder').waitFor();
    };

    await each('friend', async (p) => {
      await p.route('**/api/library', (route) => route.fulfill({ json: { items: [] } }));
      await p.reload();
      await p.getByText('Your shelf is empty').waitFor();
    });
    await view('friend', 'reading-empty');
    await view('friend', 'library-empty', (p) => p.tab('Library'));
    await each('friend', async (p) => {
      await p.unroute('**/api/library');
      await p.reload();
      await toLibrary(p);
    });
    await view('friend', 'reading-before');
    await view('friend', 'library', (p) => p.tab('Library'));
    await view('friend', 'library-prompt', (p) => p.locator('.search input').fill('Harbour'));
    await view('friend', 'library-none', (p) => p.locator('.search input').fill('Middlemarch'));
    await view('friend', 'requests-empty', (p) => p.requests());
    await view('friend', 'find-empty', more);
    await view('friend', 'find-waiting', async (p) => {
      await p.route('**/api/discover?*', (route) => setTimeout(() => void route.continue(), 6000));
      await p.locator('.finder input').fill('sea');
      await p.keyboard.press('Enter');
      await p.locator('#found .waiting').waitFor();
    });
    await each('friend', async (p) => {
      await p.unroute('**/api/discover?*', { behavior: 'wait' });
      await p.locator('#found[aria-busy=false]').waitFor();
    });
    await view('friend', 'find-results');
    await view('friend', 'find-results-end', down);
    await view('friend', 'find-comics', (p) => p.format('comic'));
    await each('friend', (p) => p.format(''));
    await view('friend', 'book-request', (p) => p.title('Walden'));
    await each('friend', close);
    await view('friend', 'book-described', (p) => p.title('Moby-Dick'));
    await each('friend', close);
    await view('friend', 'series', (p) => p.title('Night Ferry'));
    await each('friend', close);
    // The server spaces what it asks of this catalogue, and three readers at once have used up the start.
    await each('friend', async (p) => p.setDefaultTimeout(100_000));
    await view('friend', 'series-long', (p) => p.title('Low Orbit'));
    await each('friend', async (p) => p.setDefaultTimeout(24_000));
    await view('friend', 'series-long-end', (p) =>
      p.locator('dialog.work #parts .rows > li:last-child').scrollIntoViewIfNeeded(),
    );
    await each('friend', close);
    await view('friend', 'series-chapters', (p) => p.title('Moonlit Laundry'));
    await each('friend', close);
    await view('friend', 'find-nothing', (p) => p.search('zzz'));
    world.down = true;
    await view('friend', 'find-trouble', (p) => p.search('trouble'));
    world.down = false;

    // Something in every stage: ready, on its way, waiting for an answer, stuck and declined.
    const volume = (n) => ({ kind: 'volume', start: n, end: n });
    await ask('friend', 'open_library', 'OL3W', [undefined]);
    await ask('friend', 'mangaupdates', '72', [volume(4)]);
    await ask('friend', 'mangaupdates', '71', [volume(1), volume(3)]);
    const owner = seats[0].owner;
    await each('owner', (p) => p.requests());
    await view('owner', 'requests-asked');
    const requests = async () => (await api(owner, 'acquire/requests')).body.requests;
    const answer = async (title, start, verb) => {
      const r = (await requests()).find((r) => r.title === title && r.span.start === start);
      await api(owner, `acquire/requests/${r.id}/${verb}`, 'POST');
      return r.id;
    };
    const until = async (id, stage) => {
      while ((await requests()).find((r) => r.id === id).stage !== stage)
        await new Promise((done) => setTimeout(done, 300));
    };
    await until(await answer('Middlemarch', 1, 'approve'), 'Ready to read');
    await until(await answer('Night Ferry', 4, 'approve'), 'Needs attention');
    await answer('Harbour Cat', 3, 'decline');
    const release = world.hold('fetch');
    await ask('owner', 'open_library', 'OL4W', [undefined]);
    await until((await requests()).find((r) => r.title === 'Walden').id, 'Downloading');
    await ask('friend', 'open_library', 'OL5W', [undefined]);
    for (const [who, id, policy] of [
      ['friend', '73', 'ongoing_only'],
      ['owner', '74', 'ongoing_only'],
      ['owner', '71', 'pilot_rolling'],
    ])
      await api(seats[0][who], 'acquire/follows', 'POST', {
        workId: await ask(who, 'mangaupdates', id, []),
        policy,
      });
    await view('friend', 'reading-coming', async (p) => {
      await p.tab('Library');
      await p.tab('Reading');
      await p.locator('#coming').getByText('Needs attention').waitFor();
      await p.locator('#coming').scrollIntoViewIfNeeded();
    });
    await view('owner', 'reading-coming-owner', async (p) => {
      await p.tab('Reading');
      await p.locator('#coming').getByText('Downloading').waitFor();
    });
    await view('friend', 'requests-friend', (p) => p.requests());
    await view('friend', 'requests-friend-end', down);
    await view('owner', 'requests-owner', (p) => p.requests());
    await view('owner', 'requests-owner-end', down);
    await view('owner', 'account', async (p) => {
      await p.tab('Account');
      await p.locator('[data-key=arrivals] small').waitFor();
      await p.locator('[data-key=arrivals]').scrollIntoViewIfNeeded();
    });
    await each('owner', more);
    await each('owner', (p) => p.search('sea'));
    await view('owner', 'series-followed', (p) => p.title('Harbour Cat'));
    await view('owner', 'follow-everything', async (p) => {
      await p.locator('dialog.work').getByLabel('How to follow').selectOption('all_released');
      await p.getByText('Get every release?').waitFor();
    });
    await each('owner', (p) => p.press('Cancel', p.locator('dialog').last()));
    await view('owner', 'series-paused', async (p) => {
      const sheet = p.locator('dialog.work');
      const { body } = await api(p, 'acquire/follows');
      const cat = body.follows.find((f) => f.title === 'Harbour Cat');
      await api(p, 'acquire/follows/' + cat.id, 'PATCH', { paused: true });
      await close(p);
      await p.title('Harbour Cat');
      await sheet.getByText('Nothing new comes until you resume.').waitFor();
    });
    await each('owner', close);
    await view('owner', 'book-add', (p) => p.title('The Book of Tea'));
    await each('owner', close);
    await view('owner', 'book-coming', (p) => p.title('Walden'));
    await each('friend', more);
    await each('friend', (p) => p.search('sea'));
    await view('friend', 'series-refused', async (p) => {
      const sheet = await p.title('Low Orbit');
      const refused = sheet.locator('#parts .refusal:not(:empty)');
      for (let n = 1; !(await refused.count()); n++) {
        const reply = p.reply('POST', 'acquire/requests');
        await p.press(`Request Issue #${n}`, sheet);
        if ((await reply).status() === 409) await refused.waitFor();
        else await p.part(`Issue #${n}`).getByText('On the way').waitFor();
      }
    });
    release();
    console.log(problems.length ? problems.join('\n') : 'No problems', '\n' + join(folder));
    if (problems.length) process.exitCode = 1;
  } finally {
    await browser.close();
    await home.close();
  }
}
