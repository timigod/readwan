import { createServer } from 'node:https';
import { request } from 'node:http';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

// Disposable loopback TLS and software authenticators. No accounts outside the test instance.
export async function friendWalk({ temp, bin, server, check }) {
  const key = join(temp, 'key.pem'),
    cert = join(temp, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      key,
      '-out',
      cert,
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost',
    ],
    { stdio: 'ignore' },
  );
  let upstream;
  const proxy = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    const proxied = request(upstream + req.url, { method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    proxied.on('error', () => res.destroy());
    req.pipe(proxied);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const origin = 'https://localhost:' + proxy.address().port;
  const browser = await chromium.launch({ args: ['--ignore-certificate-errors'] });
  try {
    const ownerLink = execFileSync(
      bin,
      ['owner-link', '--data-dir', join(temp, 'friends'), '--mode', 'friends', '--public-url', origin],
      { encoding: 'utf8' },
    ).trim();
    upstream = await server(true, origin);
    const errors = [];
    async function register(url, name, replace = false) {
      const context = await browser.newContext({ ignoreHTTPSErrors: true });
      const p = await context.newPage();
      p.setDefaultTimeout(15000);
      p.on('pageerror', (e) => errors.push(e.message));
      const cdp = await context.newCDPSession(p);
      await cdp.send('WebAuthn.enable');
      await cdp.send('WebAuthn.addVirtualAuthenticator', {
        options: {
          protocol: 'ctap2',
          transport: 'internal',
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
          automaticPresenceSimulation: true,
        },
      });
      await p.goto(url);
      await p.locator('#name').fill(name);
      assert.equal(await p.evaluate(() => location.hash), '');
      await check(p);
      const answer = p.waitForResponse((r) => r.url().endsWith('/api/auth/link/finish'));
      await p.getByText('Create Passkey').click();
      assert.equal((await answer).status(), replace ? 409 : 200);
      if (replace) {
        await p.getByText('Replace a device').waitFor();
        await check(p);
        const slot = p.waitForResponse((r) => r.url().endsWith('/api/auth/slot'));
        await p.locator('form button').first().click();
        assert.equal((await slot).status(), 200);
      }
      await p.locator('nav').waitFor();
      return p;
    }
    const account = (p) => p.locator('nav').getByText('Account', { exact: true }).click();
    const owner = await register(ownerLink, 'Test Owner');
    await account(owner);
    await owner.getByText('Friends & invites').click();
    await owner.getByText('Create invite').click();
    await owner.getByText('Enter a name to create an invite.').waitFor();
    await owner.locator('form input').fill('Test Friend');
    const invite = owner.waitForResponse((r) => r.url().endsWith('/api/owner/invites') && r.status() === 201);
    await owner.getByText('Create invite').click();
    let friend = await register((await (await invite).json()).url, 'Test Friend');
    await owner.locator('dialog button').first().click();
    // The list follows what happened elsewhere, without a visit to another screen.
    await owner.getByText('Test Friend', { exact: true }).waitFor();
    await account(friend);
    assert.equal(await friend.getByText('Friends & invites').count(), 0);
    await friend.getByText('Sign out').click();
    await friend.locator('.plate').waitFor();
    await friend.waitForFunction(() => !localStorage.getItem('readwan-locked'));
    await friend.getByText('Sign in with Passkey').click();
    await friend.locator('nav').waitFor();
    await owner.locator('[data-key=back]').click();
    await owner.getByText('Friends & invites').click();
    const limit = owner.waitForResponse((r) => r.url().endsWith('/limit'));
    await owner.getByLabel('Device limit').selectOption('1');
    assert.equal((await limit).status(), 204);
    await check(owner);
    await account(friend);
    const pairing = friend.waitForResponse((r) => r.url().endsWith('/api/account/add-device'));
    await friend.getByText('Add a device', { exact: true }).click();
    await friend.locator('dialog img').waitFor();
    const old = friend;
    friend = await register((await (await pairing).json()).url, 'Test Friend', true);
    await old.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await old.locator('.plate').waitFor();
    const renamed = friend.waitForResponse((r) => r.url().endsWith('/api/account/name'));
    await account(friend);
    await friend.locator('input[name=name]').fill('Renamed Friend');
    await friend.getByText('Save name').click();
    await renamed;
    await owner.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await owner.getByText('Renamed Friend', { exact: true }).waitFor();
    await friend.locator('nav').getByText('Reading', { exact: true }).click();
    // Opening a file here is private, and says so.
    await friend
      .getByText(
        'Books you open from this device stay private here. They are never uploaded to the shared library.',
        { exact: true },
      )
      .waitFor();
    await friend.getByText('Open on this device', { exact: true }).waitFor();
    assert.equal(await friend.getByText('Add files').count(), 0);
    await check(friend);
    const sent = [];
    friend.on('request', (r) => r.method() !== 'GET' && sent.push(new URL(r.url()).pathname));
    await friend.locator('input[type=file]').first().setInputFiles('dist/assets/demo/low-orbit.cbz');
    await friend.locator('.paged').waitFor();
    await friend.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await friend.waitForFunction(
      async () => (await caches.keys()).length > 0 && (await indexedDB.databases()).length > 0,
    );
    assert.deepEqual(sent, [], 'nothing about the file leaves this device');
    await owner.getByText('Friends & invites').first().waitFor();
    await owner.locator('[data-key=back]').click();
    await owner.getByText('Friends & invites').click();
    const recovery = owner.waitForResponse((r) => r.url().endsWith('/recovery'));
    await owner.getByText('Recovery link').click();
    assert.equal((await recovery).status(), 201);
    await owner.locator('dialog img').waitFor();
    await owner.locator('dialog button').first().click();
    const entry = () => owner.locator('#friends > section').filter({ hasText: 'Renamed Friend' });
    /** Turns the admin switch of the friend over, and waits until the list says so. */
    const admin = async (on) => {
      const changed = owner.waitForResponse((r) => r.url().endsWith('/role'));
      await entry().getByRole('switch', { name: 'Admin', exact: true, checked: !on }).click();
      assert.equal((await changed).status(), 204);
      await entry().getByRole('switch', { name: 'Admin', exact: true, checked: on }).waitFor();
    };
    await admin(true);
    await admin(false);

    // Someone who helps out with a list that is out of date keeps every book on this device.
    const held = () =>
      friend.evaluate(async () => {
        const files = [];
        const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('readwan');
        for await (const [name] of dir.entries()) files.push(name);
        return {
          files: files.sort(),
          databases: (await indexedDB.databases()).map((d) => d.name).sort(),
          caches: await caches.keys(),
          local: Object.keys(localStorage).sort(),
        };
      });
    const manage = async () => {
      await friend.reload();
      await friend.locator('.shelf').waitFor();
      await account(friend);
      await friend.getByText('Friends & invites').click();
      await friend.locator('#friends').waitFor({ state: 'attached' });
    };
    const refusal = () =>
      friend.waitForResponse((r) => r.url().includes('/api/owner/') && r.status() === 403);
    const before = await held();
    assert(before.files.length && before.databases.length >= 2 && before.caches.length);
    const intact = async () => {
      assert.deepEqual(await held(), before);
      assert.equal(await friend.locator('.plate').count(), 0);
    };
    await admin(true);
    await manage();
    const third = friend.waitForResponse((r) => r.url().endsWith('/api/owner/invites') && r.status() === 201);
    await friend.locator('form input').fill('Third Reader');
    await friend.getByText('Create invite').click();
    const link = (await (await third).json()).url;
    await friend.locator('dialog button').first().click();
    await friend.getByText('Cancel invite').waitFor();
    // Not focused, so the list does not refresh on its own before the click.
    const reader = await register(link, 'Third Reader');
    let refused = refusal();
    await friend.getByText('Cancel invite').click();
    await refused;
    await friend.getByText('This was out of date. Here is the latest.').waitFor();
    await friend.locator('#friends').getByText('Third Reader', { exact: true }).waitFor();
    assert.equal(await friend.getByText('Cancel invite').count(), 0);
    await check(friend);
    await intact();

    // A friend asks for a book. The owner and whoever helps out see who asked, and answer.
    const status = async (p) =>
      (await p.evaluate(async () => (await (await fetch('/api/requests')).json()).requests)).find(
        (r) => r.title === 'A Long Voyage',
      );
    const requests = async (p) => {
      await account(p);
      await p.getByRole('button', { name: 'Requests', exact: true }).click();
      await p.getByText('Ask for a title').first().waitFor();
    };
    const line = (p) => p.locator('.setting').filter({ hasText: 'A Long Voyage' });
    const answer = async (p, value) => {
      await line(p).getByText('A Long Voyage', { exact: true }).waitFor();
      await line(p).getByText('Asked by Third Reader', { exact: true }).waitFor();
      const changed = p.waitForResponse((r) => r.request().method() === 'PATCH');
      await line(p).getByLabel('Status').selectOption(value);
      const code = (await changed).status();
      if (code === 200)
        await p.waitForFunction((v) => document.querySelector('option[selected]')?.value === v, value);
      return code;
    };
    await requests(reader);
    await reader.locator('form input').fill('A Long Voyage');
    await reader.getByRole('button', { name: 'Ask for a title' }).click();
    await line(reader)
      .filter({ hasText: /Waiting$/ })
      .waitFor();
    assert.equal(await reader.locator('select').count(), 0);
    assert.doesNotMatch(await line(reader).textContent(), /Third Reader/);
    const { id } = await status(reader);
    const patch = await reader.evaluate(
      async (id) =>
        (
          await fetch('/api/requests/' + id, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: '{"status":"approved"}',
          })
        ).status,
      id,
    );
    assert.equal(patch, 403);
    assert.equal((await status(reader)).status, 'pending');
    await requests(friend);
    assert.equal(await answer(friend, 'approved'), 200);
    assert.equal((await status(friend)).status, 'approved');
    await check(friend);
    await requests(owner);
    assert.equal(await line(owner).getByLabel('Status').inputValue(), 'approved');
    assert.equal(await answer(owner, 'fulfilled'), 200);
    assert.equal((await status(reader)).status, 'fulfilled');
    await requests(reader);
    await line(reader)
      .filter({ hasText: /Added$/ })
      .waitFor();
    // The role goes away while the requests are open.
    await owner.locator('[data-key=back]').click();
    await owner.getByText('Friends & invites').click();
    await admin(false);
    assert.equal(await answer(friend, 'declined'), 403);
    await friend.getByText('What you can manage here has changed.').waitFor();
    await requests(friend);
    assert.equal(await friend.locator('select').count(), 0);
    assert.equal((await status(owner)).status, 'fulfilled');
    await intact();
    console.log('Requests PASS: owner and admin see who asked and answer, a friend cannot');

    // This browser refuses notifications, and says so before and after a tap.
    await account(friend);
    await friend.getByText('Notifications are blocked in this browser.', { exact: true }).waitFor();
    await friend.getByText('Turn on notifications', { exact: true }).click();
    await friend.getByText(/Allow them in browser settings to turn alerts on\.$/).waitFor();
    await check(friend);
    await admin(true);
    await manage();

    // The owner takes the role back while the list is open. First something is clicked there.
    await admin(false);
    refused = refusal();
    await friend.locator('form input').fill('One more');
    await friend.getByText('Create invite').click();
    await refused;
    await friend.getByText('What you can manage here has changed.').waitFor();
    await friend.locator('#devices .setting').first().waitFor();
    assert.equal(await friend.getByText('Friends & invites').count(), 0);
    await check(friend);
    await intact();
    // Then the list only refreshes itself, as it does when someone comes back to it.
    await admin(true);
    await manage();
    await admin(false);
    refused = refusal();
    await friend.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent('pageshow'));
    });
    await refused;
    await friend.locator('#friends').waitFor({ state: 'detached' });
    await account(friend);
    await friend.locator('#devices .setting').first().waitFor();
    assert.equal(await friend.getByText('Friends & invites').count(), 0);
    await intact();
    await friend.locator('nav').getByText('Reading', { exact: true }).click();
    await friend.locator('.shelf strong').getByText('low-orbit', { exact: true }).click();
    await friend.locator('#stage[data-ready] .paged').waitFor();
    console.log('Out of date admin PASS: claimed invite and lost role keep files, databases and caches');

    // Asked first. Saying no changes nothing.
    const asked = owner.locator('dialog[open]');
    const revokes = [];
    owner.on('request', (r) => r.url().endsWith('/revoke') && revokes.push(r.url()));
    await entry().getByText('Revoke access').click();
    await asked.getByText('Revoke access for Renamed Friend?', { exact: true }).waitFor();
    await asked.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
    await check(owner);
    await asked.getByRole('button', { name: 'Cancel', exact: true }).click();
    await asked.waitFor({ state: 'detached' });
    assert.deepEqual(revokes, []);
    const revoked = owner.waitForResponse((r) => r.url().endsWith('/revoke'));
    await entry().getByText('Revoke access').click();
    await asked.getByRole('button', { name: 'Revoke access', exact: true }).click();
    assert.equal((await revoked).status(), 204);
    await friend.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await friend.locator('.plate').waitFor();
    await friend.waitForFunction(
      async () =>
        !localStorage.getItem('readwan-locked') &&
        !(await caches.keys()).length &&
        !(await indexedDB.databases()).length,
    );
    assert(
      await friend.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        for await (const [key] of root.entries()) if (key === 'readwan') return false;
        return true;
      }),
    );
    // This server refuses revoked sessions with 401. Vary just the account
    // reply to cover the other access-policy outcomes on the same real store.
    for (const status of [403, 404, 200]) {
      await owner.goto(origin);
      await owner.locator('input[type=file]').first().setInputFiles('dist/assets/demo/harbour-cat.cbz');
      await owner.locator('.paged').waitFor();
      await owner.evaluate(() => navigator.serviceWorker.ready.then(() => true));
      const path = '**/api/account';
      await owner.route(
        path,
        async (route) => {
          if (status !== 200) return route.fulfill({ status, body: '' });
          const current = await route.fetch();
          return route.fulfill({ response: current, json: { ...(await current.json()), auth_epoch: 100 } });
        },
        { times: 1 },
      );
      await owner.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await owner.locator('.plate').waitFor();
      await owner.waitForFunction(async () => {
        if (
          localStorage.getItem('readwan-locked') ||
          (await caches.keys()).length ||
          (await indexedDB.databases()).length
        )
          return false;
        const root = await navigator.storage.getDirectory();
        for await (const [name] of root.entries()) if (name === 'readwan') return false;
        return true;
      });
    }
    console.log('Access policy PASS: simulated 403, stealth 404 and epoch advance on real browser storage');
    assert.deepEqual(errors, []);
    console.log(
      'Friends PASS: invite, passkey sign-in, QR pairing, slot replacement, role restrictions, owner revocation, OPFS, databases and caches empty',
    );
  } finally {
    await browser.close();
    proxy.close();
  }
}
