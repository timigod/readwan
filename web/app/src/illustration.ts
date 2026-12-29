import { DOUBLE_TAP_MS, DOUBLE_TAP_RADIUS_PX } from '../../../packages/core/reader-input.ts';
import { isFootnoteReference } from '../../../packages/foliate-fork/footnotes.js';

let viewer: HTMLDialogElement | undefined;

// While a picture is open the keys belong to it, wherever the browser left the focus. Nothing
// here may turn the page behind it or bring up the reader's controls.
function onKeyDown(event: KeyboardEvent) {
  if (!viewer || !['Escape', 'ArrowLeft', 'ArrowRight', ' '].includes(event.key)) return;
  event.stopImmediatePropagation();
  const inside = viewer.contains(event.target as Node);
  // Space presses the Close button, and arrows scroll an enlarged picture.
  if (event.key === 'Escape' || !inside) event.preventDefault();
  if (event.key === 'Escape') viewer.close();
}
addEventListener('keydown', onKeyDown, true);

function view(img: HTMLImageElement, onToggle: (open: boolean) => void) {
  const dialog = document.createElement('dialog');
  dialog.ariaLabel = img.alt || 'Illustration';
  dialog.style.cssText =
    'position:fixed;inset:0;box-sizing:border-box;background:#000;color:white;border:0;margin:0;padding:0;max-width:none;max-height:none;width:100%;height:100%;overflow:auto';
  const image = new Image();
  image.src = img.src;
  image.alt = img.alt;
  let large = false;
  const fit = () => {
    const limit = large ? 'none' : '100%',
      size = large ? '200%' : '100%';
    image.style.cssText = `display:block;width:${size};height:${size};max-width:${limit};max-height:${limit};object-fit:contain;touch-action:${large ? 'pan-x pan-y ' : ''}pinch-zoom`;
  };
  fit();
  image.onclick = () => {
    large = !large;
    fit();
  };
  const done = document.createElement('button');
  done.textContent = 'Close';
  done.style.cssText =
    'position:fixed;top:calc(16px + env(safe-area-inset-top));right:calc(16px + env(safe-area-inset-right));min-height:44px;padding:0 18px;color:#fff;background:#1b1b19;border:1px solid #8f8f88;border-radius:22px;font:600 15px/1 system-ui,sans-serif;cursor:pointer';
  done.onclick = () => dialog.close();
  // On touch the tap that opened this is followed by a click at the same spot, which would
  // enlarge the picture or close it at once. A real press starts inside the dialog.
  let pressed = false;
  dialog.addEventListener('pointerdown', () => (pressed = true), true);
  dialog.addEventListener(
    'click',
    (event) => {
      if (event.detail && !pressed) event.stopImmediatePropagation();
    },
    true,
  );
  dialog.onclose = () => {
    dialog.remove();
    viewer = undefined;
    onToggle(false);
  };
  dialog.append(image, done);
  document.body.append(dialog);
  viewer = dialog;
  dialog.showModal();
  done.focus();
  onToggle(true);
}

export function observeChapter(doc: Document, onToggle: (open: boolean) => void) {
  doc.addEventListener('keydown', onKeyDown, true);
  doc.addEventListener('selectionchange', () => {
    const selection = doc.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return;
    const bounds = selection.getRangeAt(0).getBoundingClientRect();
    const offset = doc.defaultView!.frameElement!.getBoundingClientRect();
    document.documentElement.dataset.selectionBottom = String(offset.top + bounds.bottom);
  });
  const picture = (target: EventTarget | null) => {
    const img = (target as Element)?.closest?.('img');
    return img && !img.closest('a') && /^(blob:|data:image\/)/.test(img.src) ? img : null;
  };
  // The mark of a note is a small thing to hit. What a finger gets around it is drawn with the book's styles.
  for (const link of doc.querySelectorAll('a[href]')) {
    const { yes, maybe } = isFootnoteReference(link);
    if ((yes || maybe()) && link.textContent!.trim().length < 6) link.classList.add('readwan-note');
  }
  for (const img of doc.querySelectorAll('img')) {
    if (!picture(img)) continue;
    img.tabIndex = 0;
    img.setAttribute('aria-keyshortcuts', 'Enter');
    img.title ||= 'Zoom image (Enter)';
  }
  let pending: { img: HTMLImageElement; x: number; y: number; timer: number } | undefined;
  function cancel() {
    clearTimeout(pending?.timer);
    pending = undefined;
  }
  doc.addEventListener('pointercancel', cancel);
  doc.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.target !== pending?.img) cancel();
  });
  doc.addEventListener('keydown', (event) => {
    const img = picture(event.target);
    if (!viewer && img && event.key === 'Enter') {
      event.preventDefault();
      cancel();
      view(img, onToggle);
    }
  });
  // Called only for a validated tap. Never intercept a chapter pointer event.
  return (event: PointerEvent, single: () => void) => {
    const img = picture(event.target);
    if (!img || !event.isPrimary || doc.getSelection()?.type === 'Range') return false;
    if ((doc.body?.textContent ?? '').replace(/\s+/g, ' ').trim().length < 80) return false;
    const { clientX: x, clientY: y } = event;
    const twice = pending?.img === img && Math.hypot(x - pending.x, y - pending.y) <= DOUBLE_TAP_RADIUS_PX;
    cancel();
    if (twice) {
      if (!viewer) view(img, onToggle);
    } else {
      pending = {
        img,
        x,
        y,
        timer: window.setTimeout(() => {
          pending = undefined;
          if (!viewer && img.isConnected && doc.getSelection()?.type !== 'Range') single();
        }, DOUBLE_TAP_MS),
      };
    }
    return true;
  };
}
