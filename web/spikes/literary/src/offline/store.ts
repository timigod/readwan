import {
  conflictsOf,
  type AnnotationState,
  type ProgressLocator,
  type ProgressState,
} from '../../../../../packages/core/sync-contract.ts';
import { deleteDatabase, done, openDatabase, result } from './idb.ts';
import {
  applyMutation,
  counterOf,
  kindOfMove,
  makeEventId,
  rebase,
  type EntityState,
  type Mutation,
  type SyncRequest,
  type SyncResponse,
} from './protocol.ts';

export interface PublicationRecord {
  editionId: string;
  sha256: string;
  size: number;
  title: string;
  format: 'epub' | 'pdf';
}

interface EntityRecord {
  key: string;
  editionId: string;
  /** What the reader sees, including changes the server has not confirmed. */
  view: EntityState;
  serverState: EntityState | null;
  serverSeq: number;
}

type OutboxRecord = Mutation & { seq?: number };

export interface StoreOptions {
  account: string;
  /** Separates simulated devices that share one browser profile. */
  namespace?: string;
  newId?: () => string;
}

// Bookmarks use the existing per-account annotation outbox, including its deletion markers.
// Keep them out of the text highlight and margin lists.
const BOOKMARK = 'readwan:bookmark:1';
const VERSION = 1;
const STORES = { progress: 'progress', annotation: 'annotations' } as const;

export const databaseName = (account: string, namespace = '') =>
  `${namespace}readwan:${encodeURIComponent(account)}`;

export class StoreClosedError extends Error {
  constructor() {
    super('This library was closed');
  }
}
export class UnsyncedChangesError extends Error {
  readonly count: number;
  constructor(count: number) {
    super(`${count} changes have not been saved to the server yet`);
    this.count = count;
  }
}

/**
 * Everything one account has on one device. Each account has its own database, so
 * no query can return another account's rows.
 */
export class OfflineStore {
  readonly account: string;
  readonly namespace: string;
  readonly clientId: string;
  #db: IDBDatabase;
  #newId: () => string;
  #closed = false;

  private constructor(db: IDBDatabase, options: StoreOptions, clientId: string) {
    this.#db = db;
    this.account = options.account;
    this.namespace = options.namespace ?? '';
    this.#newId = options.newId ?? (() => crypto.randomUUID());
    this.clientId = clientId;
    db.onversionchange = () => this.close();
    db.onclose = () => (this.#closed = true);
  }

  static async open(options: StoreOptions): Promise<OfflineStore> {
    const db = await openDatabase(databaseName(options.account, options.namespace), VERSION, (db) => {
      db.createObjectStore('publications', { keyPath: 'editionId' }).createIndex('sha256', 'sha256');
      for (const name of Object.values(STORES)) {
        db.createObjectStore(name, { keyPath: 'key' }).createIndex('editionId', 'editionId');
      }
      db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true })
        .createIndex('mutationId', 'mutationId', { unique: true });
      db.createObjectStore('meta');
    });
    const tx = db.transaction('meta', 'readwrite');
    const meta = tx.objectStore('meta');
    let clientId = (await result(meta.get('clientId'))) as string | undefined;
    if (!clientId) {
      clientId = (options.newId ?? (() => crypto.randomUUID()))();
      meta.put(clientId, 'clientId');
    }
    await done(tx);
    return new OfflineStore(db, options, clientId);
  }

  #transaction(stores: string[], mode: IDBTransactionMode): IDBTransaction {
    if (this.#closed) throw new StoreClosedError();
    // `strict`: once a change is acknowledged it survives power loss
    return this.#db.transaction(stores, mode, mode === 'readwrite' ? { durability: 'strict' } : {});
  }

  // --- Publications ---------------------------------------------------------

  async commitPublication(record: PublicationRecord): Promise<void> {
    const tx = this.#transaction(['publications'], 'readwrite');
    tx.objectStore('publications').put(record);
    await done(tx);
  }

  async getPublication(editionId: string): Promise<PublicationRecord | null> {
    const tx = this.#transaction(['publications'], 'readonly');
    return ((await result(tx.objectStore('publications').get(editionId))) as PublicationRecord) ?? null;
  }

  async listPublications(): Promise<PublicationRecord[]> {
    const tx = this.#transaction(['publications'], 'readonly');
    return (await result(tx.objectStore('publications').getAll())) as PublicationRecord[];
  }

  /** Returns the file hash if no other publication uses the same file. */
  async removePublication(editionId: string): Promise<string | null> {
    const tx = this.#transaction(['publications'], 'readwrite');
    const store = tx.objectStore('publications');
    const record = (await result(store.get(editionId))) as PublicationRecord | undefined;
    if (!record) return null;
    store.delete(editionId);
    const others = await result(store.index('sha256').count(record.sha256));
    await done(tx);
    return others === 0 ? record.sha256 : null;
  }

  // --- Reading position and highlights --------------------------------------

  /**
   * The only way local state changes: the new state and the outbox entry are one
   * transaction, so neither can exist without the other. Resolving means saved.
   */
  async #mutate(
    entity: Mutation['entity'],
    key: string,
    editionId: string,
    makeOp: (current: EntityState | null, nextEventId: () => string) => Mutation['op'],
  ): Promise<Mutation> {
    const tx = this.#transaction([STORES[entity], 'outbox', 'meta'], 'readwrite');
    const finished = done(tx);
    // the abort is reported through `finished`; keep it from surfacing twice
    finished.catch(() => {});
    try {
      const entities = tx.objectStore(STORES[entity]);
      const meta = tx.objectStore('meta');
      const [record, counter] = (await Promise.all([
        result(entities.get(key)),
        result(meta.get('counter')),
      ])) as [EntityRecord | undefined, number | undefined];
      const nextEventId = () => {
        const next = (counter ?? 0) + 1;
        meta.put(next, 'counter');
        return makeEventId(next, this.clientId);
      };
      const mutation = {
        mutationId: this.#newId(),
        entity,
        key,
        editionId,
        op: makeOp(record?.view ?? null, nextEventId),
      } as Mutation;
      entities.put({
        serverState: null,
        serverSeq: 0,
        ...record,
        key,
        editionId,
        view: applyMutation(record?.view ?? null, mutation),
      } satisfies EntityRecord);
      tx.objectStore('outbox').add(mutation);
      await finished;
      return mutation;
    } catch (error) {
      try {
        tx.abort();
      } catch {
        // already finished
      }
      throw error;
    }
  }

  recordProgress(
    editionId: string,
    locator: ProgressLocator,
    options: { kind?: 'passive' | 'explicit_resume' | 'restart'; completed?: boolean } = {},
  ): Promise<Mutation> {
    const { completed = false } = options;
    return this.#mutate('progress', editionId, editionId, (state, nextEventId) => {
      const current = state as ProgressState | null;
      const kind = options.kind ?? kindOfMove(current, locator.fraction);
      const epoch = current?.epoch ?? 1;
      return { eventId: nextEventId(), epoch: kind === 'restart' ? epoch + 1 : epoch, kind, locator, completed };
    });
  }

  async addHighlight(
    editionId: string,
    highlight: { anchor: string; quote: string; color?: string; body?: string },
  ): Promise<string> {
    // always a new id, so restoring a deleted highlight can never collide with it
    const id = this.#newId();
    await this.#mutate('annotation', id, editionId, () => ({ kind: 'upsert', id, baseRevision: 0, ...highlight }));
    return id;
  }

  /**
   * Pass the `baseRevision` the reader was looking at when they began to write. A text that
   * arrived since then is then kept beside theirs instead of being replaced unseen.
   */
  async editHighlight(
    id: string,
    change: { color?: string; body?: string; baseRevision?: number; resolveConflicts?: boolean },
  ): Promise<Mutation | null> {
    const current = await this.#getEntity('annotation', id);
    const state = current?.view as AnnotationState | undefined;
    if (!current || !state || state.deleted) return null;
    return this.#mutate('annotation', id, current.editionId, (latest) => {
      const { revision, anchor, quote } = (latest as AnnotationState | null) ?? state;
      const { baseRevision = revision, ...edit } = change;
      return { kind: 'upsert', id, baseRevision, anchor, quote, ...edit };
    });
  }

  async deleteHighlight(id: string): Promise<Mutation | null> {
    const current = await this.#getEntity('annotation', id);
    if (!current || (current.view as AnnotationState).deleted) return null;
    return this.#mutate('annotation', id, current.editionId, (latest) => ({
      kind: 'delete',
      id,
      baseRevision: ((latest ?? current.view) as AnnotationState).revision,
    }));
  }

  async #getEntity(entity: Mutation['entity'], key: string): Promise<EntityRecord | null> {
    const tx = this.#transaction([STORES[entity]], 'readonly');
    return ((await result(tx.objectStore(STORES[entity]).get(key))) as EntityRecord) ?? null;
  }

  async getProgress(editionId: string): Promise<ProgressState | null> {
    return ((await this.#getEntity('progress', editionId))?.view as ProgressState) ?? null;
  }

  addBookmark(editionId: string, loc: ProgressLocator, name: string) {
    const quote = JSON.stringify({ canonical: loc.canonical, fraction: loc.fraction, name: name.slice(0, 240) });
    if (new TextEncoder().encode(quote).length > 16 * 1024) throw new Error('Bookmark is too long');
    return this.addHighlight(editionId, { anchor: BOOKMARK, quote });
  }

  async listBookmarks(editionId: string) {
    const marks = new Map<string, ProgressLocator & { name: string; ids: string[] }>();
    for (const row of await this.#annotations(editionId)) {
      if (row.anchor !== BOOKMARK) continue;
      try {
        const { canonical, fraction, name } = JSON.parse(row.quote);
        if (typeof canonical !== 'string' || typeof name !== 'string' ||
            typeof fraction !== 'number' || !(fraction >= 0 && fraction <= 1)) continue;
        const existing = marks.get(canonical);
        if (existing) existing.ids.push(row.id);
        else marks.set(canonical, { canonical, fraction, name, ids: [row.id] });
      } catch {
        // A malformed row must not prevent opening the book.
      }
    }
    return [...marks.values()].sort((a, b) => a.fraction - b.fraction);
  }

  async listHighlights(editionId: string): Promise<AnnotationState[]> {
    return (await this.#annotations(editionId)).filter(row => row.anchor !== BOOKMARK);
  }

  async #annotations(editionId: string): Promise<AnnotationState[]> {
    const tx = this.#transaction(['annotations'], 'readonly');
    const records = (await result(
      tx.objectStore('annotations').index('editionId').getAll(editionId),
    )) as EntityRecord[];
    return records
      .map((r) => r.view as AnnotationState)
      .filter((state) => !state.deleted)
      .map((state) => ({ ...state, conflictBodies: conflictsOf(state) }));
  }

  /** Every row, for comparing devices. Includes deletion markers. */
  async snapshot(): Promise<Record<string, EntityState>> {
    const tx = this.#transaction(['progress', 'annotations'], 'readonly');
    const [progress, annotations] = (await Promise.all([
      result(tx.objectStore('progress').getAll()),
      result(tx.objectStore('annotations').getAll()),
    ])) as [EntityRecord[], EntityRecord[]];
    return Object.fromEntries([
      ...progress.map((r) => [`progress:${r.key}`, r.view]),
      ...annotations.map((r) => [`annotation:${r.key}`, r.view]),
    ]);
  }

  // --- Sync -----------------------------------------------------------------

  async pendingMutations(): Promise<Mutation[]> {
    const tx = this.#transaction(['outbox'], 'readonly');
    const records = (await result(tx.objectStore('outbox').getAll())) as OutboxRecord[];
    return records.map(({ seq: _, ...mutation }) => mutation as Mutation);
  }

  async createSyncRequest(): Promise<SyncRequest> {
    const tx = this.#transaction(['outbox', 'meta'], 'readonly');
    const [records, cursor] = (await Promise.all([
      result(tx.objectStore('outbox').getAll()),
      result(tx.objectStore('meta').get('cursor')),
    ])) as [OutboxRecord[], number | undefined];
    return { cursor: cursor ?? 0, mutations: records.map(({ seq: _, ...mutation }) => mutation as Mutation) };
  }

  /**
   * Safe to call with responses that arrive late, twice or out of order: a row only
   * moves to a newer server version, and the cursor only moves forward.
   */
  async applySyncResponse(response: SyncResponse): Promise<void> {
    const tx = this.#transaction(['progress', 'annotations', 'outbox', 'meta'], 'readwrite');
    const finished = done(tx);
    finished.catch(() => {});
    const outbox = tx.objectStore('outbox');
    const meta = tx.objectStore('meta');
    const [pending, cursor, counter] = (await Promise.all([
      result(outbox.getAll()),
      result(meta.get('cursor')),
      result(meta.get('counter')),
    ])) as [OutboxRecord[], number | undefined, number | undefined];

    const acked = new Set(response.acked);
    const remaining = new Map<string, Mutation[]>();
    const touched = new Map<string, { entity: Mutation['entity']; key: string }>();
    for (const mutation of pending) {
      const id = `${mutation.entity}:${mutation.key}`;
      if (acked.has(mutation.mutationId)) {
        outbox.delete(mutation.seq!);
        touched.set(id, mutation);
      } else remaining.set(id, [...(remaining.get(id) ?? []), mutation]);
    }
    const changes = new Map(response.changes.map((change) => [`${change.entity}:${change.key}`, change]));
    for (const [id, change] of changes) touched.set(id, change);

    let highest = counter ?? 0;
    await Promise.all(
      [...touched].map(async ([id, { entity, key }]) => {
        const store = tx.objectStore(STORES[entity]);
        const record = (await result(store.get(key))) as EntityRecord | undefined;
        const change = changes.get(id);
        const isNewer = change !== undefined && change.seq > (record?.serverSeq ?? 0);
        const serverState = isNewer ? change.state : (record?.serverState ?? null);
        const view = rebase(serverState, remaining.get(id) ?? []);
        if (view === null) return;
        if (entity === 'progress') highest = Math.max(highest, counterOf((view as ProgressState).resumeEventId));
        store.put({
          key,
          editionId: change?.editionId ?? record!.editionId,
          view,
          serverState,
          serverSeq: isNewer ? change.seq : (record?.serverSeq ?? 0),
        } satisfies EntityRecord);
      }),
    );
    meta.put(highest, 'counter');
    meta.put(Math.max(cursor ?? 0, response.cursor), 'cursor');
    await finished;
  }

  async sync(send: (request: SyncRequest) => Promise<SyncResponse>): Promise<void> {
    await this.applySyncResponse(await send(await this.createSyncRequest()));
  }

  // --- Lifetime -------------------------------------------------------------

  get closed(): boolean {
    return this.#closed;
  }

  close(): void {
    this.#closed = true;
    this.#db.close();
  }

  /** Deletes the database. The caller removes the files (`removeAccountFiles`). */
  async destroy(options: { discardUnsynced?: boolean } = {}): Promise<void> {
    if (!options.discardUnsynced) {
      const { length } = await this.pendingMutations();
      if (length > 0) throw new UnsyncedChangesError(length);
    }
    this.close();
    await deleteDatabase(databaseName(this.account, this.namespace));
  }
}
