// Press and hold: a frame around one panel, or one part of a page, with corners to adjust it.
import { resolveGesture, type InteractionContext } from '../../../packages/core/interaction-contract.ts';
import type { NormRect } from '../../../packages/core/source-adapter.ts';
import { inEdgeGutter, TAP_SLOP_PX, tapZone } from '../../../packages/reader-visual/rules/gestures.ts';
import { moveCorner, panelAt, regionAround, sameBox, type Corner } from './rules';
import { $ } from './ui';

export const HOLD_DELAY_MS = 420;
/** A whole page, in pixels from the corner of the stage. */
export type Sheet = { page: number; left: number; top: number; width: number; height: number };
export type Picked = { page: number; box: NormRect };
type Panels = { boxes: NormRect[]; confidence: number } | null;
const CORNERS = { nw: 'Top left', ne: 'Top right', sw: 'Bottom left', se: 'Bottom right' };
const LEAST = 48;

export function picking(
  host: HTMLElement,
  look: {
    sheets(): Sheet[];
    panels(page: number): Panels;
    /** How much of a page to frame where no panels are known. */
    size(sheet: Sheet): [w: number, h: number];
    context(): InteractionContext;
    /** Whether something here has its own answer to being held, such as the words of a PDF. */
    taken(target: Element): boolean;
    /** Something is laid over the page. The next tap is about that. */
    covered(): boolean;
    uncover(): void;
    chosen(picked: Picked, frame: DOMRect): void;
    dropped(): void;
  },
  signal: AbortSignal,
) {
  let held: Picked | undefined;
  let frame: HTMLElement | undefined;
  let timer = 0,
    down: { x: number; y: number } | undefined,
    /** What is left of this touch was already answered. */
    spent = false,
    dragging: Corner | undefined,
    scrolled = 0;
  const near = (e: PointerEvent) =>
    !!down && Math.hypot(e.clientX - down.x, e.clientY - down.y) <= TAP_SLOP_PX;
  const local = ({ x, y }: { x: number; y: number }) => {
    const box = host.getBoundingClientRect();
    return { x: x - box.left, y: y - box.top };
  };
  const sheetOf = (page: number) => look.sheets().find((sheet) => sheet.page === page);
  function rect({ page, box }: Picked) {
    const sheet = sheetOf(page);
    if (!sheet) return;
    const { left, top } = host.getBoundingClientRect();
    return new DOMRect(
      left + sheet.left + box.x * sheet.width,
      top + sheet.top + box.y * sheet.height,
      box.w * sheet.width,
      box.h * sheet.height,
    );
  }
  function draw() {
    const at = held && rect(held);
    document.body.classList.toggle('has-pick', !!at);
    if (!at) {
      frame?.remove();
      frame = undefined;
      return;
    }
    if (!frame) {
      frame = document.createElement('div');
      frame.className = 'pick';
      frame.innerHTML = Object.entries(CORNERS)
        .map(
          ([corner, name]) =>
            `<button type="button" class="corner ${corner}" value="${corner}" aria-label="${name} corner"></button>`,
        )
        .join('');
      host.append(frame);
    }
    const { x, y } = local(at);
    Object.assign(frame.style, {
      left: x + 'px',
      top: y + 'px',
      width: at.width + 'px',
      height: at.height + 'px',
    });
  }
  /** Shows a frame without asking what to do with it. */
  function show(picked: Picked | undefined) {
    held = picked;
    draw();
  }
  function choose(picked: Picked) {
    show(picked);
    look.chosen(picked, frame!.getBoundingClientRect());
  }
  function drop() {
    if (!held) return false;
    show(undefined);
    look.dropped();
    return true;
  }
  /** What is under a finger: its panel if one is known, or the part of the page around it. */
  function under(point: { x: number; y: number }, known = false): Picked | undefined {
    const { x, y } = local(point);
    const sheet = look
      .sheets()
      .find((s) => x >= s.left && x <= s.left + s.width && y >= s.top && y <= s.top + s.height);
    if (!sheet) return;
    const across = (x - sheet.left) / sheet.width,
      along = (y - sheet.top) / sheet.height;
    const panel = panelAt(look.panels(sheet.page), across, along);
    if (panel || known) return panel && { page: sheet.page, box: panel };
    const [w, h] = look.size(sheet);
    // One nearly as wide as the page lies in the middle of it, so all of its corners can be reached.
    return { page: sheet.page, box: regionAround(w > 0.8 ? 0.5 : across, along, w, h) };
  }
  function adjust(corner: Corner, x: number, y: number) {
    const sheet = held && sheetOf(held.page);
    if (!sheet || !held) return;
    held.box = moveCorner(held.box, corner, x, y, [
      Math.min(1, LEAST / sheet.width),
      Math.min(1, LEAST / sheet.height),
    ]);
    draw();
  }
  const listen = <K extends keyof HTMLElementEventMap>(kind: K, fn: (e: HTMLElementEventMap[K]) => void) =>
    host.addEventListener(kind, fn, { capture: true, signal });

  listen('pointerdown', (e) => {
    clearTimeout(timer);
    down = undefined;
    dragging = undefined;
    spent = false;
    const target = e.target as Element;
    if (!e.isPrimary) return void (!look.covered() && drop());
    if (e.button) return;
    const point = { x: e.clientX, y: e.clientY };
    down = point;
    const corner = target.closest<HTMLButtonElement>('.corner');
    if (corner) {
      e.stopPropagation();
      dragging = corner.value as Corner;
      corner.setPointerCapture(e.pointerId);
      look.dropped();
      return;
    }
    if (held || look.covered()) return e.stopPropagation();
    const edge = inEdgeGutter(point.x, innerWidth);
    timer = window.setTimeout(() => {
      const gesture = {
        kind: 'long_press',
        zone: tapZone(point.x, innerWidth),
        inInertEdgeGutter: edge,
      } as const;
      const flinging = performance.now() - scrolled < 80;
      if (resolveGesture({ ...look.context(), isFlinging: flinging }, gesture) !== 'open_region_ask') return;
      const picked = !look.taken(target) && under(point);
      if (!picked) return;
      // The page forgets this touch, so letting go does not turn it.
      target.dispatchEvent(new PointerEvent('pointercancel', { pointerId: e.pointerId, bubbles: true }));
      spent = true;
      choose(picked);
    }, HOLD_DELAY_MS);
  });
  listen('pointermove', (e) => {
    if (dragging && held) {
      const sheet = sheetOf(held.page);
      const { x, y } = local({ x: e.clientX, y: e.clientY });
      if (sheet) adjust(dragging, (x - sheet.left) / sheet.width, (y - sheet.top) / sheet.height);
      return;
    }
    if (!near(e)) clearTimeout(timer);
    if (spent) e.stopPropagation();
  });
  listen('pointercancel', (e) => {
    clearTimeout(timer);
    if (e.isTrusted) down = undefined;
    if (dragging && held) choose(held);
    dragging = undefined;
  });
  listen('pointerup', (e) => {
    clearTimeout(timer);
    const tapped = near(e);
    down = undefined;
    if (dragging && held) {
      dragging = undefined;
      spent = true;
      choose(held);
    }
    if (spent) return e.stopPropagation();
    if (look.covered()) {
      spent = true;
      e.stopPropagation();
      if (tapped) look.uncover();
    } else if (held) {
      spent = true;
      e.stopPropagation();
      // While one is held, a tap chooses another, or lets go.
      const other = tapped ? under({ x: e.clientX, y: e.clientY }, true) : undefined;
      if (other && !(other.page === held.page && sameBox(other.box, held.box))) choose(other);
      else if (tapped) drop();
    }
  });
  // The click that follows such a touch says nothing new.
  listen('click', (e) => {
    if (spent) e.stopPropagation();
  });
  listen('contextmenu', (e) => {
    if (!look.taken(e.target as Element)) e.preventDefault();
  });
  listen('scroll', () => {
    clearTimeout(timer);
    scrolled = performance.now();
    if (held && !look.covered() && !spent) drop();
    else draw();
  });
  listen('keydown', (e) => {
    const corner = (e.target as Element).closest<HTMLButtonElement>('.corner')?.value as Corner | undefined;
    if (!corner || !held || !e.key.startsWith('Arrow')) return;
    e.preventDefault();
    e.stopPropagation();
    const { x, y, w, h } = held.box,
      by = 0.02;
    const across = { ArrowLeft: -by, ArrowRight: by }[e.key] ?? 0,
      along = { ArrowUp: -by, ArrowDown: by }[e.key] ?? 0;
    adjust(corner, (corner.endsWith('w') ? x : x + w) + across, (corner.startsWith('n') ? y : y + h) + along);
    look.chosen(held, frame!.getBoundingClientRect());
    $(`.${corner}`, frame).focus();
  });
  return { show, drop, rect, draw, held: () => held };
}
