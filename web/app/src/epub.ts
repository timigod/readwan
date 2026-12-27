import { ReaderFrame } from '../../spikes/literary/src/reader-frame.ts';
import type { RendererEvent, ThemeSettings } from '../../spikes/literary/src/bridge.ts';
import type { ArchiveOpened } from '../../spikes/literary/src/archive.worker.ts';
import type { DualAnchor } from '../../../packages/foliate-fork/dual-anchor.ts';
import type { ProgressLocator } from '../../../packages/core/sync-contract.ts';
import { store, type Book } from './storage';
import { $, action, esc, notice } from './ui';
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
  async function bar(anchor: DualAnchor, existing?: string) {
    const saved = existing
      ? (await store.listHighlights(id)).find((note) => note.id === existing)
      : undefined;
    const pop = $('#pop');
    if (!pop || !host.isConnected) return;
    pop.hidden = false;
    const selectionBottom = Number(frame.element.contentDocument?.documentElement.dataset.selectionBottom);
    const top = frame.element.getBoundingClientRect().top + selectionBottom + 12;
    pop.style.bottom = !existing && Number.isFinite(top) ? Math.max(16, innerHeight - top - 58) + 'px' : '';
    pop.innerHTML = `<div class="inks">${colors.map((color) => `<button class="ink" aria-label="${color}" value="${color}" aria-pressed="${saved?.color === color}"><i style="background:var(--hl-${color})"></i></button>`).join('')}<button class="text" id="note">Note</button>${saved ? '<button class="text" id="erase">Delete</button>' : ''}</div>`;
    async function save(color: string, body?: string) {
      const serialized = JSON.stringify(anchor);
      if (new TextEncoder().encode(serialized).length > 4096) {
        notice('Select a shorter passage.');
        return;
      }
      const key =
        saved?.id ??
        (await store.addHighlight(id, { anchor: serialized, quote: anchor.exactQuote, color, body }));
      if (saved) await store.editHighlight(key, { color, body: body ?? saved.body });
      frame.send({ type: 'highlight', highlight: { id: key, color: ink(color), anchor } });
      pop.hidden = true;
      send();
    }
    pop
      .querySelectorAll<HTMLButtonElement>('.ink')
      .forEach((button) => (button.onclick = action(() => save(button.value))));
    if (saved)
      $('#erase').onclick = action(async () => {
        await store.deleteHighlight(saved.id);
        frame.send({ type: 'remove-highlight', id: saved.id });
        send();
        pop.hidden = true;
      });
    $('#note').onclick = () => {
      pop.style.bottom = '';
      pop.innerHTML = `<form><textarea aria-label="Your note" maxlength="8000">${esc(saved?.body)}</textarea><button class="button small">Save note</button><button type="button" class="text">Cancel</button></form>`;
      $('textarea', pop).focus();
      $('.text', pop).onclick = () => (pop.hidden = true);
      $('form', pop).onsubmit = action(() =>
        save(saved?.color ?? 'straw', $<HTMLTextAreaElement>('textarea', pop).value),
      );
    };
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
      if (e.type === 'selected') {
        if (e.anchor) void bar(e.anchor);
        else if (!$('#pop form') && $('#pop')) $('#pop').hidden = true;
      } else if (e.type === 'highlight-tapped') {
        void store.listHighlights(id).then((list) => {
          const note = list.find((n) => n.id === e.id);
          if (note) void bar(JSON.parse(note.anchor), e.id);
        });
      } else if (e.type === 'problem') notice('This page could not be opened.');
      else onEvent(e);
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
    return { frame, close };
  } catch (e) {
    await close();
    throw e;
  } finally {
    clearTimeout(timeout);
  }
}
