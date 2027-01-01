export const TAP_SLOP_PX = 10;
export const TAP_MAX_MS = 400;
export const DOUBLE_TAP_MS = 250;
export const DOUBLE_TAP_RADIUS_PX = 48;
export const MIN_ZOOM = 1;
export const MAX_ZOOM = 4;
export const backCorner = (x: number, y: number) => x <= 96 && y <= 64;

const keys = ['Home', 'End', 'Space', 'PageUp', 'PageDown', 'ArrowLeft', 'ArrowRight', 'Escape'] as const;
export function readerKey(event: KeyboardEvent) {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.shiftKey) return event.code === 'Space' ? 'Shift+Space' : undefined;
  return keys.find(key => key === event.code || key === event.key);
}
