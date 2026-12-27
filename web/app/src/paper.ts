// Words chosen in a PDF, and the marks on its pages. Its text is real, so the browser selects it.
import type { PdfWords } from './evidence';
import type { Surface } from './popover';
import { brace } from './companion-ui';

const round = (n: number) => Math.round(n * 1e4) / 1e4;
const part = (n: number) => n * 100 + '%';

export function paper(host: HTMLElement, choose: (words: PdfWords | undefined) => void, signal: AbortSignal) {
  const sheet = (page: number) => host.querySelectorAll<HTMLElement>('.pdf-sheet')[page - 1];
  /** What is selected, on the page where it begins. */
  function chosen(): PdfWords | undefined {
    const selection = getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return;
    const range = selection.getRangeAt(0).cloneRange();
    const { startContainer } = range;
    const from = startContainer instanceof Element ? startContainer : startContainer.parentElement;
    const layer = from?.closest<HTMLElement>('.textLayer');
    if (!layer || !host.contains(layer)) return;
    if (!layer.contains(range.endContainer)) range.setEndAfter(layer.lastChild!);
    const exactQuote = range.toString().replace(/\s+/g, ' ').trim();
    if (!exactQuote) return;
    const own = layer.parentElement!;
    const box = own.getBoundingClientRect();
    // One for each line. The text comes in many small pieces.
    const lines: { left: number; top: number; right: number; bottom: number }[] = [];
    for (const { left, top, right, bottom, width } of range.getClientRects()) {
      if (width < 1) continue;
      const line = lines.find(
        (one) =>
          Math.min(one.bottom, bottom) - Math.max(one.top, top) > (bottom - top) / 2 &&
          left - one.right < 24 &&
          one.left - right < 24,
      );
      if (line)
        Object.assign(line, {
          left: Math.min(line.left, left),
          top: Math.min(line.top, top),
          right: Math.max(line.right, right),
          bottom: Math.max(line.bottom, bottom),
        });
      else lines.push({ left, top, right, bottom });
    }
    if (!lines.length) return;
    const before = document.createRange();
    before.setStart(layer, 0);
    before.setEnd(range.startContainer, range.startOffset);
    return {
      page: [...host.querySelectorAll('.pdf-sheet')].indexOf(own) + 1,
      at: before.toString().replace(/\s/g, '').length,
      rects: lines.map(({ left, top, right, bottom }) => [
        round((left - box.left) / box.width),
        round((top - box.top) / box.height),
        round((right - left) / box.width),
        round((bottom - top) / box.height),
      ]),
      exactQuote,
    };
  }
  let timer = 0;
  document.addEventListener(
    'selectionchange',
    () => {
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        const at = getSelection()?.anchorNode;
        // Selecting in a note or a question has nothing to do with the page.
        if (!at || host.contains(at)) choose(chosen());
      }, 150);
    },
    { signal },
  );
  signal.addEventListener('abort', () => clearTimeout(timer));
  function edges({ rects }: PdfWords) {
    const left = Math.min(...rects.map(([x]) => x)),
      top = Math.min(...rects.map(([, y]) => y));
    return {
      left,
      top,
      right: Math.max(...rects.map(([x, , w]) => x + w)),
      bottom: Math.max(...rects.map(([, y, , h]) => y + h)),
    };
  }
  const surface: Surface<PdfWords> = {
    unselect: () => getSelection()?.removeAllRanges(),
    draw(id, color, words) {
      surface.erase(id);
      for (const [x, y, w, h] of words.rects) {
        const mark = document.createElement('i');
        mark.className = 'pdf-mark';
        mark.dataset.id = id;
        // The page is white in every theme, and so is what lies on it.
        mark.dataset.theme = 'paper';
        Object.assign(mark.style, {
          left: part(x),
          top: part(y),
          width: part(w),
          height: part(h),
          background: `var(--hl-${CSS.escape(color)}, var(--hl-straw))`,
        });
        sheet(words.page)?.append(mark);
      }
    },
    erase: (id) =>
      host
        .querySelectorAll<HTMLElement>('.pdf-mark')
        .forEach((mark) => mark.dataset.id === id && mark.remove()),
    hold() {},
    where(words) {
      const box = sheet(words.page)?.getBoundingClientRect();
      if (!box) return;
      const { left, top, right, bottom } = edges(words);
      return new DOMRect(
        box.left + left * box.width,
        box.top + top * box.height,
        (right - left) * box.width,
        (bottom - top) * box.height,
      );
    },
  };
  return {
    surface,
    /** The highlight at a point on the screen. */
    markAt(x: number, y: number) {
      return [...host.querySelectorAll<HTMLElement>('.pdf-mark')].findLast((mark) => {
        const box = mark.getBoundingClientRect();
        return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
      })?.dataset.id;
    },
    braces(kept: PdfWords[]) {
      host.querySelectorAll('.brace').forEach((one) => one.remove());
      for (const words of kept) {
        const { top, bottom } = edges(words);
        const own = sheet(words.page);
        own?.insertAdjacentHTML('beforeend', brace('kept on-art'));
        if (own)
          Object.assign((own.lastElementChild as SVGElement).style, {
            // In the margin of the page: beside the words there may be other words.
            left: '3%',
            top: part(top),
            width: '1.4%',
            height: part(bottom - top),
          });
      }
    },
  };
}
