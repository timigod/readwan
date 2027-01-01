// Offline catalogue, Newznab feed and downloader. Only title and byte count
// survive from the two index snapshots. All delivered pages are local samples.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const corpus = [
  ['Fredrik Backman - [Beartown 02] - Us Against You (epub)', 3893000],
  ['Solo Leveling Vol.01 (Digital)(AkaHummingBird)', 68052582, 1],
];
const solo = [
  ['Yen.Press-Solo.Leveling.Ragnarok.Vol.02.comic.2026.Retail.Comic', 805043000],
  ['Yen.Press-Solo.Leveling.Vol.01.2021.Retail.Comic', 875932000, 1],
  ['Yen.Press-Solo.Leveling.Vol.02.2021.Retail.Comic', 832216000, 2],
  ['Yen.Press-Solo.Leveling.Vol.03.2021.Retail.Comic', 875933000, 3],
  ['Yen.Press-Solo.Leveling.Vol.04.2022.Retail.Comic', 897652000, 4],
];
// Also offer a plain label for older servers without publisher disambiguation.
// Volume 5 has no match. 4 pauses, 3 stays in progress, 1 and 2 complete.
const rows = [...corpus, ...solo, ...solo.slice(1).flatMap(([, size, n]) =>
  ['v0', 'Vol. 0', 'Volume 0'].map(prefix => [`Solo Leveling ${prefix}${n}.cbz`, size, n]))];
const record = {
  series_id: 71, title: 'Solo Leveling', type: 'Manga', status: '15 Volumes (Complete)',
  year: '2018', authors: [{ name: 'Chugong' }],
  image: { url: { original: 'https://cdn.mangaupdates.com/image/replay.jpg' } },
};

export async function replay(folder, makeBook) {
  const spool = join(folder, 'completed');
  mkdirSync(spool);
  const paths = new Map();
  for (const n of [1, 2]) {
    const path = join(spool, `Solo Leveling v0${n}.cbz`);
    writeFileSync(path, await makeBook(n));
    paths.set(n, path);
  }
  const submitted = new Set();
  let searches = 0;
  const server = createServer(async (req, res) => {
    const { pathname, searchParams: q } = new URL(req.url, base);
    const json = value => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (pathname === '/series/search') {
      const { search } = JSON.parse(Buffer.concat(await req.toArray()));
      return json({ results: ['solo levelling', 'solo leveling'].includes(search.toLowerCase()) ? [{ record }] : [] });
    }
    if (pathname === '/series/71') return json(record);
    if (pathname === '/search.json') return json({ docs: [] });
    if (pathname === '/feed') {
      if (q.get('t') === 'caps') return res.end('<caps><searching><search available="yes"/></searching></caps>');
      searches++;
      const items = rows.map(([title, size], i) =>
        `<item><guid>replay-${i}</guid><title>${title}</title><size>${size}</size><link>${base}/file/${i}</link></item>`);
      return res.writeHead(200, { 'Content-Type': 'application/xml' })
        .end(`<rss version="2.0"><channel>${items.join('')}</channel></rss>`);
    }
    if (pathname !== '/api') return json({ results: [], next: null });
    const mode = q.get('mode');
    if (q.get('name') === 'delete') return json({ status: true, nzo_ids: [] });
    if (mode === 'addurl') {
      const index = Number(new URL(q.get('name')).pathname.split('/').at(-1));
      const n = rows[index]?.[2];
      if (!n) return json({ status: false, nzo_ids: [] });
      submitted.add(n);
      return json({ status: true, nzo_ids: ['volume' + n] });
    }
    const id = q.get('nzo_ids');
    const n = Number(id?.slice(6));
    const slot = { nzo_id: id, mb: '100', mbleft: '65', bytespersec: 4096 };
    if (mode === 'queue') return json({ queue: {
      diskspace1: '500', slots: n >= 3 ? [{ ...slot, status: n === 4 ? 'Paused' : 'Downloading' }] : [],
    } });
    if (mode === 'history') return json({ history: {
      slots: paths.has(n) ? [{ ...slot, status: 'Completed', storage: paths.get(n) }] : [],
    } });
    res.writeHead(400).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const settings = join(folder, 'acquire.json');
  writeFileSync(join(folder, 'replay-key'), 'local-replay-only');
  writeFileSync(settings, JSON.stringify({
    local_catalogue: true, open_library_url: base, mangaupdates_url: base, gcd_url: base,
    metron: { url: base, key_file: 'replay-key' },
    indexers: [{ id: 'replay', url: base + '/feed', key_file: 'replay-key' }],
    sabnzbd: { url: base + '/api', key_file: 'replay-key', spool: 'completed' },
  }));
  return { settings, submitted, get searches() { return searches; }, close() {
    server.close();
    server.closeAllConnections();
  } };
}
