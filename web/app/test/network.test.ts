import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// The build turns these addresses into workers. Nothing here starts one.
registerHooks({
  load: (url, context, next) =>
    url.includes('?worker')
      ? { format: 'module', source: 'export default class {}', shortCircuit: true }
      : next(url, context),
});

// The rest of a browser that locking touches. The real thing is walked in e2e/friends.mjs.
const kept = new Map<string, string>();
const deleted: string[] = [];
let posted: unknown[] = [];
let relay: (event: { data: unknown }) => void = () => {};
const target = new EventTarget();
Object.assign(globalThis, {
  window: Object.assign(target, { caches: undefined }),
  document: { body: { dataset: {}, classList: { contains: () => false } } },
  localStorage: {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => kept.set(key, value),
    removeItem: (key: string) => kept.delete(key),
  },
  caches: {
    keys: async () => ['readwan-shell', 'other'],
    delete: async (key: string) => deleted.push('cache ' + key),
  },
  indexedDB: {
    deleteDatabase(name: string) {
      deleted.push(name);
      const request = { onsuccess: () => {} };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  },
  BroadcastChannel: class {
    set onmessage(fn: typeof relay) {
      relay = fn;
    }
    postMessage(data: unknown) {
      posted.push(data);
    }
  },
});

const session = { userId: 'me', role: 'delegated-admin' as const, authEpoch: 3, deviceId: 'd' };
const account = { account_id: 'me', device_id: 'd', display_name: 'Me', role: 'admin', auth_epoch: 3 };
let load = 0;
/** A page of its own, with a server that refuses `path` and says `answer` about the account. */
async function visit(refusal: number, answer: [status: number, body?: unknown]) {
  kept.clear();
  kept.set('readwan-user', 'me');
  deleted.length = 0;
  posted = [];
  const calls: string[] = [];
  Object.assign(globalThis, {
    fetch: async (url: string, init?: RequestInit) => {
      calls.push(url);
      assert.equal(init?.cache, 'no-store');
      const [status, body] = url === '/api/account' ? answer : [refusal];
      return new Response(status === 200 ? JSON.stringify(body) : '', { status });
    },
  });
  const network: typeof import('../src/network.ts') = await import('../src/network.ts?' + ++load);
  network.identify(session);
  return { network, calls };
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

for (const refusal of [403, 404]) {
  test(`a ${refusal} for one thing asks for the account and keeps everything while it stands`, async () => {
    for (const body of [account, { ...account, role: 'friend' }, { ...account, auth_epoch: undefined }]) {
      const { network, calls } = await visit(refusal, [200, body]);
      await assert.rejects(network.api('owner/invites/x', undefined, 'DELETE'), (e) => {
        assert(e instanceof network.Unavailable);
        assert.equal(e.account?.role, body.role);
        return true;
      });
      assert.deepEqual(calls, ['/api/owner/invites/x', '/api/account']);
      // The same answer, passed on by the worker that decodes pages.
      relay({ data: refusal });
      await settled();
      assert.deepEqual(calls.slice(2), ['/api/account']);
      assert.equal(network.locked, false);
      assert.deepEqual([deleted, posted, kept.get('readwan-user')], [[], [], 'me']);
    }
  });
  test(`a ${refusal} for one thing locks and clears once the account is gone`, async () => {
    for (const answer of [
      [401],
      [403],
      [404],
      [200, { ...account, account_id: 'someone else' }],
      [200, { ...account, auth_epoch: 4 }],
    ] as [number, unknown?][]) {
      for (const way of ['request', 'worker']) {
        const { network, calls } = await visit(refusal, answer);
        if (way === 'worker') {
          relay({ data: refusal });
          await settled();
          assert.deepEqual(calls, ['/api/account']);
        } else await assert.rejects(network.api('library'), (e) => !(e instanceof network.Unavailable));
        assert.equal(network.locked, true);
        assert.deepEqual(posted, ['lock']);
        assert.deepEqual(deleted.sort(), [
          'cache readwan-shell',
          'readwan-margin-demo',
          'readwan-margin-local',
          'readwan-margin-me',
          'readwan-shelf',
          'readwan:demo',
          'readwan:local',
          'readwan:me',
        ]);
        assert.equal(kept.size, 0);
      }
    }
  });
}
test('a refused account, or a session that ended, needs no second question', async () => {
  for (const [path, refusal] of [
    ['account', 403],
    ['account', 404],
    ['library', 401],
  ] as const) {
    const { network, calls } = await visit(refusal, [refusal]);
    await assert.rejects(network.api(path));
    assert.deepEqual(calls, ['/api/' + path]);
    assert.equal(network.locked, true);
  }
});
test('no answer about the account clears nothing', async () => {
  for (const status of [500, 502, 503]) {
    const { network } = await visit(403, [status]);
    await assert.rejects(network.api('library'));
    assert.equal(network.locked, false);
    assert.deepEqual(deleted, []);
  }
});
