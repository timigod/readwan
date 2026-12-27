import type { AnnotationOp, AnnotationState, ProgressOp, ProgressState } from '../../../../../packages/core/sync-contract.ts';
import { applyAnnotationOp, applyProgressOp } from '../../../../../packages/core/sync-contract.ts';

/** One local change. `mutationId` makes re-sending it harmless. */
export type Mutation =
  | { mutationId: string; entity: 'progress'; key: string; editionId: string; op: ProgressOp }
  | { mutationId: string; entity: 'annotation'; key: string; editionId: string; op: AnnotationOp };

export type EntityState = ProgressState | AnnotationState;

export interface EntityChange {
  seq: number;
  entity: Mutation['entity'];
  key: string;
  editionId: string;
  state: EntityState;
}

export interface SyncRequest {
  cursor: number;
  mutations: Mutation[];
}

export interface SyncResponse {
  acked: string[];
  changes: EntityChange[];
  cursor: number;
}

export function applyMutation(state: EntityState | null, mutation: Mutation): EntityState {
  return mutation.entity === 'progress'
    ? applyProgressOp(state as ProgressState | null, mutation.op)
    : applyAnnotationOp(state as AnnotationState | null, mutation.op);
}

/** What the reader sees: the server's state with their unsent changes on top. */
export function rebase(serverState: EntityState | null, pending: readonly Mutation[]): EntityState | null {
  return pending.reduce<EntityState | null>(applyMutation, serverState);
}

/**
 * Reading on is passive: between two devices the furthest place wins. The contract
 * never lets a passive move go back, though, or replace a chosen place. A reader who
 * turned back has chosen, and has to find the book there next time.
 */
export function kindOfMove(current: ProgressState | null, fraction: number): 'passive' | 'explicit_resume' {
  if (current === null) return 'passive';
  return current.resumeExplicit || fraction < current.resumeLocator.fraction ? 'explicit_resume' : 'passive';
}

/**
 * Event ids decide ties between devices, so they must sort by what happened
 * after what. Wall clocks cannot do that (a tablet can be two days fast); a
 * counter that never falls behind any event this device has seen can.
 */
const COUNTER_WIDTH = 11;

export function makeEventId(counter: number, clientId: string): string {
  return `${counter.toString(36).padStart(COUNTER_WIDTH, '0')}-${clientId}`;
}

export function counterOf(eventId: string): number {
  const match = /^([0-9a-z]{11})-/.exec(eventId);
  return match ? parseInt(match[1]!, 36) : 0;
}
