import type { ProgressLocator } from '../../../../packages/core/sync-contract.ts';

/** A return chip remembers a detour. Ask keeps the furthest place, including the current screen on ties. */
export function readingLimit(here: ProgressLocator, returning?: ProgressLocator, furthest?: ProgressLocator) {
  const at = returning && returning.fraction > here.fraction ? returning : here;
  return furthest && furthest.fraction > at.fraction ? furthest : at;
}
