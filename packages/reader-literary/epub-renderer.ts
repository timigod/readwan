// loaded now, not when a book first needs them: by then there may be no connection
import '../foliate-fork/fixed-layout.js';
import '../foliate-fork/paginator.js';
import '../foliate-fork/view.js';
import {
  readerKey,
  backCorner,
  TAP_MAX_MS as TAP_MS,
  TAP_SLOP_PX as TAP_SLOP,
  DOUBLE_TAP_MS,
} from '../core/reader-input.ts';
import * as themeDefaults from './theme.ts';
import { findContents } from '../foliate-fork/contents.js';
import { createDualAnchor, HighlightLayer } from '../foliate-fork/dual-anchor.ts';
import { EPUB } from '../foliate-fork/epub.js';
import { FootnoteHandler } from '../foliate-fork/footnotes.js';
import { PUBLICATION_CSP } from '../foliate-fork/sanitize.js';
import {
  EDGE_GUTTER_PX,
  resolveGesture,
  type GestureInput,
  type InteractionContext,
} from '../core/interaction-contract.ts';
import { ArchiveClient, makeEpubLoader, pickFirstReads } from './archive-client.ts';
import type { OpenEpub, RendererCommand, Target, ThemeSettings, TocEntry } from './bridge.ts';
import { connectToApp, painted } from './renderer-port.ts';

interface Presenter {
  observeChapter?(
    doc: Document,
    toggle: (visible: boolean) => void,
  ): (event: PointerEvent, single: () => void) => boolean;
  noteFrom?(link: Element | undefined): void;
  noteGone?(box: HTMLElement): void;
  withoutWayBack?(doc: Document): void;
  showNote?(box: HTMLElement, view: HTMLElement & { renderer: HTMLElement & { viewSize: number } }): void;
  noteMargin?: number;
  styles?: Pick<typeof themeDefaults, 'getBookStyles' | 'PALETTES'>;
  io?: {
    makeBlob(bytes: ArrayBuffer, type: string): Blob;
    readBytes(blob: Blob): Promise<ArrayBuffer>;
    makeURL(data: Blob | string, type: string): Promise<string>;
    addressesChanged(): Promise<boolean>;
    resolveChapter(url: string): Promise<{ url: string; show(frame: HTMLIFrameElement): void }>;
  };
}

export function startRenderer(options: Presenter = {}) {
  const { getBookStyles, PALETTES } = options.styles ?? themeDefaults;

  const stage = document.getElementById('book')!;
  const scrim = document.getElementById('note-scrim')!;
  const note = document.getElementById('note')!;

  interface OpenBook {
    book: any;
    view: any;
    archive: ArchiveClient;
    highlights: HighlightLayer;
    editionHash: string;
  }
  let current: OpenBook | null = null;
  let theme: ThemeSettings;
  let noteView: any = null;
  /** The app shows something beside the text, such as the menu of a highlight. */
  let popoverOpen = false;
  let chromeVisible = false;
  let mouseTurn = 0;
  let lastMouseUp: { x: number; y: number; t: number } | null = null;
  function cancelMouseTurn(): void {
    clearTimeout(mouseTurn);
    mouseTurn = 0;
  }

  const send = connectToApp((command, ports) => {
    handle(command, ports).catch((error) => {
      console.error(error);
      send({ type: 'problem', reason: 'That did not work. You are still on the same page.' });
    });
  });

  async function handle(command: RendererCommand, ports: readonly MessagePort[]): Promise<void> {
    switch (command.type) {
      case 'open-epub':
        return open(command, ports[0]!);
      case 'chrome':
        chromeVisible = command.visible;
        return;
      case 'margin-tap':
        return marginTap(command.x, command.y);
      case 'turn':
        return turn(command.direction);
      case 'go-to':
        return goTo(command.target);
      case 'set-theme':
        return applyTheme(command.theme);
      case 'highlight':
        current?.highlights.set(command.highlight);
        return;
      case 'remove-highlight':
        current?.highlights.delete(command.id);
        return;
      case 'popover':
        cancelMouseTurn();
        if (popoverOpen !== command.open) lastMouseUp = null;
        popoverOpen = command.open;
        return;
      case 'close-illustration':
        document.querySelector<HTMLDialogElement>('dialog[open]')?.close();
        return;
      case 'show':
        await painted();
        send({ type: 'shown' });
        return;
      case 'close':
        close();
        send({ type: 'closed' });
        return;
    }
  }

  function flattenToc(items: any[] | null | undefined, depth = 0): TocEntry[] {
    return (items ?? []).flatMap((item) => [
      ...(item.href ? [{ label: item.label || 'Untitled', href: item.href, depth }] : []),
      ...flattenToc(item.subitems, depth + 1),
    ]);
  }

  async function open(command: OpenEpub, port: MessagePort): Promise<void> {
    close();
    const archive = new ArchiveClient(port);
    const view: any = document.createElement('foliate-view');
    archive.readAhead(pickFirstReads(command.entries));
    try {
      const io = options.io;
      const book: any = await new (EPUB as any)({
        ...makeEpubLoader(archive, command.entries, io?.makeBlob),
        io: io && {
          ...io,
          async resolveChapter(url: string) {
            try {
              return await io.resolveChapter(url);
            } catch (error) {
              // WebKit can reject the first fetch of a fresh blob during reload.
              // Retry the same sanitized chapter before navigation falls back to page one.
              if (!(error instanceof TypeError) || !url.startsWith('blob:') || current?.view !== view) throw error;
              return io.resolveChapter(url);
            }
          },
        },
      }).init();
      const highlights = new HighlightLayer((spineHref) => {
        const index = book.sections.findIndex((section: any) => section.id === spineHref);
        return (view.renderer?.getContents() ?? []).filter((contents: any) => contents.index === index);
      });
      current = { book, view, archive, highlights, editionHash: command.editionHash };
      for (const highlight of command.highlights) highlights.set({ ...highlight });

      stage.append(view);
      await view.open(book);
      view.renderer.setAttribute('margin', '48px');
      view.renderer.setAttribute('animated', '');
      view.renderer.setAttribute('edge-gutter', String(EDGE_GUTTER_PX));
      applyTheme(command.theme);
      listen(current);

      const start = command.position ? view.resolveNavigation(command.position) : null;
      const resumed = start && (await view.goTo(command.position)) !== undefined;
      let target;
      if (!resumed) {
        target = await view.textStart();
        await view.goToTextStart(target ?? null);
      } else if (
        !view.isFixedLayout &&
        start.index === book.sections.findIndex((s: any) => s.linear !== 'no') &&
        view.lastLocation?.start === 0
      ) {
        target = await view.textStart();
      }
      if (
        target &&
        (resumed || target.offerOnly) &&
        view.resolveNavigation(target.href)?.index > view.lastLocation?.section.current
      )
        send({ type: 'start-offer', href: target.href, label: target.label || 'Start reading' });
      await painted();
      // Navigation reports failures as events and may resolve without displaying a chapter.
      const page = findContents(view.renderer.getContents(), view.lastLocation?.section.current);
      if (current?.view !== view || !page?.doc?.defaultView?.frameElement?.isConnected)
        throw Error('No opening chapter');
      const { title } = book.metadata;
      send({
        type: 'opened',
        requestId: command.requestId,
        title: typeof title === 'string' ? title : ((Object.values(title ?? {})[0] as string) ?? 'Untitled'),
        toc: flattenToc(book.toc),
      });
    } catch (error) {
      // closing a book that is still opening is not an error
      if (current?.view === view) {
        console.error(error);
        close();
      } else archive.close();
      send({ type: 'open-failed', requestId: command.requestId, reason: 'This book could not be opened.' });
    }
  }

  function close(): void {
    cancelMouseTurn();
    lastMouseUp = null;
    chromeVisible = false;
    closeNote();
    if (!current) return;
    const { view, book, archive } = current;
    current = null;
    popoverOpen = false;
    view.close();
    view.remove();
    book.destroy();
    archive.close();
  }

  function applyTheme(next: ThemeSettings): void {
    theme = next;
    const { page, ink, scheme } = PALETTES[next.name];
    const root = document.documentElement;
    root.style.colorScheme = scheme;
    root.style.setProperty('--page-background', page);
    root.style.setProperty('--ink', ink);
    // fixed-layout books keep the design of their pages
    const renderer = current?.view.renderer;
    if (renderer && !current?.view.isFixedLayout) {
      renderer.setAttribute('gap', (next.gap ?? 7) + '%');
      renderer.setAttribute('flow', next.flow ?? 'paginated');
      renderer.setStyles(getBookStyles(next));
    }
    noteView?.renderer?.setStyles(getBookStyles(next));
  }

  async function turn(direction: 1 | -1): Promise<void> {
    cancelMouseTurn();
    if (!current) return;
    await (direction === 1 ? current.view.next() : current.view.prev());
  }

  async function goTo(target: Target): Promise<void> {
    cancelMouseTurn();
    if (!current) return;
    closeNote();
    if ('fraction' in target) await current.view.goToFraction(target.fraction);
    else await current.view.goTo('position' in target ? target.position : target.href);
  }

  // --- Listening to the book --------------------------------------------------

  function listen(opened: OpenBook): void {
    const { view, book, highlights } = opened;
    const footnotes = new FootnoteHandler();
    view.renderer.addEventListener('reading-drag', () => {
      if (chromeVisible) send({ type: 'hide-chrome' });
    });

    view.addEventListener('load', ({ detail }: CustomEvent) => {
      listenToChapter(detail.doc, detail.index, opened);
    });
    view.addEventListener('create-overlay', ({ detail }: CustomEvent) => {
      highlights.drawSection(book.sections[detail.index].id);
    });
    view.addEventListener('relocate', ({ detail }: CustomEvent) => {
      lastMouseUp = null;
      // The place is where the page starts, so a book opens at 0. Only its last page is the end.
      // The sums behind these can fall just short of 1.
      const chapterTitle =
        detail.tocItem?.label ||
        view.renderer.getContents()[0]?.doc?.querySelector('h1,h2,h3')?.textContent?.trim();
      const atEnd = detail.fraction > 1 - 1e-9;
      const fraction = atEnd ? 1 : Number.isFinite(detail.start) ? Math.min(1, Math.max(0, detail.start)) : 0;
      send({
        type: 'moved',
        position: detail.cfi,
        fraction,
        atEnd,
        ...pageOf(opened, detail),
        ...(chapterTitle ? { chapterTitle } : {}),
        ...(detail.time?.section
          ? { minutesLeftInChapter: Math.max(1, Math.round(detail.time.section)) }
          : {}),
        ...(['page', 'snap', 'scroll'].includes(detail.reason) ? { reading: true as const } : {}),
        ...(detail.reason && detail.reason !== 'anchor' ? { turned: true as const } : {}),
      });
    });
    view.addEventListener('show-annotation', ({ detail }: CustomEvent) => {
      send({ type: 'highlight-tapped', id: detail.value });
    });
    view.addEventListener('external-link', ({ detail }: CustomEvent) => {
      send({ type: 'external-link', href: detail.href });
    });
    view.addEventListener('navigation-error', ({ detail }: CustomEvent) => {
      console.error(detail.error);
      send({ type: 'problem', reason: 'That page could not be opened. You are still on the same page.' });
    });

    view.addEventListener('link', (event: CustomEvent) => {
      options.noteFrom?.(event.detail.a);
      const shown = footnotes.handle(book, event);
      if (shown) {
        shown.catch((error: unknown) => {
          // not a note after all: follow it like any other link
          console.warn(error);
          closeNote();
          followLink(event.detail.href);
        });
        return;
      }
      event.preventDefault();
      followLink(event.detail.href);
    });
    footnotes.addEventListener('before-render', (event) => {
      showNote((event as CustomEvent).detail.view);
    });
  }

  /**
   * A number that only grows from the first page to the last. Pages inside a chapter start again
   * with each chapter, and the chapters ahead have not been laid out, so those cannot be added up.
   */
  function pageOf({ view }: OpenBook, detail: any) {
    const location = view.isFixedLayout ? detail.section : detail.location;
    const totalPages = Math.max(1, location?.total ?? 1);
    return { page: Math.min(totalPages, (location?.current ?? 0) + 1), totalPages };
  }

  async function followLink(href: string): Promise<void> {
    if (!current) return;
    const from = current.view.lastLocation?.cfi;
    closeNote();
    if ((await current.view.goTo(href)) && from) send({ type: 'jumped', from });
  }

  function getContext(doc: Document): InteractionContext {
    const { book } = current!;
    const { writingMode } = doc.defaultView!.getComputedStyle(doc.body);
    return {
      format: 'epub',
      mode: 'paged',
      direction: writingMode === 'vertical-rl' ? 'vertical-rl' : book.dir === 'rtl' ? 'rtl' : 'ltr',
      deviceClass: innerWidth < 600 ? 'phone' : innerWidth < 1100 ? 'tablet' : 'desktop',
      isZoomed: false,
      isFlinging: false,
      hasTextSelection: doc.getSelection()?.type === 'Range',
      footnoteOpen: !scrim.hidden,
      hasConfidentPanels: false,
    };
  }

  function perform(doc: Document, gesture: GestureInput): boolean {
    switch (resolveGesture(getContext(doc), gesture)) {
      case 'first_page':
      case 'last_page':
        goTo({ fraction: gesture.kind === 'key' && gesture.key === 'End' ? 1 : 0 }).catch(reportTurnFailure);
        return true;
      case 'turn_next':
        turn(1).catch(reportTurnFailure);
        return true;
      case 'turn_prev':
        turn(-1).catch(reportTurnFailure);
        return true;
      case 'escape':
        cancelMouseTurn();
        parent.postMessage(
          { type: 'escape' },
          document.querySelector<HTMLMetaElement>('meta[name="readwan-app-origin"]')!.content,
        );
        return true;
      case 'toggle_chrome':
        send({ type: 'toggle-chrome' });
        return true;
      case 'dismiss_footnote':
        closeNote();
        return true;
      default:
        return false;
    }
  }

  function reportTurnFailure(error: unknown): void {
    console.error(error);
    send({
      type: 'problem',
      reason: 'The next chapter could not be opened. You are still on the same page.',
    });
  }

  function onKeyDown(doc: Document, event: KeyboardEvent): void {
    if (!current || event.defaultPrevented) return;
    const key = readerKey(event);
    if (key && perform(doc, { kind: 'key', key })) event.preventDefault();
  }

  /** A caret in the margin snaps to the nearest text. Check the glyph on either side of it. */
  function overText(doc: Document, x: number, y: number): boolean {
    const caret = doc.caretPositionFromPoint?.(x, y);
    const fallback = caret ? null : doc.caretRangeFromPoint?.(x, y);
    const node = caret?.offsetNode ?? fallback?.startContainer;
    const offset = caret?.offset ?? fallback?.startOffset;
    if (node?.nodeType !== Node.TEXT_NODE || offset === undefined) return false;
    const range = doc.createRange();
    for (const i of [offset - 1, offset]) {
      if (i < 0 || i >= (node as Text).length) continue;
      range.setStart(node, i);
      range.setEnd(node, i + 1);
      const r = range.getBoundingClientRect();
      if (r.width && x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 1 && y <= r.bottom + 1) return true;
    }
    return false;
  }

  function tapAt(x: number, hitLink = false): Extract<GestureInput, { kind: 'tap' }> {
    return {
      kind: 'tap',
      zone: x < innerWidth / 3 ? 'left' : x > (innerWidth * 2) / 3 ? 'right' : 'center',
      inInertEdgeGutter: x <= EDGE_GUTTER_PX || x >= innerWidth - EDGE_GUTTER_PX,
      hitLink,
    };
  }

  function pointerPoint(event: PointerEvent) {
    const doc = (event.target as Node).ownerDocument;
    const frame = doc && doc !== document ? doc.defaultView?.frameElement : null;
    const rect = frame?.getBoundingClientRect();
    return { x: event.clientX + (rect?.left ?? 0), y: event.clientY + (rect?.top ?? 0) };
  }

  let lastWheel = -Infinity;
  let wheelDistance = 0;
  function wheel(event: WheelEvent) {
    if (!current || popoverOpen || !scrim.hidden || event.ctrlKey || document.querySelector('dialog[open]'))
      return;
    const doc = (event.target as Node).ownerDocument;
    if (doc?.getSelection()?.type === 'Range') return;
    const renderer = current.view.renderer;
    const horizontal = Math.abs(event.deltaX) > Math.abs(event.deltaY) * 1.5;
    const boundary =
      renderer.scrolled &&
      !horizontal &&
      (event.deltaY < 0 ? renderer.start <= 1 : renderer.end >= renderer.viewSize - 2);
    if (!horizontal && !boundary) return;
    event.preventDefault();
    const now = performance.now();
    if (now - lastWheel > 180) wheelDistance = 0;
    lastWheel = now;
    if (!Number.isFinite(wheelDistance)) return;
    wheelDistance += (horizontal ? event.deltaX : event.deltaY) * (event.deltaMode ? 40 : 1);
    if (Math.abs(wheelDistance) < 32) return;
    const backwards = horizontal && current.book.dir === 'rtl';
    const direction = wheelDistance > 0 !== backwards ? 1 : -1;
    wheelDistance = Infinity;
    turn(direction).catch(reportTurnFailure);
  }

  function onTap(doc: Document, tap: (event: PointerEvent, selecting: boolean) => void): void {
    let down: { x: number; y: number; t: number; selecting: boolean } | null = null;
    doc.addEventListener('wheel', wheel, { passive: false });
    doc.addEventListener('pointermove', (event) => {
      if (!down) return;
      const { x, y } = pointerPoint(event);
      if (Math.hypot(x - down.x, y - down.y) > TAP_SLOP) down = null;
    });
    doc.addEventListener('pointerdown', (event) => {
      cancelMouseTurn();
      const point = pointerPoint(event);
      down =
        event.isPrimary &&
        event.button === 0 &&
        (popoverOpen || (point.x > EDGE_GUTTER_PX && point.x < innerWidth - EDGE_GUTTER_PX))
          ? { ...point, t: event.timeStamp, selecting: doc.getSelection()?.type === 'Range' }
          : null;
    });
    doc.addEventListener('pointercancel', () => (down = null));
    doc.addEventListener('dblclick', cancelMouseTurn);
    doc.addEventListener('click', (event) => {
      if (event.detail >= 2) cancelMouseTurn();
    });
    // Touch and pen turn on pointer-up. A mouse may be starting a word selection.
    doc.addEventListener('pointerup', (event) => {
      const start = down;
      down = null;
      if (!event.isPrimary || !start || event.timeStamp - start.t > TAP_MS) return;
      const { x, y } = pointerPoint(event);
      if (Math.hypot(x - start.x, y - start.y) > TAP_SLOP) return;
      tap(event, start.selecting);
    });
  }

  function listenToChapter(doc: Document, index: number, opened: OpenBook): void {
    const illustration = options.observeChapter?.(doc, (open) => send({ type: 'illustration', open }));
    onTap(doc, (event, selecting) => {
      const overlayer = findContents(opened.view.renderer.getContents(), index)?.overlayer;
      // links and highlights are handled by the `click` that follows
      if (overlayer?.hitTest({ x: event.clientX, y: event.clientY }).length) return;
      if (popoverOpen) return send({ type: 'dismiss' });
      if (selecting || doc.getSelection()?.type === 'Range') return;
      const pageX = event.clientX + doc.defaultView!.frameElement!.getBoundingClientRect().left;
      if (backCorner(pageX, pointerPoint(event).y) && scrim.hidden) {
        if (!chromeVisible) send({ type: 'toggle-chrome' });
        return;
      }
      const tap = tapAt(pageX, (event.target as Element).closest?.('a[href]') != null);
      // A full-width illustration may reach the page gutter. Only the single tap turns a page.
      if (
        !tap.hitLink &&
        scrim.hidden &&
        illustration?.(event, () => {
          if (current === opened && opened.view.lastLocation?.section.current === index && !popoverOpen)
            perform(doc, tap);
        })
      )
        return;
      if (!tap.hitLink && !tap.inInertEdgeGutter && scrim.hidden) {
        if (tap.zone !== 'center' && chromeVisible) send({ type: 'hide-chrome' });
      }
      if (event.pointerType !== 'mouse' || tap.hitLink || !overText(doc, event.clientX, event.clientY)) {
        perform(doc, tap);
        return;
      }
      const { x, y } = pointerPoint(event);
      const t = performance.now();
      const previous = lastMouseUp;
      lastMouseUp = { x, y, t };
      if (
        previous &&
        t - previous.t <= DOUBLE_TAP_MS &&
        Math.hypot(x - previous.x, y - previous.y) <= TAP_SLOP
      )
        return;
      if (doc.getSelection()?.type === 'Range') return;
      if (tap.zone === 'center') perform(doc, tap);
      else
        mouseTurn = window.setTimeout(() => {
          if (current === opened && doc.defaultView?.frameElement?.isConnected && !popoverOpen)
            perform(doc, tap);
        }, 520);
    });
    doc.addEventListener('keydown', (event) => onKeyDown(doc, event));

    let reported = false;
    let timer = 0;
    doc.addEventListener('selectionchange', () => {
      if (doc.getSelection()?.type === 'Range') cancelMouseTurn();
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        const selection = doc.getSelection();
        if (current !== opened || !selection) return;
        const anchor =
          selection.type === 'Range'
            ? createDualAnchor(doc, selection.getRangeAt(0), {
                editionHash: opened.editionHash,
                spineHref: opened.book.sections[index].id,
                toCFI: (range) => opened.view.getCFI(index, range),
              })
            : null;
        if (anchor || reported) send({ type: 'selected', anchor });
        reported = anchor !== null;
      }, 150);
    });
  }

  // --- Notes ------------------------------------------------------------------

  function showNote(view: any): void {
    closeNote();
    noteView = view;
    view.renderer.setAttribute('flow', 'scrolled');
    view.renderer.setAttribute('margin', (options.noteMargin ?? 16) + 'px');
    view.renderer.setAttribute('gap', '6%');
    view.renderer.setStyles(getBookStyles(theme));
    view.addEventListener('load', ({ detail }: CustomEvent) => {
      options.withoutWayBack?.(detail.doc);
      detail.doc.addEventListener('keydown', (event: KeyboardEvent) => onKeyDown(detail.doc, event));
    });
    view.addEventListener('link', (event: CustomEvent) => {
      event.preventDefault();
      followLink(event.detail.href);
    });
    view.addEventListener('external-link', ({ detail }: CustomEvent) => {
      send({ type: 'external-link', href: detail.href });
    });
    scrim.hidden = false;
    if (options.showNote) {
      options.showNote(note, view);
      note.querySelector('button')!.onclick = closeNote;
    } else note.append(view);
  }

  function closeNote(): void {
    scrim.hidden = true;
    options.noteGone?.(note);
    noteView?.close();
    noteView?.remove();
    noteView = null;
  }

  // the scrim covers the page, so the tap that dismisses a note cannot also turn it
  scrim.addEventListener('pointerup', (event) => {
    if (event.target !== scrim || !current) return;
    const [contents] = current.view.renderer.getContents();
    perform(contents.doc, { kind: 'tap', zone: 'center' });
  });
  // The outer strip of the margin belongs to the viewer, outside the chapter document.
  onTap(document, (event) => {
    if (event.target === current?.view) marginTap(event.clientX, event.clientY);
  });
  function marginTap(x: number, y: number) {
    if (!current || document.querySelector('dialog[open]')) return;
    if (popoverOpen) return send({ type: 'dismiss' });
    const { view } = current;
    const tap = tapAt(x);
    if (backCorner(x, y)) {
      if (!chromeVisible) send({ type: 'toggle-chrome' });
      return;
    }
    const doc = findContents(view.renderer.getContents(), view.lastLocation?.section.current)?.doc;
    if (doc) perform(doc, tap);
  }
  document.addEventListener('pointerup', (event) => {
    if (popoverOpen && event.isPrimary && event.button === 0) send({ type: 'dismiss' });
  });
  addEventListener('keydown', (event) => {
    const doc = current?.view.renderer?.getContents()[0]?.doc;
    if (doc) onKeyDown(doc, event);
  });

  // Read by the browser benchmark; the page that embeds this one cannot reach it.
  Object.assign(globalThis, {
    readwanRenderer: {
      get current() {
        return current;
      },
      whenPreloaded: () => current?.view.renderer.whenPreloaded(),
      PUBLICATION_CSP,
      /** Every highlight drawn at a point; `Overlayer.hitTest` returns only the top one. */
      hitTestAll: (overlayer: any, point: { x: number; y: number }) => overlayer.hitTestAll(point),
    },
  });
}
