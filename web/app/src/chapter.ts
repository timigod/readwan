import { dataURL } from '../../../packages/reader-visual/worker/data-url.ts';
import { PUBLICATION_CSP } from '../../../packages/foliate-fork/sanitize.js';
import { blobsWork, bytesOf } from './bytes.ts';

// A one-use URL gives each chapter response its own script-free HTTP policy.
// Before the first service worker activation Foliate's sandbox and in-document
// publication policy still apply to its original blob.
async function chapterURL(src: string) {
  const worker = navigator.serviceWorker?.controller;
  if (!worker || !src?.startsWith('blob:')) return src;
  const path = '/render-epub/' + crypto.randomUUID();
  // Transfer the bytes. A Blob response in the worker makes WebKit open a
  // second blob URL, which can fail after it has sent the 200 headers.
  const response = await fetch(src, { signal: AbortSignal.timeout(1500) });
  if (!response.ok) return src;
  const bytes = await response.arrayBuffer();
  const type = response.headers.get('Content-Type');
  const { port1, port2 } = new MessageChannel();
  const ready = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 1500);
    port1.onmessage = () => {
      clearTimeout(timer);
      resolve(true);
    };
  });
  try {
    worker.postMessage({ path, bytes, type }, [port2, bytes]);
    return (await ready) ? new URL(path, document.baseURI).href : src;
  } finally {
    port1.close();
  }
}

// A disconnected WebKit opens no blob: address. Then a chapter and all it uses travel as data:,
// and the chapter is placed in an empty document. It has been through the same sanitizer, and the
// frame has the same sandbox and policy.
let direct = true;
/** Before each section. True when what was made for earlier ones cannot be used in this one. */
export async function addressesChanged() {
  const before = direct;
  direct = await blobsWork();
  return before !== direct;
}
/** The address of one sanitized file of the book. */
export async function resourceURL(data: string | Blob, type: string) {
  if (direct) return URL.createObjectURL(new Blob([data], { type }));
  return dataURL(
    typeof data === 'string' ? new TextEncoder().encode(data).buffer : await bytesOf(data),
    type,
  );
}
const isData = /^data:([^;,]+);base64,/;
const textOf = (url: string) =>
  new TextDecoder().decode(Uint8Array.from(atob(url.replace(isData, '')), (c) => c.charCodeAt(0)));

/** The policy allows styles in the page and from blob:, so a data: style sheet goes into the page. */
function inlined(css: string): string {
  return css.replace(
    /@import\s+(?:url\(\s*)?["']?(data:text\/css;base64,[\w+/=]+)["']?\s*\)?([^;]*);?/gi,
    (_, url, media) => {
      const text = inlined(textOf(url));
      return media.trim() ? `@media ${media} {${text}}` : text;
    },
  );
}
function styled(doc: Document) {
  for (const link of doc.querySelectorAll('link[href^="data:"]')) {
    const style = doc.createElementNS('http://www.w3.org/1999/xhtml', 'style');
    if (link.hasAttribute('media')) style.setAttribute('media', link.getAttribute('media')!);
    style.textContent = textOf(link.getAttribute('href')!);
    link.replaceWith(style);
  }
  for (const style of doc.querySelectorAll('style')) style.textContent = inlined(style.textContent);
  return doc.documentElement;
}

/** Where a chapter will be, and how to bring a frame there. */
export async function chapterFor(src: string) {
  const type = src?.match(isData)?.[1] as DOMParserSupportedType | undefined;
  if (!type) {
    const url = await chapterURL(src).catch(() => src);
    return {
      url,
      fallback: url === src ? undefined : src,
      show: (frame: HTMLIFrameElement) => void (frame.src = url),
    };
  }
  const root = styled(new DOMParser().parseFromString(textOf(src), type));
  const show = (frame: HTMLIFrameElement) => {
    frame.addEventListener(
      'load',
      async (event) => {
        // The reader waits for the chapter, not for the empty document before it.
        event.stopImmediatePropagation();
        const doc = frame.contentDocument;
        if (!doc) return;
        doc.replaceChild(doc.importNode(root, true), doc.documentElement);
        await Promise.all([...doc.images].map((image) => image.decode().catch(() => {})));
        frame.dispatchEvent(new Event('load'));
      },
      { capture: true, once: true },
    );
    frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${PUBLICATION_CSP}">`;
  };
  return { url: 'about:srcdoc', show };
}
