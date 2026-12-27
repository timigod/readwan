// WebKit can refuse to read any Blob while it is disconnected, even one made from memory a moment
// ago. Whoever makes a Blob of something saved says here how else to get at its bytes.
type Read = (start: number, end: number) => Promise<ArrayBuffer>;
const others = new WeakMap<Blob, Read>();

export function backed(blob: Blob, read: Read) {
  others.set(blob, read);
  return blob;
}
/** A Blob of bytes that are in memory anyway. */
export const kept = (bytes: ArrayBuffer, type: string) =>
  backed(new Blob([bytes], { type }), async (start, end) => bytes.slice(start, end));
export async function bytesOf(blob: Blob, start = 0, end = blob.size): Promise<ArrayBuffer> {
  try {
    return await blob.slice(start, end).arrayBuffer();
  } catch (e) {
    const read = others.get(blob);
    if (!read) throw e;
    return read(start, end);
  }
}
/** Whether Blobs and their addresses work right now. */
export const blobsWork = () =>
  new Blob(['.']).arrayBuffer().then(
    () => true,
    () => false,
  );
