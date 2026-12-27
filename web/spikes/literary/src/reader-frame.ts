import { CONNECT, parseRendererEvent, RENDERER_READY, type RendererCommand, type RendererEvent } from './bridge.ts';

type Listener = (event: RendererEvent) => void;

/** App side of the bridge: one sandboxed, cross-origin page that shows a book. */
export class ReaderFrame {
  readonly element = document.createElement('iframe');
  readonly ready: Promise<void>;
  #port: MessagePort | null = null;
  #listeners = new Set<Listener>();

  constructor(url: string, title: string) {
    const origin = new URL(url).origin;
    // no popups, no top navigation, no forms, no downloads
    this.element.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    this.element.setAttribute('allow', '');
    this.element.referrerPolicy = 'no-referrer';
    this.element.title = title;
    this.ready = new Promise((resolve) => {
      const onMessage = (event: MessageEvent) => {
        if (event.origin !== origin || event.source !== this.element.contentWindow || event.data !== RENDERER_READY) return;
        removeEventListener('message', onMessage);
        const { port1, port2 } = new MessageChannel();
        this.#port = port1;
        port1.onmessage = ({ data }) => {
          const message = parseRendererEvent(data);
          if (!message) return console.warn('Ignored an unexpected message from the book page');
          if (message.type === 'ready') resolve();
          for (const listener of [...this.#listeners]) listener(message);
        };
        this.element.contentWindow!.postMessage(CONNECT, origin, [port2]);
      };
      addEventListener('message', onMessage);
    });
    this.element.src = url;
  }

  send(command: RendererCommand, transfer: Transferable[] = []): void {
    this.#port?.postMessage(command, transfer);
  }

  listen(listener: Listener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  waitFor<T extends RendererEvent>(match: (event: RendererEvent) => event is T): Promise<T> {
    return new Promise((resolve) => {
      const stop = this.listen((event) => {
        if (!match(event)) return;
        stop();
        resolve(event);
      });
    });
  }
}
