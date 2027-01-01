import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { PdfViewer, type PdfViewerStats } from '../pdf-viewer.ts';
import { ArchiveClient } from './archive-client.ts';
import type { OpenPdf, RendererCommand, Target, ThemeSettings } from './bridge.ts';
import { connectToApp, painted } from './renderer-port.ts';
import { PALETTES } from './theme.ts';

const scroller = document.getElementById('pdf')!;
let current: { viewer: PdfViewer; archive: ArchiveClient } | null = null;
let statsAfterClose: PdfViewerStats | null = null;

const send = connectToApp((command, ports) => {
  handle(command, ports).catch((error) => {
    console.error(error);
    send({ type: 'problem', reason: 'That did not work. You are still on the same page.' });
  });
});

async function handle(command: RendererCommand, ports: readonly MessagePort[]): Promise<void> {
  switch (command.type) {
    case 'open-pdf':
      return open(command, ports[0]!);
    case 'turn':
      current?.viewer.scrollByScreen(command.direction);
      return;
    case 'go-to':
      goTo(command.target);
      return;
    case 'set-zoom':
      current?.viewer.setZoom(command.zoom);
      return;
    case 'set-crop':
      return current?.viewer.setCropping(command.enabled);
    case 'set-theme':
      applyTheme(command.theme);
      return;
    case 'close':
      await close();
      send({ type: 'closed' });
      return;
  }
}

const formatPosition = (page: number, offset: number) => `page:${page}@${offset.toFixed(4)}`;

function goTo(target: Target): void {
  if ('fraction' in target) return current?.viewer.goToFraction(target.fraction);
  const match = /^page:(\d+)(?:@([\d.]+))?$/.exec('position' in target ? target.position : target.href);
  if (match) current?.viewer.goTo(Number(match[1]), Number(match[2] ?? 0));
}

async function open(command: OpenPdf, port: MessagePort): Promise<void> {
  await close();
  applyTheme(command.theme);
  const archive = new ArchiveClient(port);
  const viewer = new PdfViewer({
    scroller,
    worker: workerUrl,
    assetsUrl: new URL('/pdf-assets/', location.href).href,
    onMove: (page, offset, fraction) =>
      send({ type: 'moved', position: formatPosition(page, offset), fraction, atEnd: fraction >= 1 }),
  });
  current = { viewer, archive };
  try {
    const { pages, metadata } = await viewer.open({
      size: command.size,
      read: (start, end) => archive.readRange(start, end),
    });
    if (command.position) goTo({ position: command.position });
    await painted();
    const titles = await metadata;
    send({
      type: 'opened',
      requestId: command.requestId,
      title: titles.infoTitle || titles.xmpTitle || 'Untitled',
      toc: Array.from({ length: Math.min(pages, 5_000) }, (_, i) => ({ label: `Page ${i + 1}`, href: `page:${i + 1}`, depth: 0 })),
    });
  } catch (error) {
    // closing a document that is still opening is not an error
    if (current?.viewer === viewer) {
      console.error(error);
      await close();
    }
    send({ type: 'open-failed', requestId: command.requestId, reason: 'This document could not be opened.' });
  }
}

async function close(): Promise<void> {
  if (!current) return;
  const { viewer, archive } = current;
  current = null;
  await viewer.destroy();
  statsAfterClose = viewer.stats;
  archive.close();
}

function applyTheme({ name }: ThemeSettings): void {
  const { page, scheme } = PALETTES[name];
  document.documentElement.style.colorScheme = scheme;
  document.documentElement.style.setProperty('--page-background', page);
}

// Read by the browser benchmark; the page that embeds this one cannot reach it.
Object.assign(globalThis, {
  readwanRenderer: {
    get viewer() { return current?.viewer; },
    get statsAfterClose() { return statsAfterClose; },
  },
});
