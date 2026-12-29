// Where a page of pictures is on the screen. The engine keeps a view zoomed by hand to itself, so
// that is worked out here from the same touches, with the engine's own rules.
import {
  clampPose,
  DOUBLE_TAP_ZOOM,
  FITTED,
  framePanel,
  zoomAbout,
  type CameraPose,
} from '../../../packages/reader-visual/rules/camera.ts';
import { GestureRecogniser } from '../../../packages/reader-visual/rules/gestures.ts';
import { confidentPanels, placeView } from '../../../packages/reader-visual/rules/views.ts';
import type { VisualPage } from '../../../packages/reader-visual/manifest.ts';
import type { PagedReader } from '../../../packages/reader-visual/engine/paged.ts';
import type { ReadingDirection } from '../../../packages/core/interaction-contract.ts';
import type { Sheet } from './pick';

type Showing = { comic: PagedReader; pages: VisualPage[]; crop: boolean; direction: ReadingDirection };

export function camera(host: HTMLElement, showing: () => Showing | undefined, signal: AbortSignal) {
  let byHand: CameraPose = FITTED;
  const touches = new GestureRecogniser(host.clientWidth);
  const place = ({ comic, pages, crop, direction }: Showing) =>
    placeView(comic.view, pages, crop, direction, host.clientWidth, host.clientHeight);
  function pose(now: Showing): CameraPose | undefined {
    const { comic, pages } = now;
    if (comic.panel !== null) {
      const panel = confidentPanels(pages[comic.page].panels)![comic.panel];
      return framePanel(panel, place(now)[0], host.clientWidth, host.clientHeight);
    }
    if (comic.zoom <= 1.01) return FITTED;
    return Math.abs(byHand.z - comic.zoom) < 0.02 ? byHand : undefined;
  }
  function follow(e: PointerEvent, kind: 'down' | 'move' | 'up' | 'cancel') {
    const now = showing();
    if (!now || e.cancelBubble || !(e.target as Element).matches('canvas.paged')) return;
    const { clientWidth: w, clientHeight: h } = host;
    const box = host.getBoundingClientRect();
    const at = { id: e.pointerId, x: e.clientX - box.left, y: e.clientY - box.top, t: e.timeStamp };
    touches.viewportW = w;
    if (kind === 'down') return void (e.button || touches.down(at));
    const seen = kind === 'cancel' ? touches.cancel(e.pointerId) : touches[kind](at);
    const from = pose(now);
    if (!seen || !from) return;
    const placed = place(now);
    const content = { ...placed[0].rect, w: placed.reduce((sum, { rect }) => sum + rect.w, 0) };
    const hold = (next: CameraPose) => void (byHand = clampPose(next, content, w, h));
    const free = now.comic.panel === null && now.comic.zoom > 1.01;
    if (seen.kind === 'pinch') {
      const moved = { ...from, x: from.x - seen.dx / from.z, y: from.y - seen.dy / from.z };
      hold(zoomAbout(moved, from.z * seen.factor, seen.x - w / 2, seen.y - h / 2));
    } else if (seen.kind === 'double_tap')
      hold(free ? FITTED : zoomAbout(FITTED, DOUBLE_TAP_ZOOM, at.x - w / 2, at.y - h / 2));
    else if (seen.kind === 'drag' && free)
      hold({ ...from, x: from.x - seen.dx / from.z, y: from.y - seen.dy / from.z });
    else if (seen.kind === 'drag_end' && free)
      hold({ ...from, x: from.x - (seen.vx * 0.12) / from.z, y: from.y - (seen.vy * 0.12) / from.z });
  }
  for (const kind of ['down', 'move', 'up', 'cancel'] as const)
    host.addEventListener(`pointer${kind}`, (e) => follow(e, kind), { capture: true, signal });
  /** Every page in view, whole, even where its margins are trimmed or it runs off the screen. */
  return (): Sheet[] => {
    const now = showing();
    if (!now) return [];
    let at = pose(now);
    if (!at) {
      // Lost track of it. The page goes back to where it is known to be.
      now.comic.goTo(now.comic.page);
      at = pose(now)!;
    }
    const { x, y, z } = at;
    return place(now).map(({ page, rect, source }) => {
      const width = (rect.w / source.w) * z,
        height = (rect.h / source.h) * z;
      return {
        page,
        left: (rect.x - x) * z + host.clientWidth / 2 - source.x * width,
        top: (rect.y - y) * z + host.clientHeight / 2 - source.y * height,
        width,
        height,
      };
    });
  };
}
