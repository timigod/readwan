/** A page follows the finger directly. Only the remaining travel is animated. */
export class TurnMotion {
  #frame = 0;
  #resolve: (() => void) | undefined;

  cancel = () => {
    cancelAnimationFrame(this.#frame);
    this.#frame = 0;
    this.#resolve?.();
    this.#resolve = undefined;
  };

  run(from: number, to: number, paint: (position: number) => void): Promise<void> {
    this.cancel();
    if (from === to || document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      paint(to);
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.#resolve = resolve;
      const start = performance.now();
      const step = (now: number) => {
        const left = document.hidden ? 0 : Math.min(1, Math.max(0, 1 - (now - start) / 220));
        paint(to + (from - to) * left * left);
        if (left) this.#frame = requestAnimationFrame(step);
        else this.cancel();
      };
      paint(from);
      this.#frame = requestAnimationFrame(step);
    });
  }
}
