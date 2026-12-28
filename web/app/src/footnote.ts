// A note, shown beside the mark that leads to it. The page stays as it is.
type NoteView = HTMLElement & { renderer: HTMLElement & { viewSize: number } };

const BACK = /^[\s[\]()]*(?:[↩⤴⏎↵↑←^\uFE0E\uFE0F]+|(?:back|return)(?: to (?:the )?text)?)[\s[\]().]*$/i;
const GLYPHS = /[\s\u00a0]*[↩⤴⏎↵\uFE0E\uFE0F]+[\s\u00a0]*$/;
/** The way back to the text belongs to a page of notes, not to one note that is closed. */
export function withoutWayBack(doc: Document) {
  for (const link of doc.querySelectorAll('a[href]')) if (BACK.test(link.textContent ?? '')) link.remove();
  const walker = doc.createTreeWalker(doc.body ?? doc.documentElement, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode())
    if (GLYPHS.test(node.nodeValue!)) node.nodeValue = node.nodeValue!.replace(GLYPHS, '');
}

const EDGE = 12,
  GAP = 14;
let mark: Element | undefined;
/** The mark that was tapped, which the note then stands beside. */
export const noteFrom = (link: Element | undefined) => (mark = link);

function onScreen(link: Element) {
  const [rect] = link.getClientRects();
  const frame = link.ownerDocument.defaultView?.frameElement?.getBoundingClientRect();
  if (!rect || !frame) return;
  const left = rect.left + frame.left,
    top = rect.top + frame.top;
  // A page the reader has left behind has no place for it.
  if (left < 0 || left > innerWidth || top < 0 || top > innerHeight) return;
  return { x: left + rect.width / 2, top, bottom: top + rect.height };
}
/** Puts a note into its box, as tall as its words, under the mark or over it. */
export function showNote(box: HTMLElement, view: NoteView) {
  const body = box.querySelector<HTMLElement>('div')!;
  body.replaceChildren(view);
  const at = mark && onScreen(mark);
  box.classList.toggle('loose', !at);
  function fit() {
    const tall = view.renderer.viewSize;
    if (!box.isConnected || !(tall > 0)) return;
    const below = at ? innerHeight - at.bottom - GAP - EDGE : 0,
      above = at ? at.top - GAP - EDGE : 0;
    const head = box.querySelector('header')!.offsetHeight + 2;
    const under = !at || below >= Math.min(tall + head, 220) || below >= above;
    const room = Math.min(innerHeight * 0.44, at ? (under ? below : above) : Infinity) - head;
    body.style.height = Math.max(44, Math.min(Math.ceil(tall), room)) + 'px';
    box.classList.toggle('over', !under);
    if (!at) return;
    const width = box.offsetWidth;
    const left = Math.max(EDGE, Math.min(innerWidth - EDGE - width, at.x - width / 2));
    box.style.left = left + 'px';
    box.style.top = (under ? at.bottom + GAP : at.top - GAP - box.offsetHeight) + 'px';
    box.style.setProperty('--at', Math.max(18, Math.min(width - 18, at.x - left)) + 'px');
  }
  box.style.cssText = '';
  body.style.height = '';
  // Its height is known once it is laid out, and again when its letters have come.
  view.renderer.addEventListener('relocate', () => {
    fit();
    box.classList.add('shown');
  });
  requestAnimationFrame(() => box.focus({ preventScroll: true }));
}
export function noteGone(box: HTMLElement) {
  box.classList.remove('shown');
}
