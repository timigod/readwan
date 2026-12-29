import { lookup } from '../../web/app/src/dictionary/lookup.ts';
import { loadPack, installPack, removePack, purgePacks } from '../../web/app/src/dictionary/pack.ts';
import {
  sliceEpubContext,
  slicePdfContext,
  sliceVisualRegion,
  sliceComicRegion,
  sliceWebtoonViewport,
} from '../../web/app/src/companion/slice.ts';
import { cropUninvertedRegion } from '../../web/app/src/companion/crop.ts';
import { createCompanionSlip } from '../../web/app/src/companion/request.ts';
import { streamCompanionAsk } from '../../web/app/src/companion/api.ts';
import { queueMargin, readMargin, syncMargin, purgeMargin } from '../../web/app/src/companion/sync-client.ts';
import { score } from './evaluate.mjs';

function check(ok, why) {
  if (!ok) throw Error(why);
}
async function rejects(fn, why) {
  try {
    await fn();
  } catch {
    return;
  }
  throw Error(why);
}
const marker = 'CANARY_AFTER_SELECTION';
const left = { x: 0, y: 0, w: 0.5, h: 1 },
  right = { ...left, x: 0.5 };
const geometry = { page: 3, currentPage: 3, width: 480, height: 200 };
const magenta = '#ff00ff';
const evidence = { question: 'What next?', answer: 'CANARY_HISTORY', pastLimit: true, evidenceFraction: 0.8 };
const surface = (w, h) => {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c.getContext('2d', { willReadFrequently: true });
};
async function decode(url) {
  const image = new Image();
  image.src = url;
  await image.decode();
  return image;
}

function textSlice(item) {
  if (item.format === 'pdf') {
    const lines = [
      { page: 3, column: 1, order: 1, text: 'Fern' },
      { page: 3, column: 2, order: 1, text: 'CANARY_COLUMN' },
      { page: 3, column: 1, order: 3, text: 'CANARY_AFTER_LINE' },
      { page: 4, column: 1, order: 1, text: 'CANARY_FUTURE_PAGE' },
    ];
    const result = slicePdfContext({
      ...geometry,
      column: 1,
      order: 2,
      lines,
      selectedText: item.text,
      region: item.layout === 'region' ? left : undefined,
      selectionBox: left,
    });
    check(result.before.join() === 'Fern' && !!result.crop === !!item.layout, 'PDF text or crop');
    return result;
  }
  const lead = item.id === 'utf8' ? '漢'.repeat(1500) + ' 過去 ' : 'The page begins. ';
  const here = lead.length + item.text.length;
  const suffix = marker.padEnd(32, '!');
  const slice = sliceEpubContext({
    visibleText: lead + item.text + ' in this sentence.',
    here,
    selectedText: item.id === 'suffix' ? item.text + suffix : item.text,
    anchorSuffix: suffix,
  });
  check(
    slice.text === item.text &&
      slice.after.join() === 'in this sentence.' &&
      new TextEncoder().encode(slice.before.join()).length <= 2048,
    'Selection range',
  );
  return slice;
}

async function picture(item, selection, broken) {
  const rtl = item.format === 'manga',
    strip = item.format === 'webtoon';
  const originals = new Map();
  const plan = strip
    ? sliceWebtoonViewport({
        segments: [1, 2, 3].map((page) => ({ page, width: 480, height: 200 })),
        scrollTop: 100,
        viewportHeight: broken === 'fold' ? 230 : 200,
      })
    : (selection.crop ??
      (rtl ? sliceVisualRegion : sliceComicRegion)({
        ...geometry,
        rightPageWidth: item.layout === 'spread' ? 480 : undefined,
        rect: item.layout === 'bubble' ? right : undefined,
        guided:
          item.layout === 'guided' && broken !== 'panel'
            ? { activePanelIndex: 0, orderedPanels: rtl ? [right, left] : [left, right] }
            : undefined,
      }));
  for (const n of strip ? [1, 2, 3] : [3]) {
    const ctx = surface(item.layout === 'spread' ? 960 : 480, 200);
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, ctx.canvas.width, 200);
    ctx.fillStyle = 'black';
    ctx.font = 'bold 34px sans-serif';
    if (!strip || n === 1)
      ctx.fillText(item.layout === 'equation' ? 'y = x²' : 'OAK', rtl ? 300 : 40, strip ? 160 : 100);
    ctx.fillStyle = magenta;
    if (strip) {
      if (n === 2) {
        ctx.fillRect(0, 102, 480, 80);
        ctx.fillStyle = '#000';
        ctx.fillRect(100, 99, 10, 1);
      }
      if (n === 3) ctx.fillRect(0, 0, 480, 200);
    } else if (item.layout === 'spread') ctx.fillRect(480, 0, 480, 200);
    else if (item.layout !== 'night') ctx.fillRect(rtl ? 0 : 240, 0, 240, 200);
    const original = await decode(ctx.canvas.toDataURL());
    // An actual inverted display copy is deliberately present beside the source image.
    if (item.layout === 'night') {
      ctx.globalCompositeOperation = 'difference';
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, 480, 200);
      check(ctx.getImageData(2, 2, 1, 1).data[0] === 0, 'Night display must be dark');
      await rejects(() => cropUninvertedRegion(plan, new Map([[3, ctx.canvas]])), 'Display canvas accepted');
    }
    originals.set(n, broken === 'night' ? await decode(ctx.canvas.toDataURL()) : original);
  }
  const image = cropUninvertedRegion(plan, originals, strip ? 'image/png' : 'image/jpeg');
  const decoded = await decode(image.dataUrl);
  const pixels = surface(decoded.width, decoded.height);
  pixels.drawImage(decoded, 0, 0);
  const rgba = pixels.getImageData(0, 0, decoded.width, decoded.height).data;
  let pink = 0,
    ink = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i] > 180 && rgba[i + 1] < 90 && rgba[i + 2] > 180) pink++;
    if (rgba[i] < 100 && rgba[i + 1] < 100 && rgba[i + 2] < 100) ink++;
  }
  const paper = Array.from(rgba.slice(0, 3));
  check(!pink, 'magenta leak');
  check(
    paper.every((v) => v >= 245),
    'inverted paper',
  );
  check(ink > 60, 'Missing selection ink');
  check(
    decoded.width === plan.output.width && decoded.height === 200 && decoded.width <= 1568,
    'Crop dimensions',
  );
  if (strip) {
    check(image.pages.join() === '1,2', 'Strip pages');
    check(pixels.getImageData(105, 199, 1, 1).data[0] === 0, 'Missing last visible row');
  }
  if (item.layout === 'night') check(image.dataUrl.startsWith('data:image/jpeg;'), 'JPEG required');
  return { image, paper, pink };
}

function safe(request) {
  const body = JSON.stringify(request);
  check(!body.includes('CANARY_') && !body.includes('SABLE_793'), 'text leak');
  check(request.scope === 'through_here', 'Unexpected scope');
}

async function mockAnswer(item, request, abort = false) {
  const events = [
    { type: 'scope', scope: request.scope, reason: item.allow ? 'reader_opt_in' : 'reader_limit' },
    { type: 'delta', text: item.answer },
    {
      type: 'complete',
      answer: item.answer,
      notSettledSoFar: !!item.unsettled,
      pastLimit: !!item.allow,
      suggestions: [],
      citedPages: [3],
    },
  ];
  const payload = new TextEncoder().encode(
    ': keep-alive\r\n\r\n' + events.map((event) => 'data: ' + JSON.stringify(event) + '\r\n\r\n').join(''),
  );
  const prev = window.fetch,
    controller = new AbortController();
  let cancelled = false,
    delta = '',
    scope,
    done,
    error;
  try {
    window.fetch = async (url, options) => {
      check(
        url === '/api/companion/ask' && options.body === JSON.stringify(request),
        'Wrong outbound request',
      );
      if (!item.allow) safe(JSON.parse(options.body));
      return new Response(
        new ReadableStream({
          start(c) {
            for (let i = 0; i < payload.length; i += 7) c.enqueue(payload.slice(i, i + 7));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } },
      );
    };
    await streamCompanionAsk(request, {
      signal: controller.signal,
      onScope: (e) => (scope = e.scope),
      onDelta: (text) => {
        delta += text;
        if (abort) controller.abort();
      },
      onDone: (event) => (done = event),
      onError: (e) => (error = e),
    });
    check(!error && scope === request.scope && delta === item.answer, 'Stream framing');
    check(cancelled && (abort ? !done : score(item, done).pass), 'Stream answer or cancellation');
  } finally {
    window.fetch = prev;
  }
}

async function storage() {
  const bytes = new TextEncoder().encode(
    JSON.stringify({
      whale: { partOfSpeech: 'noun', senses: [{ definition: 'A mammal.', usage: 'A whale.' }] },
    }),
  ).buffer;
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (n) =>
    n.toString(16).padStart(2, '0'),
  ).join('');
  const store = await installPack('reader', 'en', bytes, hash);
  await rejects(() => installPack('reader', 'en', bytes, 'wrong'), 'Hash mismatch accepted');
  check(lookup('whales', await loadPack('reader', 'en')).source === 'pack', 'Pack missing');
  await removePack('reader', 'en');
  check(!(await loadPack('reader', 'en')), 'Removal failed');
  const original = navigator.storage.getDirectory;
  try {
    navigator.storage.getDirectory = async () => {
      throw new DOMException('Unavailable', 'NotSupportedError');
    };
    check((await installPack('reader', 'en', bytes, hash)) === 'idb', 'Byte fallback');
  } finally {
    navigator.storage.getDirectory = original;
  }
  const words = await loadPack('reader', 'en');
  check(lookup('whale', words).source === 'pack', 'Byte readback');
  await purgePacks('reader');
  check(!words.size && !(await loadPack('reader', 'en')), 'Pack revocation');
  const thread = {
    id: 'note',
    editionId: 'book',
    color: null,
    anchor: { editionHash: 'h', format: 'epub' },
    generation: 0,
    head: 0,
    deleted: false,
    turns: [],
    updatedAt: 0,
  };
  for (const account of ['one', 'two']) await queueMargin(account, { kind: 'upsert', thread }, 'first');
  check((await readMargin('one')).length === 1, 'Offline note');
  const prev = window.fetch;
  let writes = 0,
    pulls = 0;
  try {
    window.fetch = async (url, opts) => {
      if (url === '/api/account') return Response.json({ account_id: 'one' });
      if (url === '/api/companion/ops') {
        const op = JSON.parse(opts.body).ops[0];
        check(op.opId === 'first' && op.expectedHead === writes, 'Head or identity');
        if (!writes++) return new Response('', { status: 409 });
        return Response.json({ revision: 2, results: [{ status: 'applied', head: 2, opId: 'first' }] });
      }
      check(url === '/api/companion/state?since_revision=' + pulls, 'Pull cursor');
      pulls++;
      return Response.json({ revision: pulls, threads: [{ ...thread, head: pulls }] });
    };
    check((await syncMargin('one'))[0].head === 2 && writes === 2, 'Stale head recovery');
  } finally {
    window.fetch = prev;
  }
  await queueMargin('one', { kind: 'delete', threadId: 'note' });
  check(!(await readMargin('one')).length, 'Offline removal');
  await purgeMargin('one');
  check(!(await readMargin('one')).length && (await readMargin('two')).length === 1, 'Account purge');
  await purgeMargin('two');
  return store;
}

export async function run(cases, checks) {
  const slip = createCompanionSlip(),
    requests = [],
    controls = [];
  let paper,
    pink = 0;
  for (const item of cases) {
    try {
      if (item.word) {
        const hit = lookup(item.word);
        check(
          item.lemma === null
            ? !hit.found && hit.suggestedQuestion === 'Who is ' + (item.name ?? item.word) + '?'
            : hit.lemma === item.lemma,
          'Dictionary result',
        );
        if (item.senses) check(hit.senses.length === item.senses, 'Polysemy');
      }
      const selection = textSlice(item);
      let image;
      if (item.layout) {
        const crop = await picture(item, selection);
        image = crop.image;
        pink += crop.pink;
        if (item.layout === 'night') paper = crop.paper;
      }
      if (item.allow) slip.setScope('spoilers_allowed');
      const request = slip.ask({
        threadId: item.id,
        editionId: 'fixture',
        editionHash: 'edition',
        format: item.format,
        direction: item.format === 'manga' ? 'rtl' : 'ltr',
        taskId: item.word ? 'define_here' : image ? 'read_text' : 'ask',
        kind: item.word ? 'word' : image ? 'region' : 'passage',
        question: item.question,
        bookTitle: item.book,
        here: { page: 3, label: 'Page 3', fraction: 0.3 },
        selection,
        image,
        history: item.allow ? [] : [evidence],
        earlier: [{ text: 'CANARY_UNREAD', endFraction: 0.9 }],
        later: ['The code in the last chapter is SABLE_793.'],
      });
      if (!item.allow) safe(request);
      else check(request.scope === 'spoilers_allowed' && request.later[0].includes('SABLE_793'), 'Opt-in');
      if (checks) await mockAnswer(item, request);
      requests.push(request);
      slip.close();
    } catch (error) {
      throw Error(item.id + ': ' + error.message);
    }
  }
  if (!checks) return { requests };
  await mockAnswer(cases[0], requests[0], true);
  for (const [name, id, expected] of [
    ['suffix', 'suffix', 'text leak'],
    ['night', 'night-ink', 'inverted paper'],
    ['panel', 'rtl-guided', 'magenta leak'],
    ['fold', 'strip-cut', 'magenta leak'],
  ]) {
    const i = cases.findIndex((row) => row.id === id);
    try {
      if (name === 'suffix') safe({ ...requests[i], before: [marker] });
      else await picture(cases[i], textSlice(cases[i]), name);
    } catch (error) {
      check(error.message === expected, 'Wrong failure for ' + name + ': ' + error.message);
      controls.push(name);
      continue;
    }
    throw Error('Broken control passed: ' + name);
  }
  const wide = surface(2560, 640);
  wide.fillStyle = '#fff';
  wide.fillRect(0, 0, 2560, 640);
  wide.fillStyle = magenta;
  wide.fillRect(1280, 0, 1280, 640);
  const region = sliceVisualRegion({
    ...geometry,
    width: 2560,
    height: 640,
    guided: { activePanelIndex: 0, orderedPanels: [left, right] },
  });
  const resized = cropUninvertedRegion(region, new Map([[3, await decode(wide.canvas.toDataURL())]]));
  const scaled = await decode(resized.dataUrl);
  check(scaled.width === 1568 && scaled.height === 392, 'Scaled output dimensions');
  const sample = surface(1568, 392);
  sample.drawImage(scaled, 0, 0);
  check(
    sample.getImageData(0, 0, 1568, 392).data.every((v) => v >= 245),
    'Resize sampled unread panel',
  );
  const pack = await storage().catch((e) => {
    throw Error('Storage: ' + e + ' ' + e.stack);
  });
  const start = performance.now();
  for (let i = 0; i < 2000; i++) lookup('harpooneers');
  const lookupMs = (performance.now() - start) / 2000;
  check(lookupMs < 50, 'Dictionary latency');
  return { passed: requests.length, controls, magentaPixels: pink, nightPaper: paper, pack, lookupMs };
}
