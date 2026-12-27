import type { DeviceClass } from '../../../../../packages/core/interaction-contract.ts';

const MIB = 1024 * 1024;
export const BYTES_PER_PIXEL = 4;

export interface ResidencyBudget {
  /** Pixels held for drawing: GPU textures, or canvas backing stores in the webtoon strip. */
  residentBytes: number;
  /** Decoded bitmaps that have not been uploaded and closed yet, including decodes still running. */
  bitmapBytes: number;
  maxDecodesInFlight: number;
}

export function budgetFor(device: DeviceClass): ResidencyBudget {
  if (device === 'desktop') return { residentBytes: 192 * MIB, bitmapBytes: 96 * MIB, maxDecodesInFlight: 2 };
  return { residentBytes: 64 * MIB, bitmapBytes: 32 * MIB, maxDecodesInFlight: 1 };
}

export interface ResidencyRequest {
  key: string;
  bytes: number;
  visible: boolean;
}

/**
 * Which requests may be resident together. Requests come most important first. What is on screen is always
 * accepted; preloads are accepted only while they fit, and stop at the first that does not.
 */
export function planResidency(requests: readonly ResidencyRequest[], limitBytes: number): Set<string> {
  const accepted = new Set<string>();
  let used = 0;
  for (const r of requests) {
    if (!r.visible && used + r.bytes > limitBytes) break;
    accepted.add(r.key);
    used += r.bytes;
  }
  return accepted;
}

/**
 * Keys to release, least recently used first, before `incomingBytes` is allocated.
 * Accepted keys are never released; null means the allocation cannot fit without releasing one.
 */
export function planEviction(
  leastRecentFirst: ReadonlyArray<{ key: string; bytes: number }>,
  accepted: ReadonlySet<string>,
  incomingBytes: number,
  limitBytes: number,
): string[] | null {
  let used = leastRecentFirst.reduce((sum, r) => sum + r.bytes, 0);
  const evict: string[] = [];
  for (const r of leastRecentFirst) {
    if (used + incomingBytes <= limitBytes) return evict;
    if (accepted.has(r.key)) continue;
    evict.push(r.key);
    used -= r.bytes;
  }
  return used + incomingBytes <= limitBytes ? evict : null;
}
