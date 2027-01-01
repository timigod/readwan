// The outside world of a library that can look for books, on this machine: three catalogues to
// search and one source that signs for what it hands over. The server under test is the real one.
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { zipSync } from 'fflate';

const KEY = 'only-for-this-test';
const covers = '../design-system/art/covers/';
const words = 'sea';

/** Books, by the number in their address. `art` is a cover of the samples. */
const books = {
  1: {
    title: 'Moby-Dick',
    by: 'Herman Melville',
    year: 1851,
    art: 'moby-dick',
    about:
      'Ishmael goes to sea on the **Pequod**, whose captain has one thing on his mind.<br>He hunts the white whale that took his leg, across every ocean, with a crew from all over the world. The book is a chase, a sermon, a joke and a catalogue of everything known about whales, told by the one man who came back.\r\n\r\nFrom [the first edition](https://example.org/first).\r\n\r\n----------\r\nAlso contained in:\r\n\r\n - [Collected Novels](https://example.org/collected)',
  },
  2: { title: 'The Book of Tea', by: 'Kakuzo Okakura', year: 1906, art: 'book-of-tea' },
  3: { title: 'Middlemarch', by: 'George Eliot', year: 1871, art: 'middlemarch' },
  4: { title: 'Walden', by: 'Henry David Thoreau', year: 1854, art: 'walden' },
  5: {
    title: 'The Wind in the Willows, with Other Tales from Along the River Bank and the Wild Wood',
    by: 'Kenneth Grahame',
    year: 1908,
  },
  // Its cover is an address where nothing answers.
  6: { title: 'Letters from the Lighthouse', by: 'Ada Whitlock', year: 1932, art: 'gone' },
};
const series = {
  71: {
    title: 'Harbour Cat',
    type: 'Manga',
    by: 'Mio Arai',
    year: '2019',
    status: '6 Volumes (Ongoing)',
    art: 'harbour-cat',
    about:
      'A cat keeps the lighthouse company through one long autumn.\n\nEvery boat that comes in brings a story, and *every* story ends with something to eat.',
  },
  72: {
    title: 'Night Ferry',
    type: 'Manga',
    by: 'Ren Kisaragi',
    year: '2014',
    status: '12 Volumes (Complete)',
    art: 'night-ferry',
    about: 'The last boat of the evening, and the people who miss it.',
  },
  73: {
    title: 'Paper Cranes',
    type: 'Manga',
    by: 'Sora Endo',
    year: '2021',
    status: '2 Volumes (Hiatus)',
    art: 'paper-cranes',
  },
  74: {
    title: 'Moonlit Laundry',
    type: 'Manhwa',
    by: 'Han Seo',
    year: '2022',
    status: 'Ongoing',
    latest: 48,
    art: 'moonlit-laundry',
  },
};
const comics = {
  8: { title: 'Low Orbit', year: 1977, count: 500, art: 'low-orbit', publisher: 'Perigee' },
  9: { title: 'The Salt Road', year: 2016, count: 6, art: 'salt-road', publisher: 'Dry Press', type: 'Trade Paperback' },
};
const cover = (name) => `https://art.example.org/${name}.jpg`;
const month = (n) => new Date(Date.UTC(1977, n, 4)).toISOString().slice(0, 10);

const answers = {
  'GET /search.json': ({ query }) => {
    const asked = query.get('q');
    const id = asked.match(/OL(\d+)W/)?.[1];
    return {
      docs: Object.entries(books)
        .filter(([key, b]) => (id ? key === id : hit(asked, b.title, b.by)))
        .map(([key, b]) => ({
          key: `/works/OL${key}W`,
          title: b.title,
          author_name: [b.by],
          first_publish_year: b.year,
          ...(b.art && { cover_i: 100 + Number(key) }),
        })),
    };
  },
  'POST /series/search': ({ body }) => ({
    results: Object.entries(series)
      .filter(([, s]) => hit(body.search, s.title, s.by))
      .map(([id, s]) => ({ record: record(id, s) })),
  }),
  'GET /series/': ({ query }) => ({
    next: null,
    results: Object.entries(comics)
      .filter(([, c]) => hit(query.get('q'), c.title))
      .map(([id, c]) => ({
        id: Number(id),
        series: `${c.title} (${c.year})`,
        series_type: { name: c.type },
        year_began: c.year,
        issue_count: c.count,
        publisher: { name: c.publisher },
      })),
  }),
};
const hit = (asked, ...texts) =>
  asked.toLowerCase() === words || texts.some((t) => t.toLowerCase().includes(asked.toLowerCase()));
/** A search result says less than the page of the series itself. */
const record = (id, s, full = false) => ({
  series_id: Number(id),
  title: s.title,
  type: s.type,
  year: s.year,
  image: { url: { original: cover(s.art) } },
  description: s.about,
  ...(full && { status: s.status, latest_chapter: s.latest, authors: [{ name: s.by }] }),
});

/** A picture of its own for every number, so that no two files are the same. */
const page = (name, number, quality = 90) =>
  sharp(covers + name + '.jpg')
    .resize(600, 900)
    .composite([
      {
        input: { create: { width: 1 + number, height: 1, channels: 3, background: '#808080' } },
        left: 0,
        top: 0,
      },
    ])
    .jpeg({ quality })
    .toBuffer();
const zip = (files) => Buffer.from(zipSync(files, { level: 0 }));
const text = (markup) => Buffer.from('<?xml version="1.0" encoding="UTF-8"?>' + markup);
/** A comic whose cover is one of the samples. */
export async function comic(name, number, info = '', count = 2) {
  const first = await page(name, number);
  const rest =
    count > 2
      ? await sharp({ create: { width: 120, height: 180, channels: 3, background: '#e8e0d0' } })
          .jpeg({ quality: 50 })
          .toBuffer()
      : await page(name, number + 200);
  const pages = { '001.jpg': first };
  for (let i = 2; i <= count; i++) pages[`${String(i).padStart(3, '0')}.jpg`] = rest;
  if (info) pages['ComicInfo.xml'] = text(`<ComicInfo>${info}</ComicInfo>`);
  return zip(pages);
}
async function epub({ title, by, art }) {
  const at = 'OEBPS/';
  return zip({
    mimetype: Buffer.from('application/epub+zip'),
    'META-INF/container.xml': text(
      '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    ),
    [at + 'book.opf']: text(
      `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">urn:test:${art}</dc:identifier><dc:title>${title}</dc:title><dc:creator>${by}</dc:creator><dc:language>en</dc:language><meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="one" href="one.xhtml" media-type="application/xhtml+xml"/><item id="cover" href="cover.jpg" media-type="image/jpeg" properties="cover-image"/></manifest><spine><itemref idref="one"/></spine></package>`,
    ),
    [at + 'nav.xhtml']: text(
      '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head><body><nav epub:type="toc"><ol><li><a href="one.xhtml">One</a></li></ol></nav></body></html>',
    ),
    [at + 'one.xhtml']: text(
      `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>One</title></head><body><h1>${title}</h1>${'<p>The evening came in from the sea, and nobody in the house had anything left to do but read.</p>'.repeat(40)}</body></html>`,
    ),
    [at + 'cover.jpg']: await page(art, 0),
  });
}

export async function catalogue(folder) {
  const world = {
    /** What the source has: the title, then the numbers. A title without numbers is a book. */
    copies: new Map(),
    searches: [],
    fetched: [],
    runs: new Map(),
    ongoing: { title: 'Crossing', count: 2, year: 2026 },
    /** Turned on, a catalogue answers nothing. */
    down: false,
    asked: [],
    /** While someone holds this, the source finds or sends nothing. */
    gates: { search: Promise.resolve(), fetch: Promise.resolve() },
    /** Keeps `step` waiting until the function it gives back is called. */
    hold(step) {
      let release;
      world.gates[step] = new Promise((resolve) => (release = resolve));
      return release;
    },
  };
  async function answer(method, path, query, raw, headers) {
    const body = raw.length ? JSON.parse(raw) : undefined;
    if (path.startsWith('/v1/')) {
      const signed = createHmac('sha256', KEY)
        .update(headers['x-readwan-timestamp'] + '.')
        .update(raw);
      assert.equal(headers['x-readwan-signature-256'], 'sha256=' + signed.digest('hex'));
      if (path === '/v1/search') {
        await world.gates.search;
        world.searches.push(body);
        const { title, edition, format } = body;
        if (world.offers) return world.offers.map((name) => ({
          id: name, name, token: JSON.stringify([title, edition.start, name, format, edition.kind]), format_hint: 'cbz',
        }));
        if (!world.copies.get(title)?.includes(edition.start)) return [];
        const number = String(edition.start).padStart(2, '0');
        const mark = { volume: ' v', issue: ' ', chapter: ' ch' }[edition.kind];
        const name = format === 'book' ? title : title + mark + number;
        const token = JSON.stringify([title, edition.start, undefined, format, edition.kind]);
        return [{ id: name, name, token, format_hint: format === 'book' ? 'epub' : 'cbz' }];
      }
      await world.gates.fetch;
      const [title, number, offered, format, kind] = JSON.parse(body.token);
      world.fetched.push(offered);
      const book = Object.values(books).find((b) => b.title === title);
      if (book) return epub(book);
      const pages = format === 'comic' ? (kind === 'volume' ? 60 : 12) : 2;
      return comic(
        [...Object.values(series), ...Object.values(comics)].find((s) => s.title === title).art,
        number,
        '',
        pages,
      );
    }
    world.asked.push(path + (query.get('q') ?? body?.search ?? ''));
    if (world.down) return undefined;
    const known = answers[`${method} ${path}`];
    if (known) return known({ query, body });
    if (method === 'GET' && path.startsWith('/series/name/')) return { results: [] };
    const [, id, rest] = path.match(/^\/(?:works\/OL|series\/)(\d+)W?(.*)$/) ?? [];
    if (path.startsWith('/works/') && books[id])
      return rest === '.json'
        ? { type: { key: '/type/work' }, title: books[id].title, description: books[id].about }
        : {
            entries: [
              { key: `/books/OL${id}M`, title: books[id].title, languages: [{ key: '/languages/eng' }] },
            ],
          };
    if (world.runs.has(id)) return world.runs.get(id);
    if (series[id]) return record(id, series[id], true);
    const run = id === '10' ? world.ongoing : comics[id];
    if (run && rest === '/')
      return {
        id: Number(id),
        name: run.title,
        series_type: { name: run.type },
        language: 'en',
        status: 'Ongoing',
        year_began: run.year,
        issue_count: run.count,
        publisher: { name: run.publisher },
        desc: '<p>Gardeners on the last station that still grows its own tomatoes.</p><p>One of them has started to hear the <b>radio</b> answer back.</p>',
        attribution: [{ source: 'Grand Comics Database', url: 'https://www.comics.org/series/' + id }],
      };
    if (run && rest === '/issue_list/') {
      const at = Number(query.get('page') ?? 1);
      // Keep 500 issues on multiple pages without exhausting the search rate limit
      // before the detail request's deadline on fast runs.
      const size = 250;
      return {
        next: at * size < run.count ? 'more' : null,
        results: Array.from({ length: Math.min(size, run.count - (at - 1) * size) }, (_, i) => {
          const n = (at - 1) * size + i + 1;
          return {
            id: n,
            number: String(n),
            issue: `${run.title} (${run.year}) #${n}`,
            store_date: month(n),
            ...(n === 1 && { image: cover(run.art) }),
          };
        }),
      };
    }
    return undefined;
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const raw = Buffer.concat(await req.toArray());
    const reply = await answer(req.method, url.pathname, url.searchParams, raw, req.headers).catch((e) => {
      console.error('catalogue', req.url, e.message);
    });
    if (Buffer.isBuffer(reply)) return res.writeHead(200, { 'Content-Type': 'application/zip' }).end(reply);
    res.writeHead(reply ? 200 : 400, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply ?? {}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  writeFileSync(join(folder, 'source-key'), KEY);
  world.settings = join(folder, 'catalogue.json');
  writeFileSync(
    world.settings,
    JSON.stringify({
      local_catalogue: true,
      open_library_url: base,
      mangaupdates_url: base,
      gcd_url: base,
      metron: { url: base, key_file: 'source-key' },
      source_providers: [{ id: 'shelf', url: base, key_file: 'source-key' }],
    }),
  );
  world.close = () => server.close();
  return world;
}

/** Covers come from other sites. Here they come from the samples, and one of them never does. */
export async function pictures(context) {
  const refused = [];
  await context.route(/^https:\/\/(covers\.openlibrary\.org|art\.example\.org)\//, (route) => {
    const request = route.request();
    if (request.headers().referer) refused.push(request.headers().referer);
    const id = request.url().match(/\/id\/10(\d)-/)?.[1];
    const name = id ? books[id].art : request.url().match(/([\w-]+)\.jpg$/)[1];
    return name === 'gone'
      ? route.fulfill({ status: 404, body: '' })
      : route.fulfill({ path: covers + name + '.jpg', contentType: 'image/jpeg' });
  });
  return refused;
}
