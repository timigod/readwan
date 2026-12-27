import type { Rect } from '../fixtures/spec.ts';

/** The point of view space at the viewport centre, and the magnification over the fitted view. */
export interface CameraPose {
  x: number;
  y: number;
  z: number;
}

export const FITTED: CameraPose = { x: 0, y: 0, z: 1 };
export const MAX_ZOOM = 6;
export const DOUBLE_TAP_ZOOM = 2.5;
const PANEL_FILL = 0.94;

/** Centres content smaller than the viewport; otherwise lets the centre move until an edge meets the viewport's. */
function clampAxis(centre: number, contentStart: number, contentSize: number, viewport: number): number {
  const middle = contentStart + contentSize / 2;
  const travel = Math.max(0, (contentSize - viewport) / 2);
  return Math.min(middle + travel, Math.max(middle - travel, centre));
}

/** Nearest pose that keeps zoom in range and shows no empty space the content could fill. */
export function clampPose(pose: CameraPose, content: Rect, viewportW: number, viewportH: number): CameraPose {
  const z = Math.min(MAX_ZOOM, Math.max(1, pose.z));
  return {
    x: clampAxis(pose.x, content.x, content.w, viewportW / z),
    y: clampAxis(pose.y, content.y, content.h, viewportH / z),
    z,
  };
}

/** Changes magnification while the content under (sx, sy), measured from the viewport centre, stays put. */
export function zoomAbout(pose: CameraPose, z: number, sx: number, sy: number): CameraPose {
  return { x: pose.x + sx / pose.z - sx / z, y: pose.y + sy / pose.z - sy / z, z };
}

/** Frames one Guided View panel, given in page coordinates, using where its page sits in the view. */
export function framePanel(
  panel: Rect,
  placed: { rect: Rect; source: Rect },
  viewportW: number,
  viewportH: number,
): CameraPose {
  const sx = placed.rect.w / placed.source.w;
  const sy = placed.rect.h / placed.source.h;
  const w = panel.w * sx;
  const h = panel.h * sy;
  return {
    x: placed.rect.x + (panel.x - placed.source.x) * sx + w / 2,
    y: placed.rect.y + (panel.y - placed.source.y) * sy + h / 2,
    z: Math.min(MAX_ZOOM, Math.max(1, Math.min(viewportW / w, viewportH / h) * PANEL_FILL)),
  };
}
