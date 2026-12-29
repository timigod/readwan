import type {
  CompanionThreadRecord as Thread,
  CompanionTurnRecord as Turn,
} from '../../../../packages/core/companion-contract.ts';

export interface MarginState {
  revision: number;
  cursor?: string;
  threads: Thread[];
}
export type MarginChange =
  | { kind: 'upsert'; thread: Thread }
  | { kind: 'append'; threadId: string; turn: Turn }
  | { kind: 'delete'; threadId: string };
export type QueuedChange = MarginChange & { opId: string };
export type MarginOp = QueuedChange & { expectedHead?: number };
export interface MarginCache extends MarginState {
  outbox: QueuedChange[];
}

const idOf = (change: MarginChange) => (change.kind === 'upsert' ? change.thread.id : change.threadId);

/** Store confirmed rows separately. Replaying pending changes must never advance the pull cursor. */
export function mergeMarginState(cache: MarginCache, delta: MarginState): MarginCache {
  const byId = new Map(cache.threads.map((row) => [row.id, row]));
  for (const row of delta.threads) {
    const old = byId.get(row.id);
    if (!old || row.deleted) byId.set(row.id, row);
    else if (!old.deleted && row.head >= old.head) {
      const base = old.generation === row.generation ? old.turns : [];
      const seq = base.at(-1)?.seq ?? -1;
      const added = row.turns.filter((turn) => turn.seq > seq);
      if (row.head > old.head || added.length) byId.set(row.id, { ...row, turns: [...base, ...added] });
    }
  }
  return {
    revision: Math.max(cache.revision, delta.revision),
    threads: [...byId.values()],
    outbox: cache.outbox.filter((change) => !byId.get(idOf(change))?.deleted),
  };
}

export function enqueueMargin(cache: MarginCache, change: QueuedChange): MarginCache {
  const id = idOf(change);
  if (!id || !change.opId) throw new RangeError('Missing note or operation.');
  if (
    cache.threads.some((t) => t.id === id && t.deleted) ||
    cache.outbox.some((op) => op.opId === change.opId || (op.kind === 'delete' && idOf(op) === id))
  )
    return cache;
  const pending = change.kind === 'delete' ? cache.outbox.filter((op) => idOf(op) !== id) : cache.outbox;
  return { ...cache, outbox: [...pending, change] };
}

function extend(turns: Turn[], turn: Turn): Turn[] {
  if (turns.some((t) => t.turnId === turn.turnId)) return turns;
  const last = turns.at(-1)?.seq ?? -1;
  return [...turns, { ...turn, seq: Math.max(turn.seq, last + 1) }];
}

/** Use the server's exact turn prefix. Reassign only colliding sequence numbers. */
export function rebaseMargin(cache: MarginCache) {
  const rows = new Map(cache.threads.map((t) => [t.id, t]));
  const ops: MarginOp[] = [];
  for (const op of cache.outbox) {
    const id = idOf(op),
      current = rows.get(id);
    if (current?.deleted) continue;
    if (op.kind === 'delete') {
      ops.push(op);
      rows.delete(id);
      continue;
    }
    const expectedHead = current?.head ?? 0;
    const head = expectedHead + 1;
    if (op.kind === 'append') {
      if (!current) throw new RangeError('Unknown note.');
      const turns = extend(current.turns, op.turn);
      if (turns === current.turns) continue;
      ops.push({ ...op, expectedHead, turn: turns.at(-1)! });
      rows.set(id, { ...current, turns, head });
    } else {
      const next = op.thread;
      if (
        next.deleted ||
        (current && (current.generation !== next.generation || current.editionId !== next.editionId))
      )
        throw new RangeError('Mismatched note.');
      const turns = next.turns.reduce(extend, current?.turns ?? []);
      const thread = { ...next, turns, head };
      ops.push({
        ...op,
        expectedHead,
        thread: current && turns === current.turns ? { ...thread, turns: [] } : thread,
      });
      rows.set(id, thread);
    }
  }
  return { ops, threads: [...rows.values()].filter((t) => !t.deleted) };
}
