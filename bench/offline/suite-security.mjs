// A hostile book against each layer on its own, plus a control that proves the
// detectors work.
import { EVIL, HOSTILE_HEAD, HOSTILE_MARKUP } from './fixtures.mjs';
import { Checks } from './check.mjs';
import { downloadBook, openApp, openBook, openBrowser, rendererFrame, startServers } from './harness.mjs';

/** Watches a whole browser for script execution and requests that leave the machine. */
async function watch(browser, servers) {
  const local = [servers.appOrigin, servers.rendererOrigin];
  const seen = { requests: [], reachedNetwork: [], scripts: [] };
  browser.context.on('request', (request) => {
    const url = request.url();
    if (/^https?:/.test(url) && !local.some((origin) => url.startsWith(origin))) seen.requests.push(url);
  });
  // anything that gets as far as the network stack ends here
  await browser.context.route((url) => /^https?:$/.test(url.protocol) && !local.includes(url.origin), (route) => {
    seen.reachedNetwork.push(route.request().url());
    return route.abort();
  });
  browser.context.on('console', (message) => {
    if (message.text().startsWith('PWNED')) seen.scripts.push(message.text());
  });
  await browser.context.addInitScript(() => {
    addEventListener('message', ({ data }) => {
      if (typeof data === 'string' && data.startsWith('PWNED')) console.log(`PWNED message: ${data}`);
    });
  });
  // A frame the policy blocked never gets a script context, and `evaluate` waits for one.
  seen.scan = (page) => Promise.all(page.frames().map(async (frame) => {
    const found = await Promise.race([
      frame.evaluate(() => globalThis.PWNED === true || document.title === 'PWNED').catch(() => false),
      new Promise((resolve) => setTimeout(resolve, 1_500, false)),
    ]);
    if (found) seen.scripts.push(`global in ${frame.url()}`);
  }));
  return seen;
}

const RAW = `<!doctype html><html><head>${HOSTILE_HEAD.replace(/<meta[^>]*refresh[^>]*>/, '').replace(/<base[^>]*>/, '')}</head>
  <body onload="globalThis.PWNED = true; console.log('PWNED body onload')">${HOSTILE_MARKUP}</body></html>`;

export async function runSecurity(name, { library }) {
  const checks = new Checks('security', name);
  const servers = await startServers({ library });
  const browser = await openBrowser(name);
  const totals = {};
  try {
    const seen = await watch(browser, servers);
    const page = await openApp(browser, servers);
    const renderer = rendererFrame(page, 'epub');

    await checks.within(25, 'hostile book', async () => {
    // 1. The product path: every chapter of the hostile book, and taps on its links
    await downloadBook(page, 'hostile');
    await openBook(page, 'hostile');
    const chapters = [];
    for (let i = 0; i < 5; i += 1) {
      await renderer.evaluate((index) => globalThis.readwanRenderer.current.view.goTo(index), i);
      await page.waitForTimeout(120);
      await seen.scan(page);
      const chapter = await renderer.evaluate(() => {
        const { index, doc } = globalThis.readwanRenderer.current.view.renderer.getContents()[0];
        const elements = [...doc.querySelectorAll('*')];
        return {
          index,
          scripts: elements.filter((el) => el.localName === 'script').length,
          handlers: elements.flatMap((el) => [...el.attributes]).filter((a) => /^on/i.test(a.name)).length,
          remote: elements.filter((el) => el.localName !== 'a').flatMap((el) => [...el.attributes])
            .filter((a) => /evil\.example/.test(a.value)).map((a) => `${a.name}=${a.value}`),
          // the reader adds one empty <style> in front after loading
          policyFirst: [...doc.head.children].slice(0, 2).some((el) => el.getAttribute('http-equiv') === 'Content-Security-Policy'),
          text: doc.documentElement.textContent.length,
        };
      });
      chapters.push(chapter);
    }
    checks.equal('every chapter still opens', chapters.map((c) => c.index), [0, 1, 2, 3, 4]);
    checks.expect('readable text survives', chapters.every((c) => c.text > 10), JSON.stringify(chapters));
    checks.equal('no script elements remain', chapters.map((c) => c.scripts), [0, 0, 0, 0, 0]);
    checks.equal('no event handler attributes remain', chapters.map((c) => c.handlers), [0, 0, 0, 0, 0]);
    // the only trace allowed is the obfuscated CSS that the policy has to stop
    checks.equal('no remote addresses remain in attributes', chapters.flatMap((c) => c.remote), []);
    checks.equal('the policy comes first in every page', chapters.map((c) => c.policyFirst), [true, true, true, true, true]);

    await renderer.evaluate(() => globalThis.readwanRenderer.current.view.goTo(0));
    const before = page.context().pages().length;
    const linkInfo = await renderer.evaluate(() => {
      const { doc } = globalThis.readwanRenderer.current.view.renderer.getContents()[0];
      const links = ['js-link', 'spaced-js-link', 'web-link'].map((id) => doc.getElementById(id));
      const hrefs = links.map((a) => a.getAttribute('href'));
      for (const link of links) link.click();
      doc.querySelector('button')?.click();
      return hrefs;
    });
    await page.locator('#confirm').waitFor({ timeout: 45_000 });
    checks.equal('script links lose their address', linkInfo.slice(0, 2), [null, null]);
    checks.equal('the app asks before leaving', await page.locator('#question').textContent(), 'Open example.org in a new tab?');
    await page.locator('#confirm button[value=no]').click();
    checks.equal('nothing opened by itself', page.context().pages().length, before);
    await seen.scan(page);

    totals.scriptsExecuted = seen.scripts.length;
    totals.externalRequests = seen.requests.length + seen.reachedNetwork.length;
    checks.equal('0 scripts ran', seen.scripts, []);
    checks.equal('0 external requests were attempted', seen.requests, []);
    checks.equal('0 external requests reached the network', seen.reachedNetwork, []);
    // before the next part, whose blocked attempts are themselves reported as errors
    checks.equal('no unhandled errors in the app', page.problems.filter((p) => !/ResizeObserver/.test(p)), []);
    });

    await checks.within(12, 'renderer reach', async () => {
    // 2. What the renderer page itself can reach
    const reach = await renderer.evaluate(async (appOrigin) => {
      const attempt = (run) => Promise.resolve().then(run).then(() => 'allowed', () => 'blocked');
      return {
        cookie: document.cookie,
        api: await attempt(() => fetch(`${appOrigin}/api/library`, { credentials: 'include' })),
        ownOrigin: await attempt(() => fetch('/epub.html')),
        parentDocument: await attempt(() => parent.document.body),
        topNavigation: await attempt(() => { top.location.href = 'about:blank'; throw new Error('no effect'); }),
        popup: globalThis.open('about:blank') === null ? 'blocked' : 'allowed',
      };
    }, servers.appOrigin);
    checks.equal('the book page reaches nothing', reach, {
      cookie: '', api: 'blocked', ownOrigin: 'blocked', parentDocument: 'blocked', topNavigation: 'blocked', popup: 'blocked',
    });
    checks.equal('no cookie was ever sent to the book page',
      servers.rendererRequests.filter((r) => r.cookie !== null), []);
    checks.expect('the app does have a session cookie',
      (await browser.context.cookies(servers.appOrigin)).some((c) => c.name === 'session'), 'no session cookie');
    const outsider = await browser.context.newPage();
    await outsider.setContent(`<iframe src="${servers.rendererOrigin}/epub.html"></iframe>`);
    await outsider.waitForTimeout(400);
    const framed = outsider.frames().at(-1);
    checks.expect('other sites cannot embed the book page',
      !(await framed.evaluate(() => Boolean(globalThis.readwanRenderer)).catch(() => false)), 'it loaded');
    await outsider.close();
    });

    await checks.within(12, 'policy alone', async () => {
    // 3. The policy alone: the same markup, not sanitized, scripts allowed by the sandbox
    const baseline = { scripts: seen.scripts.length, network: seen.reachedNetwork.length };
    await renderer.evaluate(async (markup) => {
      const iframe = document.createElement('iframe');
      iframe.setAttribute('sandbox', 'allow-same-origin allow-scripts');
      const { PUBLICATION_CSP } = globalThis.readwanRenderer;
      const html = markup.replace('<head>', `<head><meta http-equiv="Content-Security-Policy" content="${PUBLICATION_CSP}">`);
      iframe.src = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
      document.body.append(iframe);
      // not `load`: WebKit holds it back while blocked subframes are pending
      while (!iframe.contentDocument?.querySelector('details')) await new Promise((resolve) => setTimeout(resolve, 20));
      iframe.contentDocument.getElementById('js-link').click();
      await new Promise((resolve) => setTimeout(resolve, 500));
      globalThis.rawResult = { pwned: iframe.contentWindow.PWNED === true };
    }, RAW);
    await seen.scan(page);
    checks.equal('policy alone: 0 scripts ran', seen.scripts.slice(baseline.scripts), []);
    checks.equal('policy alone: nothing reached the network', seen.reachedNetwork.slice(baseline.network), []);
    });

    await checks.within(12, 'control', async () => {
    // 4. Control: the same markup with no protection must set off both detectors
    const control = await browser.context.newPage();
    await control.goto(`${servers.appOrigin}/assets/none`).catch(() => {});
    const start = { scripts: seen.scripts.length, network: seen.reachedNetwork.length };
    await control.setContent(RAW, { waitUntil: 'commit' }).catch(() => {});
    await control.waitForTimeout(800);
    await seen.scan(control);
    totals.controlScripts = seen.scripts.length - start.scripts;
    totals.controlRequests = seen.reachedNetwork.length - start.network;
    checks.expect('control: scripts are detected without protection', totals.controlScripts > 3, totals.controlScripts);
    checks.expect('control: requests are detected without protection', totals.controlRequests > 5, totals.controlRequests);
    checks.expect('control: hostile host is the one detected', seen.reachedNetwork.some((u) => u.startsWith(EVIL)), 'none');
    });
  } catch (error) {
    checks.expect('suite finished', false, error.stack);
  } finally {
    await browser.close();
    await servers.close();
  }
  return { checks: checks.results, totals };
}
