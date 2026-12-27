import { ReaderFrame } from '../../spikes/literary/src/reader-frame.ts';
import type { RendererEvent, ThemeSettings } from '../../spikes/literary/src/bridge.ts';
import type { ArchiveOpened } from '../../spikes/literary/src/archive.worker.ts';
import type { DualAnchor } from '../../../packages/foliate-fork/dual-anchor.ts';
import type { ProgressLocator } from '../../../packages/core/sync-contract.ts';
import { store, type Book } from './storage';
import { $, action, esc, maybe, notice } from './ui';
import { send } from './network';
const colors = ['straw', 'sage', 'slate', 'rose'];
const ink = (name: string) =>
  getComputedStyle(document.documentElement)
    .getPropertyValue('--hl-' + (colors.includes(name) ? name : 'straw'))
    .trim();

export async function epub(
  host: HTMLElement,
  book: Book,
  blob: Blob,
  place: ProgressLocator | undefined,
  theme: ThemeSettings,
  onEvent: (e: RendererEvent) => void,
) {
  const frame = new ReaderFrame(location.origin + '/assets/controller.html', 'Book');
  // The host refuses framing of any executable HTML. Only this trusted bundled
  // controller is srcdoc. Book bytes travel on an archive port into nested,
  // sanitized and sandboxed chapter documents.
  const template = await (await fetch('/assets/controller.html')).text();
  frame.element.removeAttribute('src');
  frame.element.srcdoc = template.replace('__APP_ORIGIN__', location.origin);
  host.append(frame.element);
  const worker = new Worker(new URL('../../spikes/literary/src/archive.worker.ts', import.meta.url), {
    type: 'module',
  });
  const { port1, port2 } = new MessageChannel(),
    reply = new MessageChannel();
  const archive = new Promise<ArchiveOpened>((resolve, reject) => {
    reply.port1.onmessage = (e) => resolve(e.data);
    worker.onerror = reject;
  });
  worker.postMessage(
    {
      publication: { format: 'epub', sha256: book.contentHash, file: blob },
      port: port1,
      reply: reply.port2,
    },
    [port1, reply.port2],
  );
  const id = book.editionId;
  let timeout = 0;
  const failed = new Promise<never>((_, reject) => {
    timeout = window.setTimeout(() => reject(Error()), 30000);
  });
  const popover = () => maybe('#pop');
  const writing = () => {
    const text = maybe<HTMLTextAreaElement>('#pop textarea');
    return !!text && text.value !== text.defaultValue;
  };
  /** Returns whether there was anything to close. */
  function dismiss() {
    const pop = popover();
    if (!pop || pop.hidden) return false;
    pop.hidden = true;
    pop.replaceChildren();
    frame.send({ type: 'popover', open: false });
    return true;
  }
  const find = async (key: string) => (await store.listHighlights(id)).find((note) => note.id === key);
  const draw = async (key: string, anchor: DualAnchor) => {
    const note = await find(key);
    if (note) frame.send({ type: 'highlight', highlight: { id: key, color: ink(note.color), anchor } });
  };
  async function create(anchor: DualAnchor, color: string, body?: string) {
    const serialized = JSON.stringify(anchor);
    if (new TextEncoder().encode(serialized).length > 4096) {
      notice('Select a shorter passage.');
      return;
    }
    await draw(
      await store.addHighlight(id, { anchor: serialized, quote: anchor.exactQuote, color, body }),
      anchor,
    );
    dismiss();
    send();
  }
  async function bar(anchor: DualAnchor, existing?: string) {
    const saved = existing ? await find(existing) : undefined;
    const pop = popover();
    if (!pop || !host.isConnected) return;
    pop.hidden = false;
    frame.send({ type: 'popover', open: true });
    const selectionBottom = Number(frame.element.contentDocument?.documentElement.dataset.selectionBottom);
    const top = frame.element.getBoundingClientRect().top + selectionBottom + 12;
    pop.style.bottom = !existing && Number.isFinite(top) ? Math.max(16, innerHeight - top - 58) + 'px' : '';
    pop.innerHTML = `<div class="inks">${colors.map((color) => `<button class="ink" aria-label="${color}" value="${color}" aria-pressed="${saved?.color === color}"><i style="background:var(--hl-${color})"></i></button>`).join('')}<button class="text" id="note">${saved?.conflictBodies.length ? 'Review note' : 'Note'}</button>${saved ? '<button class="text" id="erase">Delete</button>' : ''}</div>`;
    pop.querySelectorAll<HTMLButtonElement>('.ink').forEach(
      (button) =>
        (button.onclick = action(async () => {
          if (!saved) return create(anchor, button.value);
          // Only the color: the text may have changed on another device since this opened.
          await store.editHighlight(saved.id, { color: button.value });
          await draw(saved.id, anchor);
          dismiss();
          send();
        })),
    );
    if (saved)
      $('#erase').onclick = action(async () => {
        await store.deleteHighlight(saved.id);
        frame.send({ type: 'remove-highlight', id: saved.id });
        send();
        dismiss();
      });
    $('#note').onclick = action(() => edit(anchor, existing));
  }
  async function edit(anchor: DualAnchor, existing?: string) {
    const saved = existing ? await find(existing) : undefined;
    const pop = popover();
    if (!pop || pop.hidden || !host.isConnected) return;
    // What the reader sees from here on. A text that arrives while they write is newer than this,
    // so it is kept beside theirs.
    const openedBaseRevision = saved?.revision;
    const body = saved?.body ?? '';
    const versions = saved?.conflictBodies.length ? [body, ...saved.conflictBodies] : [];
    const limit = versions.length ? 16000 : 8000;
    pop.style.bottom = '';
    pop.innerHTML = `<form>${versions.length ? '<p>This note was changed on more than one device. Choose the text to keep.</p>' : ''}<textarea aria-label="Your note" maxlength="${limit}">\n${esc(body)}</textarea>${versions.map((text, i) => `<section class="version"><p>${esc(text) || '<em>No text</em>'}</p><button type="button" class="text" data-use="${i}">Use this</button><button type="button" class="text" data-add="${i}">Add to note</button></section>`).join('')}<button class="button small">${versions.length ? 'Keep this text' : 'Save note'}</button><button type="button" class="text" data-cancel>Cancel</button></form>`;
    const text = $<HTMLTextAreaElement>('textarea', pop);
    text.focus();
    $('[data-cancel]', pop).onclick = dismiss;
    pop.querySelectorAll<HTMLButtonElement>('[data-use],[data-add]').forEach(
      (button) =>
        (button.onclick = () => {
          const { use, add } = button.dataset;
          const next = use ? versions[+use] : [text.value, versions[+add!]].filter(Boolean).join('\n\n');
          if (next.length > limit) notice('This note is too long.');
          else text.value = next;
        }),
    );
    $('form', pop).onsubmit = action(async () => {
      if (!saved) return create(anchor, 'straw', text.value);
      if (versions.length || text.value !== body) {
        await store.editHighlight(saved.id, {
          body: text.value,
          baseRevision: openedBaseRevision,
          ...(versions.length ? { resolveConflicts: true } : {}),
        });
        if ((await find(saved.id))?.conflictBodies.length)
          notice('This note also changed on another device. Every text is kept.');
        send();
      }
      dismiss();
    });
  }
  const close = async () => {
    const closed = frame.waitFor((e): e is Extract<RendererEvent, { type: 'closed' }> => e.type === 'closed');
    frame.send({ type: 'close' });
    await Promise.race([closed, new Promise((r) => setTimeout(r, 200))]);
    worker.terminate();
    frame.element.remove();
  };
  try {
    const [opened, notes] = await Promise.race([
      Promise.all([archive, store.listHighlights(id), frame.ready]),
      failed,
    ]);
    if (!opened.ok) throw Error();
    const highlights = notes.flatMap((note) => {
      try {
        const anchor = JSON.parse(note.anchor);
        return anchor?.cfiRange ? [{ id: note.id, anchor, color: ink(note.color) }] : [];
      } catch {
        return [];
      }
    });
    frame.listen((e) => {
      if (!host.isConnected) return;
      // An unsaved note only closes on Cancel, Escape or a page turn, never on a stray tap.
      if (e.type === 'selected') {
        if (e.anchor) {
          if (!writing()) void bar(e.anchor);
        } else if (!$('#pop form')) dismiss();
      } else if (e.type === 'highlight-tapped') {
        if (!writing())
          void find(e.id).then((note) => {
            if (note) void bar(JSON.parse(note.anchor), e.id);
          });
      } else if (e.type === 'dismiss') {
        if (!writing()) dismiss();
      } else if (e.type === 'problem') notice('This page could not be opened.');
      // Escape inside the book asks for the controls. An open menu closes first.
      else if (e.type !== 'toggle-chrome' || !dismiss()) {
        if (e.type === 'illustration' || (e.type === 'moved' && e.turned)) dismiss();
        onEvent(e);
      }
    });
    const ready = frame.waitFor(
      (e): e is Extract<RendererEvent, { type: 'opened' | 'open-failed' }> =>
        e.type === 'opened' || e.type === 'open-failed',
    );
    const fallback = place?.canonical.startsWith('koreader:');
    frame.send(
      {
        type: 'open-epub',
        editionHash: book.contentHash,
        entries: opened.entries,
        requestId: 1,
        theme,
        position: fallback ? null : (place?.canonical ?? null),
        highlights,
      },
      [port2],
    );
    const event = await Promise.race([ready, failed]);
    if (event.type === 'open-failed') throw Error();
    if (fallback) frame.send({ type: 'go-to', target: { fraction: place!.fraction } });
    frame.send({ type: 'show' });
    return { frame, close, dismiss };
  } catch (e) {
    await close();
    throw e;
  } finally {
    clearTimeout(timeout);
  }
}
