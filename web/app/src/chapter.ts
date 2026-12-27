// A one-use URL gives each chapter response its own script-free HTTP policy.
// Before the first service worker activation Foliate's sandbox and in-document
// publication policy still apply to its original blob.
export async function chapterURL(src: string) {
  const worker = navigator.serviceWorker?.controller;
  if (!worker || !src?.startsWith('blob:')) return src;
  const path = '/render-epub/' + crypto.randomUUID();
  const blob = await (await fetch(src)).blob();
  const { port1, port2 } = new MessageChannel();
  const ready = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 1500);
    port1.onmessage = () => {
      clearTimeout(timer);
      resolve(true);
    };
  });
  worker.postMessage({ path, blob }, [port2]);
  const received = await ready;
  port1.close();
  return received ? new URL(path, document.baseURI).href : src;
}
