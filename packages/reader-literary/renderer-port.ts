import { CONNECT, RENDERER_READY, type RendererCommand, type RendererEvent } from './bridge.ts';

/** Accept exactly one connection, from the app that embeds this page. */
export function connectToApp(
  onCommand: (command: RendererCommand, ports: readonly MessagePort[]) => void,
): (event: RendererEvent) => void {
  // written into the page by the server; frame-ancestors enforces the same origin
  const appOrigin = document.querySelector<HTMLMetaElement>('meta[name="readwan-app-origin"]')!.content;
  let port: MessagePort | undefined;
  addEventListener('message', (event) => {
    if (port || event.origin !== appOrigin || event.source !== parent || event.data !== CONNECT) return;
    port = event.ports[0]!;
    port.onmessage = ({ data, ports }) => onCommand(data as RendererCommand, ports);
    port.postMessage({ type: 'ready' } satisfies RendererEvent);
  });
  parent.postMessage(RENDERER_READY, appOrigin);
  return (event) => port?.postMessage(event);
}

export const painted = (): Promise<void> =>
  new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
