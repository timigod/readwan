import type { DualAnchor, Highlight } from '../../../../packages/foliate-fork/dual-anchor.ts';
import type { ArchiveOpened } from './archive-port.ts';
import type { OpenArchive } from './archive.worker.ts';
import type { RendererEvent, ThemeSettings } from './bridge.ts';
import type { DownloadReply, DownloadRequest } from './download.worker.ts';
import { cleanUp, getObject, removeAccountFiles } from './offline/objects.ts';
import type { SyncResponse } from './offline/protocol.ts';
import { OfflineStore, UnsyncedChangesError, type PublicationRecord } from './offline/store.ts';
import { ReaderFrame } from './reader-frame.ts';
import { painted } from './renderer-port.ts';
import { PALETTES } from './theme.ts';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const rendererOrigin = document.querySelector<HTMLMetaElement>('meta[name="readwan-renderer-origin"]')!.content;
const LAST_ACCOUNT = 'readwan:last-account';
const HIGHLIGHT_COLORS: Record<string, string> = { amber: '#f0b429' };

const frames = {
  epub: new ReaderFrame(`${rendererOrigin}/epub.html`, 'Book'),
  pdf: new ReaderFrame(`${rendererOrigin}/pdf.html`, 'Document'),
};
const archiveWorker = new Worker(new URL('./archive.worker.ts', import.meta.url), { type: 'module' });

let store: OfflineStore;
let theme: ThemeSettings = { name: 'oled-dark', fontSize: 18, fontFamily: 'book' };
let requestId = 0; // the newest request to load a book; older ones stop
let open: { publication: PublicationRecord; frame: ReaderFrame; lastSaved: string | null } | null = null;
let selection: DualAnchor | null = null;
let returnTo: string | null = null;
let lastResumeMs: number | null = null;

// --- Account ----------------------------------------------------------------

async function findAccount(): Promise<string> {
  try {
    const response = await fetch('/api/session');
    const { account } = (await response.json()) as { account: string };
    localStorage.setItem(LAST_ACCOUNT, account);
    return account;
  } catch (error) {
    // offline: whoever used this device last is still signed in on it
    const account = localStorage.getItem(LAST_ACCOUNT);
    if (account) return account;
    throw error;
  }
}

async function signOut(): Promise<void> {
  await closeBook();
  try {
    await sync();
  } catch {
    // offline: `destroy` refuses below if that would lose anything
  }
  try {
    await store.destroy();
  } catch (error) {
    if (!(error instanceof UnsyncedChangesError)) throw error;
    return say('You have changes that are not saved to your library yet. Connect to the internet, then sign out.');
  }
  await removeAccountFiles(store);
  localStorage.removeItem(LAST_ACCOUNT);
  localStorage.removeItem(lastBookKey());
  await fetch('/api/sign-out', { method: 'POST' });
  location.reload();
}

const sync = () =>
  store.sync(async (request) => {
    const response = await fetch('/api/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    });
    if (!response.ok) throw new Error(`Sync failed: ${response.status}`);
    return (await response.json()) as SyncResponse;
  });

let syncTimer = 0;
function syncSoon(): void {
  clearTimeout(syncTimer);
  syncTimer = window.setTimeout(() => sync().catch(() => {}), 1500);
}

// --- Library ----------------------------------------------------------------

async function showLibrary(): Promise<void> {
  const local = await store.listPublications();
  let all = local;
  try {
    all = (await (await fetch('/api/library')).json()) as PublicationRecord[];
  } catch {
    // offline: only what is on this device
  }
  const list = $('books');
  const items = await Promise.all(
    all.map(async (publication) => {
      const isLocal = local.some((p) => p.editionId === publication.editionId) && (await getObject(store, publication));
      const progress = await store.getProgress(publication.editionId);
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.dataset.edition = publication.editionId;
      const title = document.createElement('strong');
      title.textContent = publication.title;
      const status = document.createElement('span');
      status.textContent = !isLocal ? 'Download' : progress ? `${Math.round(progress.resumeLocator.fraction * 100)}%` : 'Start reading';
      button.append(title, status);
      button.onclick = async (event) => {
        if (!isLocal) {
          status.textContent = 'Downloading';
          const reply = await download(publication);
          if (!reply.ok) say(reply.reason);
          return showLibrary();
        }
        const now = performance.now();
        const ts = event.timeStamp;
        const startedAt = Number.isFinite(ts) && ts >= 0 && ts <= now && now - ts < 5000 ? ts : now;
        await openBook(publication, startedAt);
      };
      item.append(button);
      return item;
    }),
  );
  list.replaceChildren(...items);
}

function download(publication: PublicationRecord): Promise<DownloadReply> {
  const worker = new Worker(new URL('./download.worker.ts', import.meta.url), { type: 'module' });
  return new Promise<DownloadReply>((resolve) => {
    worker.onmessage = ({ data }) => resolve(data);
    worker.onerror = () => resolve({ ok: false, reason: 'The download did not finish. Try again.' });
    worker.postMessage({
      account: store.account,
      publication,
      url: `/api/objects/${publication.sha256}`,
    } satisfies DownloadRequest);
  }).finally(() => worker.terminate());
}

// --- Reading ----------------------------------------------------------------

function openArchive(publication: PublicationRecord, port: MessagePort): Promise<ArchiveOpened> {
  const reply = new MessageChannel();
  return new Promise((resolve) => {
    reply.port1.onmessage = ({ data }) => {
      reply.port1.close();
      resolve(data);
    };
    archiveWorker.postMessage(
      { account: store.account, namespace: store.namespace, publication, port, reply: reply.port2 } satisfies OpenArchive,
      [port, reply.port2],
    );
  });
}

async function getHighlights(editionId: string): Promise<Highlight[]> {
  return (await store.listHighlights(editionId)).map(({ id, color, anchor }) => ({
    id,
    color: HIGHLIGHT_COLORS[color] ?? HIGHLIGHT_COLORS.amber!,
    anchor: JSON.parse(anchor) as DualAnchor,
  }));
}

/** What a book needs to know from this device to open where the reader left it. */
async function readPlace(editionId: string) {
  const [progress, highlights] = await Promise.all([store.getProgress(editionId), getHighlights(editionId)]);
  return {
    position: progress?.resumeLocator.canonical ?? null,
    fraction: progress?.resumeLocator.fraction ?? 0,
    highlights,
  };
}
type Place = Awaited<ReturnType<typeof readPlace>>;
type Loaded = { ok: true } | { ok: false; reason: string };

/** Null if another book was asked for in the meantime. */
async function loadBook(publication: PublicationRecord, reading: Promise<Place>): Promise<Loaded | null> {
  const id = ++requestId;
  const frame = frames[publication.format];
  const { port1, port2 } = new MessageChannel();
  const [archive, { position, highlights }] = await Promise.all([openArchive(publication, port1), reading, frame.ready]);
  if (id !== requestId) return null;
  if (!archive.ok) return archive;
  for (const f of Object.values(frames)) f.element.hidden = f !== frame;
  const settled = frame.waitFor(
    (event): event is Extract<RendererEvent, { type: 'opened' | 'open-failed' }> =>
      (event.type === 'opened' || event.type === 'open-failed') && event.requestId === id,
  );
  const common = { requestId: id, theme, position };
  frame.send(
    publication.format === 'epub'
      ? { type: 'open-epub', ...common, editionHash: publication.sha256, entries: archive.entries, highlights }
      : { type: 'open-pdf', ...common, size: publication.size },
    [port2],
  );
  const event = await settled;
  if (id !== requestId) return null;
  return event.type === 'opened' ? { ok: true } : { ok: false, reason: event.reason };
}

/*
 * While the library is showing, the book read last is laid out behind it, at the
 * saved place. Opening it then only has to uncover it.
 */
let ahead: { publication: PublicationRecord; place: Promise<Place>; loaded: Promise<Loaded | null> } | null = null;
const lastBookKey = () => `readwan:last-book:${store.account}`;

async function openAhead(): Promise<void> {
  const before = requestId;
  const editionId = localStorage.getItem(lastBookKey());
  const publication = (await store.listPublications()).find((p) => p.editionId === editionId);
  if (publication?.format !== 'epub' || open || before !== requestId) return;
  const place = readPlace(publication.editionId);
  ahead = { publication, place, loaded: loadBook(publication, place) };
  // a problem is reported when the reader asks for the book, not before
  await ahead.loaded;
}

/** The book behind the library, unless it or the saved place changed since. */
async function takeAhead(publication: PublicationRecord, place: Promise<Place>): Promise<boolean> {
  const candidate = ahead;
  ahead = null;
  if (candidate?.publication.sha256 !== publication.sha256) return false;
  const [then, now] = await Promise.all([candidate.place, place]);
  if (JSON.stringify(then) !== JSON.stringify(now)) return false;
  return (await candidate.loaded)?.ok === true;
}

async function openBook(publication: PublicationRecord, startedAt = performance.now()): Promise<boolean> {
  lastResumeMs = null;
  const frame = frames[publication.format];
  const reading = readPlace(publication.editionId);
  const opening = { publication, frame, lastSaved: null };
  if (await takeAhead(publication, reading)) {
    open = opening;
    document.body.dataset.view = 'reader';
    const shown = frame.waitFor((event): event is { type: 'shown' } => event.type === 'shown');
    frame.send({ type: 'show' });
    await Promise.all([shown, painted()]);
  } else {
    const loading = loadBook(publication, reading);
    await reading;
    open = opening;
    document.body.dataset.view = 'reader';
    const loaded = await loading;
    if (open !== opening || !loaded) return false; // closed meanwhile
    if (!loaded.ok) {
      say(loaded.reason);
      await closeBook();
      return false;
    }
  }
  if (open !== opening) return false;
  lastResumeMs = performance.now() - startedAt;
  localStorage.setItem(lastBookKey(), publication.editionId);
  $('title').textContent = publication.title;
  $('progress').textContent = `${Math.round((await reading).fraction * 100)}%`;
  frame.element.focus();
  return true;
}

async function closeBook(): Promise<void> {
  if (!open) return;
  const { frame } = open;
  open = null;
  requestId += 1; // whatever is still loading is no longer wanted
  setSelection(null);
  setReturn(null);
  const closed = frame.waitFor((event): event is { type: 'closed' } => event.type === 'closed');
  frame.send({ type: 'close' });
  await closed;
  document.body.dataset.view = 'library';
  delete document.body.dataset.chrome;
  await showLibrary();
  void openAhead().catch(() => {});
}

function onRendererEvent(frame: ReaderFrame, event: RendererEvent): void {
  if (!open || open.frame !== frame) return;
  const { publication } = open;
  switch (event.type) {
    case 'moved':
      $('progress').textContent = `${Math.round(event.fraction * 100)}%`;
      if (event.position === open.lastSaved) return;
      open.lastSaved = event.position;
      store
        .recordProgress(
          publication.editionId,
          { fraction: event.fraction, canonical: event.position },
          { completed: event.atEnd },
        )
        .then(syncSoon, () => say('Your place could not be saved on this device.'));
      return;
    case 'jumped':
      return setReturn(event.from);
    case 'selected':
      return setSelection(event.anchor);
    case 'highlight-tapped':
      return void removeHighlight(event.id);
    case 'toggle-chrome':
      if (document.body.dataset.chrome) delete document.body.dataset.chrome;
      else document.body.dataset.chrome = 'shown';
      return;
    case 'external-link':
      return askToLeave(event.href);
    case 'problem':
      return say(event.reason);
  }
}

function setSelection(anchor: DualAnchor | null): void {
  selection = anchor;
  $('highlight').hidden = anchor === null;
}

async function addHighlight(anchor: DualAnchor): Promise<string | null> {
  if (!open) return null;
  const { publication, frame } = open;
  const id = await store.addHighlight(publication.editionId, {
    anchor: JSON.stringify(anchor),
    quote: anchor.exactQuote,
    color: 'amber',
  });
  frame.send({ type: 'highlight', highlight: { id, color: HIGHLIGHT_COLORS.amber!, anchor } });
  setSelection(null);
  syncSoon();
  return id;
}

async function removeHighlight(id: string): Promise<void> {
  if (!(await confirmWith('Remove this highlight?', 'Remove'))) return;
  await store.deleteHighlight(id);
  open?.frame.send({ type: 'remove-highlight', id });
  syncSoon();
}

function setReturn(position: string | null): void {
  returnTo = position;
  $('return').hidden = position === null;
}

function askToLeave(href: string): void {
  void confirmWith(`Open ${new URL(href).host} in a new tab?`, 'Open').then((yes) => {
    if (yes) globalThis.open(href, '_blank', 'noopener,noreferrer');
  });
}

function setTheme(change: Partial<ThemeSettings>): void {
  theme = { ...theme, ...change };
  const { page, ink, scheme } = PALETTES[theme.name];
  const root = document.documentElement;
  root.style.setProperty('--page', page);
  root.style.setProperty('--ink', ink);
  root.style.colorScheme = scheme;
  for (const frame of Object.values(frames)) frame.send({ type: 'set-theme', theme });
}

// --- Small UI ---------------------------------------------------------------

function say(text: string): void {
  const message = $('message');
  message.textContent = text;
  message.hidden = false;
  setTimeout(() => (message.hidden = true), 6000);
}

function confirmWith(question: string, action: string): Promise<boolean> {
  const dialog = $<HTMLDialogElement>('confirm');
  $('question').textContent = question;
  $('yes').textContent = action;
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise((resolve) =>
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'yes'), { once: true }),
  );
}

$('back').onclick = () => void closeBook();
$('sign-out').onclick = () => void signOut();
$('smaller').onclick = () => setTheme({ fontSize: Math.max(12, theme.fontSize - 2) });
$('larger').onclick = () => setTheme({ fontSize: Math.min(36, theme.fontSize + 2) });
$<HTMLSelectElement>('theme').onchange = (event) =>
  setTheme({ name: (event.target as HTMLSelectElement).value as ThemeSettings['name'] });
$('highlight').onclick = () => selection && void addHighlight(selection);
$('return').onclick = () => {
  if (returnTo) open?.frame.send({ type: 'go-to', target: { position: returnTo } });
  setReturn(null);
};
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') sync().catch(() => {});
});

async function start(): Promise<void> {
  for (const [name, frame] of Object.entries(frames)) {
    frame.element.id = `frame-${name}`;
    frame.listen((event) => onRendererEvent(frame, event));
    $('stage').append(frame.element);
  }
  setTheme({});
  store = await OfflineStore.open({ account: await findAccount() });
  $('account').textContent = store.account;
  await sync().catch(() => {});
  await cleanUp(store);
  await showLibrary();
  await Promise.all(Object.values(frames).map((frame) => frame.ready));
  document.body.dataset.ready = 'true';
  void openAhead().catch(() => {});
}

// The benchmark drives the same functions the buttons do.
Object.assign(globalThis, {
  readwan: {
    get store() { return store; },
    get theme() { return theme; },
    get lastResumeMs() { return lastResumeMs; },
    get selection() { return selection; },
    /** Resolves once the book behind the library is ready to be uncovered. */
    get ahead() { return ahead?.loaded; },
    frames, openBook, closeBook, download, addHighlight, setTheme, sync, showLibrary,
  },
});

start().catch((error) => {
  console.error(error);
  say('Readwan could not start on this device.');
});
