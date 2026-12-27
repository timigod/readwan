import {
  applyMutation,
  type EntityChange,
  type EntityState,
  type Mutation,
  type SyncRequest,
  type SyncResponse,
} from './protocol.ts';

/**
 * The server half of the sync contract, in memory. The spike server and the fault
 * runner both use it; `readwan-server` has to behave the same way.
 */
export class ReferenceSyncServer {
  #accounts = new Map<string, { seq: number; entities: Map<string, EntityChange>; log: Mutation[]; seen: Set<string> }>();

  #account(name: string) {
    let account = this.#accounts.get(name);
    if (!account) {
      account = { seq: 0, entities: new Map(), log: [], seen: new Set() };
      this.#accounts.set(name, account);
    }
    return account;
  }

  /** The fault runner turns this off to prove that it would notice. */
  protected isRepeat(seen: ReadonlySet<string>, mutationId: string): boolean {
    return seen.has(mutationId);
  }

  /** `account` comes from the session, never from the request. */
  sync(accountName: string, request: SyncRequest): SyncResponse {
    const account = this.#account(accountName);
    for (const mutation of request.mutations) {
      if (this.isRepeat(account.seen, mutation.mutationId)) continue;
      const id = `${mutation.entity}:${mutation.key}`;
      const state = applyMutation(account.entities.get(id)?.state ?? null, mutation);
      account.seen.add(mutation.mutationId);
      account.log.push(mutation);
      account.seq += 1;
      const { entity, key, editionId } = mutation;
      account.entities.set(id, { seq: account.seq, entity, key, editionId, state });
    }
    return {
      acked: request.mutations.map((mutation) => mutation.mutationId),
      changes: [...account.entities.values()].filter((change) => change.seq > request.cursor),
      cursor: account.seq,
    };
  }

  /** Every mutation in the order it was applied. */
  log(accountName: string): readonly Mutation[] {
    return this.#account(accountName).log;
  }

  snapshot(accountName: string): Record<string, EntityState> {
    return Object.fromEntries([...this.#account(accountName).entities].map(([id, change]) => [id, change.state]));
  }
}
