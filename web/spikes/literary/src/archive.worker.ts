import { serveArchive, type ArchiveOpened } from './archive-port.ts';
import { getObject } from './offline/objects.ts';
import type { PublicationRecord } from './offline/store.ts';

/** Reads one publication from OPFS. `File.slice` reads only the byte ranges that are asked for. */
export interface OpenArchive {
  account: string;
  namespace: string;
  publication: PublicationRecord;
  port: MessagePort;
  reply: MessagePort;
}

let close = () => {};

async function open({ account, namespace, publication, port }: Omit<OpenArchive, 'reply'>): Promise<ArchiveOpened> {
  close();
  close = () => port.close();
  const file = await getObject({ account, namespace }, publication);
  if (!file) return { ok: false, reason: 'This book is not on this device' };
  return serveArchive(
    {
      format: publication.format,
      size: file.size,
      read: (start, end) => file.slice(start, end).arrayBuffer(),
      // the date changes if the file was removed and downloaded again
      key: JSON.stringify([account, namespace, publication.sha256, file.lastModified]),
    },
    port,
  );
}

let queue = Promise.resolve();
self.onmessage = ({ data }: MessageEvent<OpenArchive>) => {
  // one at a time: opening a book closes the one before it
  queue = queue.then(async () => {
    let answer: ArchiveOpened;
    try {
      answer = await open(data);
    } catch (error) {
      console.warn('Could not open the book', error);
      answer = { ok: false, reason: 'This file could not be opened' };
    }
    data.reply.postMessage(answer);
  });
};
