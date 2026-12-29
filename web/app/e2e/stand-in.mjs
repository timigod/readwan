// A library made of answers, for what a screen has to do with them. The real server has its own walks.
// Everything stays in this process, so each step can say exactly what the server knows.
import './harness.mjs';
import { readFileSync } from 'node:fs';
import { preview } from 'vite';

const covers = '../design-system/art/covers/';
/** The app as it was built, on a plain host. */
export async function host() {
  const server = await preview({ logLevel: 'error', preview: { host: '127.0.0.1', port: 0, open: false } });
  return { origin: 'http://127.0.0.1:' + server.httpServer.address().port, close: () => server.close() };
}

const FORMAT = { book: 'epub', manga: 'manga', webtoon: 'webtoon', comic: 'comic' };
export const book = (id, title, format, more = {}) => ({
  editionId: id,
  title,
  format,
  creator: '',
  defaultDirection: format === 'manga' ? 'rtl' : 'ltr',
  contentHash: id.padEnd(64, '0'),
  pageCount: format === 'epub' ? 0 : 24,
  hasCover: true,
  coverRevision: 1,
  manifestRevision: 1,
  addedAt: 1_700_000_000_000,
  nextEditionId: null,
  progress: null,
  art: 'moby-dick',
  ...more,
});
export const work = (id, title, formatFamily, more = {}) => {
  const { art, ...rest } = more;
  return {
    provider: 'catalogue',
    externalId: id,
    workId: 'w-' + id,
    workKey: 'k-' + id,
    formatFamily,
    title,
    creators: [],
    firstYear: 2019,
    coverUrl: art ? `/api/discover/cover/${art}` : null,
    coverPresent: !!art,
    alreadyOwned: false,
    onTheWay: false,
    credits: [],
    standalone: formatFamily === 'book',
    ...rest,
  };
};
export const unit = (kind, start, more = {}) => ({
  span: { kind, start, end: more.end ?? start },
  title: null,
  alreadyOwned: false,
  onTheWay: false,
  ...more,
});
/** The answer to one search: real covers between bare rows, one work named twice, many formats. */
export const SEA = [
  work('bare', 'Letters from the Lighthouse', 'book', { creators: ['Ada Whitlock'], firstYear: 1932 }),
  work('cat', 'Harbour Cat', 'manga', { art: 'harbour-cat', creators: ['Mio Arai'], latestUnit: 6 }),
  work('moby', 'Moby-Dick', 'book', { art: 'moby-dick', creators: ['Herman Melville'], firstYear: 1851 }),
  work('orbit', 'Low Orbit', 'comic', {
    art: 'low-orbit',
    creators: ['Lee Marsh'],
    firstYear: 1977,
    unitCount: 500,
  }),
  work('moby-2', 'Moby Dick', 'book', {
    workKey: 'k-moby',
    creators: ['Herman Melville'],
    firstYear: 1922,
    alreadyOwned: true,
  }),
  work('laundry', 'Moonlit Laundry', 'webtoon', {
    art: 'moonlit-laundry',
    creators: ['Han Seo'],
    firstYear: 2022,
    latestUnit: 200,
    secondaryFormats: ['book'],
  }),
  work('cranes', 'Paper Cranes', 'manga', { art: 'paper-cranes', creators: ['Sora Endo'], latestUnit: 2 }),
  work('willows', 'The Wind in the Willows, with Other Tales from Along the River Bank', 'book', {
    art: 'wind-in-the-willows',
    creators: ['Kenneth Grahame'],
    firstYear: 1908,
  }),
  work('ferry', 'Night Ferry', 'manga', { art: 'night-ferry', creators: ['Ren Kisaragi'], latestUnit: 12 }),
  work('salt', 'The Salt Road', 'comic', {
    art: 'salt-road',
    creators: ['Ines Duarte'],
    firstYear: 2016,
    unitCount: 6,
  }),
  work('tea', 'The Book of Tea', 'book', {
    art: 'book-of-tea',
    creators: ['Kakuzo Okakura'],
    firstYear: 1906,
  }),
  work('bare-2', 'Sea Room', 'comic', { firstYear: 2001, publisher: 'Dry Press' }),
];

export function library(more = {}) {
  return {
    books: [],
    hidden: new Set(),
    works: SEA,
    details: {},
    requests: [],
    follows: [],
    candidates: {},
    /** What was sent, as `METHOD path`, with its body. */
    calls: [],
    /** Turned on, the newer answers of the server are left out. */
    older: false,
    role: 'owner',
    search: undefined,
    ...more,
  };
}
/** Answers every question the app asks in this browser with what `world` holds. */
export async function answer(context, world) {
  const shown = ({ art, ...b }) => ({ ...b, hidden: world.hidden.has(b.editionId) });
  await context.route('**/api/**', async (route) => {
    const request = route.request(),
      url = new URL(request.url()),
      path = url.pathname.slice(5),
      method = request.method(),
      sent = request.postData() ? request.postDataJSON() : undefined;
    world.calls.push({ call: `${method} ${path}`, query: Object.fromEntries(url.searchParams), sent });
    const say = (json, status = 200) => route.fulfill({ json, status });
    const gone = () => say({}, 404);
    const picture = (name) =>
      route.fulfill({ body: readFileSync(covers + name + '.jpg'), contentType: 'image/jpeg' });
    if (path === 'auth/capabilities') return say({ mode: 'friends' });
    if (path === 'account')
      return say({
        account_id: 'me',
        device_id: 'd',
        display_name: 'Robin',
        role: world.role,
        auth_epoch: 1,
      });
    if (path === 'capabilities')
      return say({
        instanceName: 'Readwan',
        authMode: 'friends',
        requestsEnabled: true,
        externalSearchEnabled: true,
        sendToKindleEnabled: false,
        koboSyncEnabled: false,
        opdsEnabled: false,
        webPushPublicKey: null,
        discoverEnabled: true,
        acquireEnabled: true,
        ...world.caps,
      });
    if (path === 'library') {
      const only = url.searchParams.get('status') === 'hidden';
      return say({
        items: world.books.filter((b) => world.hidden.has(b.editionId) === only).map(shown),
        ...(!world.older && { hiddenCount: world.hidden.size }),
      });
    }
    if (path === 'sync/state') return say({ revision: 1, progress: [], annotations: [] });
    if (path === 'sync/ops') return say({ revision: 1, progress: [], annotations: [], results: [] });
    if (path === 'acquire/requests/events') return gone();
    if (path === 'acquire/requests' && method === 'GET') return say({ requests: world.requests });
    if (path === 'acquire/requests') {
      const made = {
        id: 'r' + (world.requests.length + 1),
        title: 'New',
        formatFamily: 'manga',
        span: { kind: 'volume', start: 1, end: 1 },
        stage: 'Looking for a copy',
        updatedAt: Date.now(),
        canCancel: true,
        ...sent,
      };
      world.requests.push(made);
      return say(made, 201);
    }
    if (path === 'acquire/follows' && method === 'GET') return say({ follows: world.follows });
    if (path === 'acquire/follows') {
      const kept = { id: 'f1', title: '', formatFamily: 'manga', paused: false, ...sent };
      world.follows = [kept];
      for (const one of Object.values(world.details))
        if (one.workId === sent.workId || !sent.workId) one.follow = kept;
      return say(kept, 201);
    }
    if (path.startsWith('acquire/follows/')) {
      if (method === 'PATCH') Object.assign(world.follows[0], sent);
      else {
        world.follows = [];
        for (const one of Object.values(world.details)) one.follow = null;
      }
      return say(world.follows[0] ?? {});
    }
    const [, asked, verb] = path.match(/^acquire\/requests\/([^/]+)\/?(.*)$/) ?? [];
    if (verb === 'candidates') return say(world.candidates[asked] ?? { revision: 1, candidates: [] });
    if (verb === 'grab') {
      if (sent.revision !== world.candidates[asked].revision)
        return say({ error: 'This request has changed. Check its status and try again.' }, 409);
      return say({ ok: true });
    }
    if (asked) return say({ ok: true });
    if (path === 'discover') {
      const format = url.searchParams.get('format');
      if (world.search) return world.search(format, say, route);
      return say({ works: world.works.filter((w) => !format || w.formatFamily === format), providers: [] });
    }
    if (path.startsWith('discover/cover/')) return picture(path.split('/').at(-1));
    if (path.startsWith('discover/work/')) {
      const key = decodeURIComponent(path.split('/').at(-1));
      const about = world.details[key] ?? world.works.find((w) => w.workKey === key);
      return about ? say({ editions: [], follow: null, ...about }) : gone();
    }
    const [, id, rest] = path.match(/^(?:owner\/)?editions\/([^/]+)\/?(.*)$/) ?? [];
    const b = world.books.find((one) => one.editionId === id);
    if (!b) return gone();
    if (rest === 'cover') return picture(b.art);
    if (rest === 'hide') {
      world.hidden[sent.hidden ? 'add' : 'delete'](id);
      return say({ ok: true, hidden: sent.hidden });
    }
    if (path.startsWith('owner/')) {
      const expected = sent?.expectedRevision ?? Number(url.searchParams.get('expected_revision') ?? NaN);
      if (expected !== b.manifestRevision) {
        return say(
          { error: 'This edition changed. Reload it and try again.', manifestRevision: b.manifestRevision },
          409,
        );
      }
      if (method === 'PATCH')
        Object.assign(b, sent, { expectedRevision: undefined, manifestRevision: expected + 1 });
      if (method === 'DELETE') world.books = world.books.filter((one) => one !== b);
      return say({ ok: true });
    }
    return gone();
  });
}
export { FORMAT };
