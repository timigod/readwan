import type { DeviceClass, ReaderTheme } from '../../../../packages/core/interaction-contract.ts';
import { PagedReader } from './engine/paged.ts';
import { Probe } from './engine/probe.ts';
import { StripCanvasReader } from './engine/strip-canvas.ts';
import { StripReader } from './engine/strip.ts';
import type { FixtureId, FixtureManifest } from './fixtures/spec.ts';
import type { BackendKind } from './gpu/types.ts';
import './style.css';

export interface OpenOptions {
  fixture: FixtureId;
  engine: 'paged' | 'guided' | 'strip' | 'strip-canvas';
  backend: BackendKind | 'auto';
  theme: ReaderTheme;
  crop: boolean;
  enhance: boolean;
  page: number;
  device: DeviceClass;
  snap: boolean;
  background: string | null;
}

type Reader = PagedReader | StripReader | StripCanvasReader;

/** Handle for the benchmark, which opens readers directly instead of clicking through the toolbar. */
export interface Spike {
  reader: Reader | null;
  chromeToggles: number;
  open(options: Partial<OpenOptions>): Promise<void>;
  close(): Promise<void>;
}

declare global {
  interface Window {
    __spike: Spike;
  }
}

const shell = document.querySelector('#reader') as HTMLElement;
const bar = document.querySelector('#bar') as HTMLElement;
const place = document.querySelector('#place') as HTMLElement;
const probe = new Probe();
window.__readwanProbe = probe;

function deviceClass(): DeviceClass {
  const short = Math.min(innerWidth, innerHeight);
  if (short < 600) return 'phone';
  return short < 850 ? 'tablet' : 'desktop';
}

const defaults: OpenOptions = {
  fixture: 'manga',
  engine: 'paged',
  backend: 'auto',
  theme: 'oled-dark',
  crop: true,
  enhance: true,
  page: 0,
  device: deviceClass(),
  snap: true,
  background: null,
};

const manifests = new Map<FixtureId, FixtureManifest>();
async function manifestOf(id: FixtureId): Promise<FixtureManifest> {
  const known =
    manifests.get(id) ?? ((await (await fetch(`/fixtures/${id}.json`)).json()) as FixtureManifest);
  manifests.set(id, known);
  return known;
}

/** Progress arrives every frame; the page is touched only when the words change. */
function showPlace(text: string): void {
  if (place.textContent !== text) place.textContent = text;
}

const spike: Spike = {
  reader: null,
  chromeToggles: 0,
  async open(partial) {
    await spike.close();
    const o = { ...defaults, device: deviceClass(), ...partial };
    const manifest = await manifestOf(o.fixture);
    const onToggleChrome = () => {
      spike.chromeToggles++;
      bar.hidden = !bar.hidden;
    };
    if (o.engine === 'strip' || o.engine === 'strip-canvas') {
      const options = {
        device: o.device,
        startPage: o.page,
        pageUrl: (page: { file: string }) => '/fixtures/' + page.file,
        snap: o.snap,
        ...(o.background ? { background: o.background } : {}),
        onToggleChrome,
        onProgress: (_: unknown, chapter: number) => {
          showPlace(`Chapter ${chapter + 1}`);
        },
      };
      spike.reader =
        o.engine === 'strip'
          ? new StripReader(shell, manifest, options, probe)
          : await StripCanvasReader.open(shell, manifest, { ...options, backend: o.backend }, probe);
      return;
    }
    spike.reader = await PagedReader.open(
      shell,
      manifest,
      {
        guided: o.engine === 'guided',
        crop: o.crop,
        theme: o.theme,
        device: o.device,
        backend: o.backend,
        enhance: o.enhance,
        startPage: o.page,
        pageUrl: (page: { file: string }) => '/fixtures/' + page.file,
        onToggleChrome,
        onProgress: (page, count) => {
          showPlace(`${page + 1} of ${count}`);
        },
      },
      probe,
    );
  },
  async close() {
    const { reader } = spike;
    spike.reader = null;
    await reader?.dispose();
  },
};
window.__spike = spike;

const books: Record<string, Partial<OpenOptions>> = {
  Manga: { fixture: 'manga', engine: 'paged' },
  Comic: { fixture: 'comic', engine: 'guided' },
  Webtoon: { fixture: 'webtoon', engine: 'strip' },
  'Webtoon, single canvas': { fixture: 'webtoon', engine: 'strip-canvas' },
};
for (const [label, options] of Object.entries(books)) {
  const button = document.createElement('button');
  button.textContent = label;
  button.addEventListener('click', () => void spike.open(options));
  bar.insertBefore(button, place);
}

// ?idle leaves the page empty for the benchmark; otherwise any option can be set in the address.
const query = new URLSearchParams(location.search);
if (!query.has('idle')) {
  const picked: Record<string, string | number | boolean> = {};
  for (const [key, value] of query) {
    if (key in defaults)
      picked[key] = key === 'page' ? Number(value) : /^(true|false)$/.test(value) ? value === 'true' : value;
  }
  void spike.open(picked as Partial<OpenOptions>);
}
