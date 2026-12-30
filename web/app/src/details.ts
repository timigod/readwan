import { imageSize } from 'image-size';
import { comicInfo, entriesOf, pageFiles, readPage } from './archive';
import { bytesOf } from './bytes';
import { comicTitle } from './rules';
import { pdfAsset, pdfViewer, pdfWorker } from './runtime';
import type { FileEntry } from '@zip.js/zip.js';
import type { Book } from './storage';

/** What a file on this device says about itself. */
export type Details = { title?: string; creator?: string; pageCount?: number; cover?: Blob };

/** Wide enough for the largest cover the app shows, on the sharpest phone. */
const WIDTH = 420;
/** A page of a webtoon goes on for metres. Its cover is the top of it. */
const TALLEST = 2;

function thumbnail(canvas: HTMLCanvasElement) {
  return new Promise<Blob | undefined>((resolve) =>
    canvas.toBlob((blob) => resolve(blob ?? undefined), 'image/jpeg', 0.86),
  ).finally(() => {
    // Safari holds on to the memory until the canvas is resized.
    canvas.width = canvas.height = 0;
  });
}
/** As an image, where nothing in it can run or load anything else. */
async function drawing(bytes: Uint8Array<ArrayBuffer>, height: number) {
  const file = new DOMParser().parseFromString(new TextDecoder().decode(bytes), 'image/svg+xml');
  // Many state only their proportions, and each browser then picks a size of its own.
  file.documentElement.setAttribute('width', `${WIDTH}`);
  file.documentElement.setAttribute('height', `${height}`);
  const image = new Image(),
    url = URL.createObjectURL(
      new Blob([new XMLSerializer().serializeToString(file)], { type: 'image/svg+xml' }),
    );
  try {
    image.src = url;
    await image.decode();
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}
async function smaller(bytes: Uint8Array<ArrayBuffer>, vector = false) {
  const { width, height } = imageSize(bytes);
  if (!(width * height <= 50_000_000)) return;
  const picture = vector
    ? await drawing(bytes, Math.round((WIDTH * height) / width))
    : await createImageBitmap(new Blob([bytes]));
  let from: CanvasImageSource = picture,
    wide = picture.width,
    tall = Math.min(picture.height, wide * TALLEST),
    canvas: HTMLCanvasElement;
  // Never to less than half at once: Safari then skips lines, and the greys of a manga turn to blotches.
  do {
    const scale = Math.min(1, Math.max(0.5, WIDTH / wide));
    canvas = document.createElement('canvas');
    canvas.width = Math.round(wide * scale);
    canvas.height = Math.round(tall * scale);
    const context = canvas.getContext('2d')!;
    context.fillStyle = 'white';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.imageSmoothingQuality = 'high';
    context.drawImage(from, 0, 0, wide, tall, 0, 0, canvas.width, canvas.height);
    if (from instanceof HTMLCanvasElement) from.width = from.height = 0;
    from = canvas;
    wide = canvas.width;
    tall = canvas.height;
  } while (wide > WIDTH);
  if ('close' in picture) picture.close();
  return thumbnail(canvas);
}
/** A cover that cannot be drawn does not cost the book its title. */
const drawn = (cover: () => Promise<Blob | undefined>) => cover().catch(() => undefined);

async function ofPictures(blob: Blob): Promise<Details> {
  const line = await comicInfo(blob).catch(() => undefined);
  return {
    title: line && comicTitle(line('Series'), line('Number'), line('Title')),
    creator: line?.('Writer'),
    cover: await drawn(async () => smaller(await readPage((await pageFiles(blob))[0]))),
  };
}

const all = (root: Document, name: string) => [...root.getElementsByTagNameNS('*', name)];
/** Follows the server, so a book has the same name and cover from either place. */
async function ofEpub(blob: Blob): Promise<Details> {
  const files = new Map((await entriesOf(blob)).map((entry) => [entry.filename, entry]));
  const bytes = (path: string, most: number) => {
    const entry: FileEntry | undefined = files.get(path);
    if (!entry || entry.uncompressedSize > most) throw Error();
    return readPage(entry);
  };
  const xml = async (path: string) => {
    const text = new TextDecoder().decode(await bytes(path, 4 << 20));
    if (/<!ENTITY/i.test(text)) throw Error();
    return new DOMParser().parseFromString(text, 'text/xml');
  };
  const path = all(await xml('META-INF/container.xml'), 'rootfile')[0]?.getAttribute('full-path') ?? '';
  const book = await xml(path);
  const words = (name: string) =>
    all(book, name)
      .map((el) => el.textContent!.trim())
      .filter(Boolean);
  const pictures = all(book, 'item').filter((el) =>
    /^image\/(jpe?g|png|webp|svg\+xml)$/.test(el.getAttribute('media-type') ?? ''),
  );
  const named = all(book, 'meta')
    .find((el) => el.getAttribute('name') === 'cover')
    ?.getAttribute('content');
  const cover =
    pictures.find((el) => el.getAttribute('properties')?.split(/\s+/).includes('cover-image')) ??
    pictures.find((el) => el.id === named) ??
    pictures.find((el) => /cover/i.test(el.id + ' ' + el.getAttribute('href')));
  return {
    title: words('title')[0],
    creator: words('creator').slice(0, 4).join(', '),
    cover:
      cover &&
      (await drawn(async () => {
        const base = 'http://book/' + path.split('/').map(encodeURIComponent).join('/');
        const { pathname } = new URL(cover.getAttribute('href')!, base);
        const vector = cover.getAttribute('media-type') === 'image/svg+xml';
        return smaller(await bytes(decodeURIComponent(pathname.slice(1)), 32 << 20), vector);
      })),
  };
}

async function ofPdf(blob: Blob, title: string, fileStem?: string): Promise<Details> {
  const [{ pdfDetails }, worker] = await Promise.all([pdfViewer(), pdfWorker()]);
  try {
    const source = { size: blob.size, read: (start: number, end: number) => bytesOf(blob, start, end) };
    const { page, ...words } = await pdfDetails(source, worker, pdfAsset, WIDTH, title, fileStem);
    return { ...words, cover: page && (await drawn(() => thumbnail(page))) };
  } finally {
    worker.terminate();
  }
}

export const detailsOf = ({ format, title, fileStem }: Book, blob: Blob) =>
  format === 'pdf' ? ofPdf(blob, title, fileStem) : format === 'epub' ? ofEpub(blob) : ofPictures(blob);
