import { savePublication, type DownloadStage } from '../offline/objects.ts';
import { OfflineStore, type PublicationRecord } from '../offline/store.ts';

/*
 * Runs the real download code with one thing going wrong. For a crash the worker
 * stops dead at a chosen moment and the runner terminates it, which is what
 * closing a tab does: no `finally`, no cleanup.
 */

export type DownloadFault =
  | { kind: 'none' }
  | { kind: 'crash-writing'; afterBytes: number }
  | { kind: 'crash-at'; stage: DownloadStage }
  | { kind: 'quota'; afterBytes: number }
  | { kind: 'corrupt'; at: number }
  | { kind: 'truncated'; atBytes: number };

export interface FaultyDownload {
  account: string;
  namespace: string;
  publication: PublicationRecord;
  bytes: Uint8Array<ArrayBuffer>;
  fault: DownloadFault;
  /** Sabotage, to prove the runner notices. */
  listBeforeVerifying?: boolean;
}
export type FaultyReply = { type: 'ready-to-crash' } | { type: 'saved' } | { type: 'failed'; name: string };

const CHUNK = 4096;
const reply = (message: FaultyReply) => self.postMessage(message);
const hang = () => {
  reply({ type: 'ready-to-crash' });
  return new Promise<never>(() => {});
};

const nativeWrite = FileSystemSyncAccessHandle.prototype.write;

async function* chunks(bytes: Uint8Array<ArrayBuffer>, fault: DownloadFault) {
  const end = fault.kind === 'truncated' ? fault.atBytes : bytes.byteLength;
  for (let at = 0; at < end; at += CHUNK) {
    if (fault.kind === 'crash-writing' && at >= fault.afterBytes) await hang();
    const chunk = bytes.slice(at, Math.min(end, at + CHUNK));
    if (fault.kind === 'corrupt' && fault.at >= at && fault.at < at + CHUNK) chunk[fault.at - at]! ^= 0xff;
    yield chunk;
  }
  if (fault.kind === 'crash-writing') await hang();
}

self.onmessage = async ({ data }: MessageEvent<FaultyDownload>) => {
  const { account, namespace, publication, bytes, fault } = data;
  let written = 0;
  FileSystemSyncAccessHandle.prototype.write = function (buffer, options) {
    const { byteLength } = buffer as ArrayBufferView;
    if (fault.kind === 'quota' && written + byteLength > fault.afterBytes) {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    written += byteLength;
    return nativeWrite.call(this, buffer, options);
  };
  const store = await OfflineStore.open({ account, namespace });
  if (data.listBeforeVerifying) await store.commitPublication(publication);
  try {
    await savePublication(store, publication, chunks(bytes, fault), async (stage) => {
      if (fault.kind === 'crash-at' && fault.stage === stage) await hang();
    });
    reply({ type: 'saved' });
  } catch (error) {
    reply({ type: 'failed', name: (error as Error).constructor.name === 'DOMException' ? (error as DOMException).name : (error as Error).constructor.name });
  } finally {
    store.close();
  }
};
