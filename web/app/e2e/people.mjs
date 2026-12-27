// An address with TLS and people with passkeys, all of them disposable.
import { createServer } from 'node:https';
import { request } from 'node:http';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { check } from './check.mjs';

/** Passes everything on to `front.upstream`, once there is a server. */
export async function secure(temp) {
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
  const front = {};
  const proxy = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    const proxied = request(front.upstream + req.url, { method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    proxied.on('error', () => res.destroy());
    req.pipe(proxied);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  front.origin = 'https://localhost:' + proxy.address().port;
  front.close = () => proxy.close();
  return front;
}
/** Opens a link in a browser of its own and joins with a software authenticator. */
export async function newcomer(browser, url, name, { errors = [], replace = false } = {}) {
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
