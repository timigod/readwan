import { decode, reusesBitmaps, type DecodeHooks, type DecodeReply, type DecodeRequest } from './decode.ts';

/** The worker-side globals used here; the DOM and WebWorker type libraries cannot be loaded together. */
const worker = self as unknown as {
  onmessage: (e: MessageEvent<DecodeRequest>) => void;
  postMessage(reply: DecodeReply, transfer?: Transferable[]): void;
};

export function startDecoder(hooks: DecodeHooks) {
worker.onmessage = async ({ data }) => {
  const reply = await decode(data, hooks);
  if ('error' in reply) worker.postMessage(reply);
  else if (reusesBitmaps) {
    worker.postMessage(reply);
    reply.bitmap.close();
  } else worker.postMessage(reply, [reply.bitmap]);
};
}
