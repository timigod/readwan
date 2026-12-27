export function observeChapter(doc: Document) {
  doc.addEventListener('selectionchange', () => {
    const selection = doc.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return;
    const bounds = selection.getRangeAt(0).getBoundingClientRect();
    const offset = doc.defaultView!.frameElement!.getBoundingClientRect();
    document.documentElement.dataset.selectionBottom = String(offset.top + bounds.bottom);
  });
  doc.addEventListener(
    'pointerup',
    (event) => {
      const img = (event.target as Element)?.closest?.('img');
      if (!img || img.closest('a') || !/^blob:|^data:image\//.test(img.src)) return;
      event.stopImmediatePropagation();
      const dialog = document.createElement('dialog');
      dialog.style.cssText =
        'background:#000;color:white;border:0;margin:0;padding:0;max-width:none;max-height:none;width:100%;height:100%;overflow:auto';
      const image = new Image();
      image.src = img.src;
      image.alt = img.alt;
      image.style.cssText = 'display:block;width:100%;height:100%;object-fit:contain;touch-action:pinch-zoom';
      image.onclick = () => {
        image.style.width = image.style.width === '100%' ? '200%' : '100%';
        image.style.height = image.style.width;
      };
      const done = document.createElement('button');
      done.textContent = 'Close';
      done.style.cssText =
        'position:fixed;top:16px;right:16px;padding:14px;color:black;background:white;border:0;border-radius:6px';
      done.onclick = () => dialog.close();
      dialog.onclose = () => dialog.remove();
      dialog.append(image, done);
      document.body.append(dialog);
      dialog.showModal();
    },
    true,
  );
}
