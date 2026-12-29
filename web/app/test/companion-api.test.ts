import test from 'node:test';
import assert from 'node:assert/strict';
import * as api from '../src/companion/api.ts';
import { buildCompanionAskRequest } from '../src/companion/request.ts';
import { flushMargin } from '../src/companion/sync-client.ts';
import type { MarginCache } from '../src/companion/sync.ts';

const request = buildCompanionAskRequest({
  threadId: 'thread',
  editionId: 'ed',
  editionHash: 'hash',
  format: 'comic',
  direction: 'ltr',
  task: 'discuss',
  question: 'Why?',
  kind: 'page',
  here: { fraction: 0.3, page: 3, label: 'Page 3' },
});
const scope = { type: 'scope', scope: 'through_here', reason: 'reader_limit' };
const complete = {
  type: 'complete',
  answer: '海',
  pastLimit: false,
  notSettledSoFar: false,
  suggestions: [],
  citedPages: [3, 4],
};

test('account, device and owner clients use the server verbs, escaped paths and JSON fields', async (t) => {
  const calls: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, opt: RequestInit) => {
    assert.equal(opt.credentials, 'same-origin');
    assert.equal(opt.redirect, 'error');
    assert.equal(opt.cache, 'no-store');
    calls.push([opt.method, url, opt.body && JSON.parse(String(opt.body))]);
    return Response.json({ ok: true });
  });
  const connection = { provider: 'local', modelId: 'small' } as const;
  const choice = { audience: 'friends', modelId: 'small', thinkingDepth: 'short' } as const;
  const provider = 'device_openai';
  await api.fetchCompanionStatus();
  await api.connectCompanion(connection);
  await api.startDeviceSignIn(provider);
  await api.pollDeviceSignIn('a/b');
  await api.completeDeviceSignIn('a/b', 'example');
  await api.updateCompanionModel(choice);
  await api.disconnectCompanion();
  await api.listOwnerCompanionFriends();
  await api.setOwnerFriendGrant('a?b', true);
  await api.setOwnerShareNewFriends(false);
  assert.deepEqual(calls, [
    ['GET', '/api/account/companion/status', undefined],
    ['POST', '/api/account/companion/connect', connection],
    ['POST', '/api/account/companion/device/start', { provider }],
    ['GET', '/api/account/companion/device/poll/a%2Fb', undefined],
    ['POST', '/api/account/companion/device/complete', { sessionId: 'a/b', code: 'example' }],
    ['PUT', '/api/account/companion/model', choice],
    ['DELETE', '/api/account/companion/connection', undefined],
    ['GET', '/api/owner/companion/friends', undefined],
    ['PUT', '/api/owner/companion/friends/a%3Fb', { enabled: true }],
    ['PUT', '/api/owner/companion/sharing', { shareWithNewFriends: false }],
  ]);
});

test('stream events can be split between any two bytes, including CRLF and multibyte text', async (t) => {
  const wire =
    ':keep-alive\r\n\r\ndata: ' +
    JSON.stringify(scope) +
    '\r\n\r\ndata: {"type":"delta",\ndata:"text":"海"}\n\ndata: ' +
    JSON.stringify(complete) +
    '\n\n';
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, '/api/companion/ask');
    assert.equal(options.method, 'POST');
    assert.equal(options.body, JSON.stringify(request));
    return new Response(
      new ReadableStream({
        start(c) {
          for (const byte of new TextEncoder().encode(wire)) c.enqueue(Uint8Array.of(byte));
          c.close();
        },
      }),
    );
  });
  const received: unknown[] = [];
  await api.streamCompanionAsk(request, {
    onScope: (e) => received.push(e),
    onDelta: (e) => received.push(e),
    onDone: (e) => received.push(e),
  });
  assert.deepEqual(received, [scope, '海', { ...complete, citedPages: [3] }]);
});
test('abort cancels pending reads and suppresses already buffered events', async (t) => {
  let cancelled = 0,
    requests = 0;
  const controller = new AbortController();
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(
            new TextEncoder().encode(
              'data: {"type":"delta","text":"only"}\n\ndata: ' + JSON.stringify(complete) + '\n\n',
            ),
          );
        },
        cancel() {
          cancelled++;
        },
      }),
    );
  });
  const received: string[] = [];
  const run = () =>
    api.streamCompanionAsk(request, {
      signal: controller.signal,
      onDelta: (text) => {
        received.push(text);
        controller.abort();
      },
      onError: () => received.push('error'),
      onDone: () => received.push('complete'),
    });
  await run();
  await run();
  assert.deepEqual(received, ['only']);
  assert.equal(cancelled, 1);
  assert.equal(requests, 1);
});
test('server, protocol, network and incomplete-stream errors are terminal', async (t) => {
  const error = { type: 'error', code: 'vision', message: 'Could not read the picture.' };
  const replies = [
    new Response('data: ' + JSON.stringify(error) + '\n\n'),
    new Response('', { status: 401 }),
    new Response('data: {\n\n'),
    new Response(''),
    new Response('data: {"type":"scope","scope":"spoilers_allowed"}\n\n'),
  ];
  t.mock.method(globalThis, 'fetch', async () => {
    if (!replies.length) throw Error('offline');
    return replies.shift()!;
  });
  const errors: string[] = [];
  for (let i = 0; i < 6; i++) await api.streamCompanionAsk(request, { onError: (e) => errors.push(e.code) });
  assert.deepEqual(errors, ['vision', '401', 'stream', 'stream', 'stream', 'stream']);
  await assert.rejects(api.streamCompanionAsk(request, {}), /offline/);
});
const thread = {
  id: 't',
  editionId: 'e',
  color: null,
  anchor: { format: 'pdf', editionHash: 'h' },
  generation: 1,
  head: 3,
  deleted: false,
  turns: [],
  updatedAt: 0,
} as const;
const cache: MarginCache = {
  revision: 6,
  threads: [{ ...thread, turns: [] }],
  outbox: [
    {
      kind: 'append',
      threadId: 't',
      opId: 'op',
      turn: {
        turnId: 'a',
        seq: 1,
        question: 'q',
        answer: 'a',
        pastLimit: false,
        evidenceFraction: 0,
        citedPages: [],
        createdAt: 0,
      },
    },
  ],
};
test('409 rolls back, pulls the other turn, and retries with the same identity and a new sequence', async (t) => {
  const calls: unknown[] = [];
  const remote = { ...thread, head: 4, turns: [{ ...cache.outbox[0], turnId: 'remote', seq: 1 }] };
  const final = { ...remote, head: 5, turns: [...remote.turns, { turnId: 'a', seq: 2 }] };
  const replies = [
    new Response('', { status: 409 }),
    Response.json({ revision: 7, threads: [remote] }),
    Response.json({ revision: 9, results: [{ opId: 'op', status: 'applied', head: 5 }] }),
    Response.json({ revision: 9, threads: [final] }),
  ];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const op = init.body && JSON.parse(String(init.body)).ops[0];
    calls.push(op ? [url, op.opId, op.expectedHead, op.turn.seq] : url);
    return replies.shift();
  });
  assert.deepEqual(await flushMargin(cache, new AbortController().signal), {
    revision: 9,
    threads: [final],
    outbox: [],
  });
  assert.deepEqual(calls, [
    ['/api/companion/ops', 'op', 3, 1],
    '/api/companion/state?since_revision=6',
    ['/api/companion/ops', 'op', 4, 2],
    '/api/companion/state?since_revision=7',
  ]);
});
test('a delete discovered on conflict wins, a missing receipt cannot drain the cache', async (t) => {
  const gone = { ...thread, deleted: true, head: 4 };
  const replies = [
    new Response('', { status: 409 }),
    Response.json({ revision: 7, threads: [gone] }),
    Response.json({ results: [] }),
  ];
  t.mock.method(globalThis, 'fetch', async () => replies.shift());
  assert.deepEqual(await flushMargin(cache, new AbortController().signal), {
    revision: 7,
    threads: [gone],
    outbox: [],
  });
  await assert.rejects(flushMargin(cache, new AbortController().signal), /Missing note receipt/);
  assert.equal(cache.outbox.length, 1);
});

test('aborting a pending read terminates transport before any event arrives', async (t) => {
  const abort = new AbortController();
  const started = Promise.withResolvers<void>();
  let cancelled = false;
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(
        new ReadableStream({
          pull() {
            started.resolve();
          },
          cancel() {
            cancelled = true;
          },
        }),
      ),
  );
  const run = api.streamCompanionAsk(request, {
    signal: abort.signal,
    onError: () => assert.fail('Abort reported as failure'),
  });
  await started.promise;
  abort.abort();
  await run;
  assert.ok(cancelled);
});

test('retry budget stops further writes and an acknowledged duplicate pulls all missed revisions', async (t) => {
  const calls: string[] = [];
  let retry = true;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url);
    if (url.endsWith('/ops'))
      return retry
        ? new Response('', { status: 409 })
        : Response.json({ revision: 9, results: [{ opId: 'op', status: 'duplicate' }] });
    return Response.json({ revision: 9, threads: [] });
  });
  const signal = new AbortController().signal;
  await assert.rejects(flushMargin(cache, signal), { status: 409 });
  assert.equal(calls.length, 5);
  retry = false;
  assert.deepEqual(await flushMargin(cache, signal), { ...cache, revision: 9, outbox: [] });
  assert.equal(calls.at(-1), '/api/companion/state?since_revision=6');
  assert.deepEqual(await flushMargin({ ...cache, outbox: [] }, signal), {
    ...cache,
    revision: 9,
    outbox: [],
  });
});

test('a lost save receipt cannot keep the following offline append in conflict', async (t) => {
  const calls: unknown[] = [];
  const saved = { ...thread, head: 4, turns: [] };
  const replies = [
    new Response('', { status: 409 }),
    Response.json({ revision: 7, threads: [saved] }),
    Response.json({ revision: 7, results: [{ opId: 'save', status: 'duplicate' }] }),
    Response.json({ revision: 7, threads: [] }),
    Response.json({ revision: 8, results: [{ opId: 'op', status: 'applied', head: 5 }] }),
    Response.json({ revision: 8, threads: [{ ...saved, head: 5 }] }),
  ];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    if (init.body)
      calls.push(
        JSON.parse(String(init.body)).ops.map((op: { opId: string; expectedHead: number }) => [
          op.opId,
          op.expectedHead,
        ]),
      );
    return replies.shift();
  });
  const result = await flushMargin(
    { ...cache, outbox: [{ opId: 'save', kind: 'upsert', thread: saved }, ...cache.outbox] },
    new AbortController().signal,
  );
  assert.deepEqual(result.outbox, []);
  assert.deepEqual(calls, [
    [
      ['save', 3],
      ['op', 4],
    ],
    [['save', 4]],
    [['op', 4]],
  ]);
});

test('the server can change the reading scope and explain a rejected question', async (t) => {
  const allowed = { ...complete, nextScope: 'spoilers_allowed', pastLimit: true };
  const replies = [
    new Response('data: ' + JSON.stringify(allowed) + '\n\n'),
    Response.json({ code: 'rate_limit', message: 'Try again shortly.' }, { status: 429 }),
  ];
  t.mock.method(globalThis, 'fetch', async () => {
    if (!replies.length) throw new TypeError('Failed to fetch');
    return replies.shift()!;
  });
  const events: unknown[] = [];
  for (let i = 0; i < 3; i++)
    await api.streamCompanionAsk(request, { onDone: (e) => events.push(e), onError: (e) => events.push(e) });
  assert.deepEqual(events, [
    allowed,
    { type: 'error', code: 'rate_limit', message: 'Try again shortly.' },
    { type: 'error', code: 'network', message: 'Could not finish the answer. Try again.' },
  ]);
});

test('a continuation holds the original revision until all turns arrive', async (t) => {
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    urls.push(url);
    const seq = urls.length;
    return Response.json({
      revision: 8,
      cursor: seq === 1 ? '8:1' : undefined,
      threads: [{ ...thread, head: 4, turns: [{ turnId: 't' + seq, seq }] }],
    });
  });
  const result = await flushMargin({ ...cache, outbox: [] }, new AbortController().signal);
  assert.deepEqual(urls, [
    '/api/companion/state?since_revision=6',
    '/api/companion/state?since_revision=6&cursor=8%3A1',
  ]);
  assert.deepEqual(
    result.threads[0].turns.map((turn) => turn.seq),
    [1, 2],
  );
  assert.equal(result.revision, 8);
});

test('an unwritten question in a sample book never gets an unrelated answer', async () => {
  const { sampleAnswer, SAMPLE } = await import('../src/sample.ts');
  const book = { editionId: 'demo-moby-dick' } as Parameters<typeof sampleAnswer>[0];
  for (const question of ['Why is the whale white?', 'Who wrote this?']) {
    assert.equal(sampleAnswer(book, { format: 'epub', editionHash: 'demo' }, question, undefined), SAMPLE);
  }
});
