import { cleanUp, savePublication } from './offline/objects.ts';
import { OfflineStore, type PublicationRecord } from './offline/store.ts';

export interface DownloadRequest {
  account: string;
  publication: PublicationRecord;
  url: string;
}
export type DownloadReply = { ok: true } | { ok: false; reason: string };

async function download({ account, publication, url }: DownloadRequest): Promise<void> {
  const store = await OfflineStore.open({ account });
  try {
    const response = await fetch(url);
    if (!response.ok || !response.body) throw new Error(`The server answered ${response.status}`);
    const body = response.body as ReadableStream<Uint8Array<ArrayBuffer>>;
    await savePublication(store, publication, readChunks(body));
  } catch (error) {
    await cleanUp(store);
    throw error;
  } finally {
    store.close();
  }
}

// Safari cannot iterate a ReadableStream directly
async function* readChunks(stream: ReadableStream<Uint8Array<ArrayBuffer>>) {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

self.onmessage = async ({ data }: MessageEvent<DownloadRequest>) => {
  let reply: DownloadReply = { ok: true };
  try {
    await download(data);
  } catch (error) {
    const isFull = error instanceof DOMException && error.name === 'QuotaExceededError';
    reply = { ok: false, reason: isFull ? 'This device is out of space.' : 'The download did not finish. Try again.' };
    console.warn(error);
  }
  self.postMessage(reply);
};
