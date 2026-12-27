import type { AnnotationState, ProgressOp, ProgressState } from '../../../../../packages/core/sync-contract.ts';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { cleanUp, getObject, listFiles, removeAccountFiles } from '../offline/objects.ts';
import { applyMutation, type EntityState, type Mutation, type SyncRequest, type SyncResponse } from '../offline/protocol.ts';
import { ReferenceSyncServer } from '../offline/reference-server.ts';
import { databaseName, OfflineStore, UnsyncedChangesError, type PublicationRecord } from '../offline/store.ts';
import type { DownloadFault, FaultyDownload, FaultyReply } from './download.worker.ts';
import { Random } from './random.ts';

/*
 * One seed is one story: two devices of one reader (the first with two tabs open),
 * another reader sharing the first device, a server, and an unreliable world.
 * The storage is the browser's own IndexedDB and OPFS, not a stand-in.
 *
 * What must hold is checked against a record kept outside the code under test.
 */

const READER = 'reader-one';
const OTHER = 'reader-two';
const EDITIONS = ['book-a', 'book-b'];
const STEPS = 34;
const SKEW_MS = 48 * 60 * 60 * 1000;

export interface Violations {
  lostAckedMutations: number;
  duplicateCommittedMutations: number;
  resurrectedHighlights: number;
  divergentReplicas: number;
  crossAccountExposure: number;
  brokenPublications: number;
  strayFiles: number;
  halfAppliedMutations: number;
  clockSkewReorderings: number;
}

export interface SeedResult {
  seed: number;
  violations: Violations;
  details: string[];
  faults: Record<string, number>;
  mutations: number;
  /** Made while offline and still unsent when the device was erased. */
  unsentAtWipe: number;
  /** Unsettled texts that disappeared from a note without anyone choosing. Must stay 0. */
  replacedConflictBodies: number;
  digest: string;
}

/** Sorted keys, so equal states compare equal whatever order they were built in. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  );

class Device {
  tabs: OfflineStore[] = [];
  readonly namespace: string;
  readonly clockOffset: number;
  readonly #random: Random;
  constructor(namespace: string, clockOffset: number, random: Random) {
    this.namespace = namespace;
    this.clockOffset = clockOffset;
    this.#random = random;
  }
  async open(account: string, tabs: number): Promise<void> {
    this.tabs = [];
    for (let i = 0; i < tabs; i += 1) {
      this.tabs.push(await OfflineStore.open({ account, namespace: this.namespace, newId: () => this.#random.id() }));
    }
  }
  get store(): OfflineStore {
    return this.tabs[0]!;
  }
  close(): void {
    for (const tab of this.tabs) tab.close();
  }
}

class DownloadPool {
  #idle: Worker[] = [];
  #create = () => new Worker(new URL('./download.worker.ts', import.meta.url), { type: 'module' });

  async run(job: FaultyDownload): Promise<FaultyReply> {
    const worker = this.#idle.pop() ?? this.#create();
    const reply = await new Promise<FaultyReply>((resolve, reject) => {
      worker.onmessage = ({ data }) => resolve(data);
      worker.onerror = (event) => reject(new Error(event.message));
      worker.postMessage(job);
    });
    if (reply.type === 'ready-to-crash') worker.terminate();
    else this.#idle.push(worker);
    return reply;
  }
  close(): void {
    for (const worker of this.#idle) worker.terminate();
  }
}

/**
 * Each of these breaks one promise on purpose. A check that stays quiet when its
 * promise is broken proves nothing, so the benchmark runs all of them.
 */
export const SABOTAGES = {
  'ack-without-applying': 'lostAckedMutations',
  'apply-repeats-again': 'duplicateCommittedMutations',
  'edits-undo-deletion': 'resurrectedHighlights',
  'old-answers-overwrite-new': 'divergentReplicas',
  'accounts-share-storage': 'crossAccountExposure',
  'list-before-verifying': 'brokenPublications',
  'never-clean-up': 'strayFiles',
  'outbox-in-second-transaction': 'halfAppliedMutations',
  'wall-clock-event-ids': 'clockSkewReorderings',
} as const satisfies Record<string, keyof Violations>;
export type Sabotage = keyof typeof SABOTAGES;

class SabotagedServer extends ReferenceSyncServer {
  #sabotage: Sabotage | null;
  #calls = 0;
  constructor(sabotage: Sabotage | null) {
    super();
    this.#sabotage = sabotage;
  }
  protected override isRepeat(seen: ReadonlySet<string>, mutationId: string): boolean {
    return this.#sabotage !== 'apply-repeats-again' && super.isRepeat(seen, mutationId);
  }
  override sync(account: string, request: SyncRequest): SyncResponse {
    this.#calls += 1;
    let { mutations } = request;
    if (this.#sabotage === 'ack-without-applying' && this.#calls % 5 === 0) mutations = mutations.slice(1);
    if (this.#sabotage === 'wall-clock-event-ids') {
      mutations = mutations.map((m) => {
        if (m.entity !== 'progress') return m;
        const isFast = m.op.locator.canonical === 'fast';
        return { ...m, op: { ...m.op, eventId: `${isFast ? 'z' : '0'}${m.op.eventId.slice(1)}` } };
      });
    }
    const response = super.sync(account, { ...request, mutations });
    if (this.#sabotage === 'edits-undo-deletion') {
      for (const { state } of response.changes) if ('deleted' in state) (state as AnnotationState).deleted = false;
    }
    return { ...response, acked: request.mutations.map((m) => m.mutationId) };
  }
}

async function runSeed(seed: number, pool: DownloadPool, sabotage: Sabotage | null): Promise<SeedResult> {
  const random = new Random(seed);
  const violations: Violations = {
    lostAckedMutations: 0, duplicateCommittedMutations: 0, resurrectedHighlights: 0, divergentReplicas: 0,
    crossAccountExposure: 0, brokenPublications: 0, strayFiles: 0, halfAppliedMutations: 0, clockSkewReorderings: 0,
  };
  const details: string[] = [];
  const faults: Record<string, number> = {};
  const count = (name: string) => (faults[name] = (faults[name] ?? 0) + 1);
  const violate = (name: keyof Violations, detail: string) => {
    violations[name] += 1;
    details.push(`seed ${seed}: ${name}: ${detail}`);
  };

  const server = new SabotagedServer(sabotage);
  const prefix = `s${seed}-`;
  const first = new Device(`${prefix}a-`, 0, random);
  const second = new Device(`${prefix}b-`, SKEW_MS, random);
  await first.open(READER, 2);
  await second.open(READER, 1);
  const devices = [first, second];

  const publications = EDITIONS.map((editionId) => {
    const bytes = random.bytes(6_000 + random.int(20_000));
    const record: PublicationRecord = {
      editionId, title: editionId, format: 'epub', size: bytes.byteLength, sha256: bytesToHex(sha256(bytes)),
    };
    return { record, bytes };
  });

  /** Everything a store said was saved, by who said it. */
  const saved = new Map<string, { mutation: Mutation; device: Device }>();
  /** Every change ever made, including any that were erased with a device. */
  const issued = new Set<string>();
  const deleted = new Set<string>();
  let unsentAtWipe = 0;
  /** Messages the network is holding on to. */
  const delayed: Array<() => Promise<void>> = [];

  const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  const deliver = (request: SyncRequest): SyncResponse => wire(server.sync(READER, wire(request)));

  // `Date.now` differs per device for the whole of each step
  const realNow = Date.now;
  const asDevice = async <T>(device: Device, run: () => Promise<T>): Promise<T> => {
    Date.now = () => realNow() + device.clockOffset;
    try {
      return await run();
    } finally {
      Date.now = realNow;
    }
  };

  const note = (device: Device, mutation: Mutation | null) => {
    if (!mutation) return;
    saved.set(mutation.mutationId, { mutation, device });
    issued.add(mutation.mutationId);
    if (mutation.entity === 'annotation' && mutation.op.kind === 'delete') deleted.add(mutation.key);
  };
  const latest = async (store: OfflineStore) => (await store.pendingMutations()).at(-1) ?? null;

  async function syncWithFaults(device: Device): Promise<void> {
    const store = random.pick(device.tabs);
    const request = await store.createSyncRequest();
    switch (random.int(6)) {
      case 0: {
        count('lost-ack');
        deliver(request);
        return;
      }
      case 1: {
        count('lost-request');
        return;
      }
      case 2: {
        count('duplicate-request');
        const [a, b] = [deliver(request), deliver(request)];
        await store.applySyncResponse(a);
        await store.applySyncResponse(b);
        return;
      }
      case 3: {
        count('late-response');
        const response = deliver(request);
        delayed.push(async () => {
          if (store.closed) return;
          if (sabotage === 'old-answers-overwrite-new') for (const change of response.changes) change.seq += 1e6;
          await store.applySyncResponse(response);
        });
        return;
      }
      case 4: {
        count('late-request');
        delayed.push(async () => {
          const response = deliver(request);
          if (!store.closed) await store.applySyncResponse(response);
        });
        return;
      }
      default: {
        count('two-syncs-at-once');
        await Promise.all(device.tabs.map((tab) => tab.sync(async (r) => deliver(r))));
      }
    }
  }

  function randomFault(size: number): DownloadFault {
    switch (random.int(8)) {
      case 0: return { kind: 'crash-writing', afterBytes: random.int(size) };
      case 1: return { kind: 'crash-at', stage: 'verifying' };
      case 2: return { kind: 'crash-at', stage: 'placing' };
      case 3: return { kind: 'crash-at', stage: 'committing' };
      case 4: return { kind: 'quota', afterBytes: random.int(size) };
      case 5: return { kind: 'corrupt', at: random.int(size) };
      case 6: return { kind: 'truncated', atBytes: random.int(size) };
      default: return { kind: 'none' };
    }
  }

  async function downloadWithFaults(device: Device): Promise<void> {
    const { record, bytes } = random.pick(publications);
    const job = (fault: DownloadFault): FaultyDownload => ({
      account: READER, namespace: device.namespace, publication: record, bytes, fault,
      listBeforeVerifying: sabotage === 'list-before-verifying',
    });
    if (random.chance(0.4)) {
      count('two-tab-download');
      const other = randomFault(record.size);
      if (other.kind !== 'none') count(`two-tab-download+${other.kind}`);
      const replies = await Promise.all([pool.run(job({ kind: 'none' })), pool.run(job(other))]);
      if (replies[0]!.type !== 'saved') violate('brokenPublications', `healthy tab got ${JSON.stringify(replies[0])}`);
    } else {
      const fault = randomFault(record.size);
      count(`download-${fault.kind}`);
      const reply = await pool.run(job(fault));
      if (fault.kind === 'none' && reply.type !== 'saved') violate('brokenPublications', JSON.stringify(reply));
    }
    await checkPublications(device);
  }

  /** Whatever is listed can be read, and is exactly the bytes that were published. */
  async function checkPublications(device: Device): Promise<void> {
    for (const listed of await device.store.listPublications()) {
      const file = await getObject(device.store, listed);
      const expected = publications.find((p) => p.record.editionId === listed.editionId)!.record.sha256;
      if (!file || bytesToHex(sha256(new Uint8Array(await file.arrayBuffer()))) !== expected) {
        violate('brokenPublications', `${listed.editionId} is listed but not intact`);
      }
    }
  }

  async function storageFull(device: Device): Promise<void> {
    count('quota-while-saving');
    const before = canonical(await device.store.snapshot());
    const pending = (await device.store.pendingMutations()).length;
    const add = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = () => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    };
    let refused = false;
    try {
      const saving = device.store.recordProgress(random.pick(EDITIONS), { fraction: 0.99, canonical: 'never' });
      if (sabotage === 'outbox-in-second-transaction') {
        await saving.catch(() => {});
        IDBObjectStore.prototype.add = add;
        await device.store.recordProgress('book-a', { fraction: 1, canonical: 'half' });
      }
      await saving;
    } catch {
      refused = true;
    } finally {
      IDBObjectStore.prototype.add = add;
    }
    const after = canonical(await device.store.snapshot());
    if (!refused || after !== before || (await device.store.pendingMutations()).length !== pending) {
      violate('halfAppliedMutations', 'a refused change left something behind');
    }
  }

  async function switchAccount(): Promise<void> {
    count('account-switch');
    first.close();
    const other = await OfflineStore.open({ account: sabotage === 'accounts-share-storage' ? READER : OTHER, namespace: first.namespace, newId: () => random.id() });
    const { record } = random.pick(publications);
    const visible = [
      ...(await other.listPublications()),
      ...Object.keys(await other.snapshot()),
      ...(await other.pendingMutations()),
      ...(await Promise.all(EDITIONS.map((e) => other.listHighlights(e)))).flat(),
      ...(await listFiles(other)),
      ...((await getObject(other, record)) ? ['object readable by hash'] : []),
      ...server.sync(OTHER, { cursor: 0, mutations: [] }).changes,
    ];
    for (const item of visible) violate('crossAccountExposure', JSON.stringify(item));
    // the other reader leaves something behind too, and must not lose the first reader's
    await other.recordProgress('book-a', { fraction: 0.5, canonical: 'other-reader' });
    if (random.chance(0.5)) {
      await other.destroy({ discardUnsynced: true });
      await removeAccountFiles(other);
    } else other.close();
    await first.open(READER, 2);
    if (canonical(await first.store.snapshot()).includes('other-reader')) violate('crossAccountExposure', 'progress crossed over');
  }

  async function signOut(device: Device): Promise<void> {
    count('sign-out');
    const { length } = await device.store.pendingMutations();
    try {
      await device.store.destroy();
      if (length > 0) violate('lostAckedMutations', `signing out dropped ${length} unsent changes`);
      await removeAccountFiles(device.store);
      if ((await listFiles(device.store)).length > 0) violate('strayFiles', 'files left after signing out');
      device.close();
      await device.open(READER, device.tabs.length);
      if (Object.keys(await device.store.snapshot()).length > 0) violate('crossAccountExposure', 'rows left after signing out');
      await restore(device);
    } catch (error) {
      if (!(error instanceof UnsyncedChangesError)) throw error;
      count('sign-out-refused');
      if (length === 0) violate('lostAckedMutations', 'signing out was refused with nothing unsent');
    }
  }

  async function wipe(device: Device): Promise<void> {
    count('wipe-and-restore');
    for (const mutation of await device.store.pendingMutations()) {
      // the browser erased the only copy; nothing can bring these back
      if (server.log(READER).some((m) => m.mutationId === mutation.mutationId)) continue;
      saved.delete(mutation.mutationId);
      unsentAtWipe += 1;
    }
    await device.store.destroy({ discardUnsynced: true });
    await removeAccountFiles(device.store);
    device.close();
    await device.open(READER, device.tabs.length);
    await restore(device);
  }

  async function restore(device: Device): Promise<void> {
    await device.store.sync(async (request) => deliver(request));
    if (canonical(await device.store.snapshot()) !== canonical(server.snapshot(READER))) {
      violate('divergentReplicas', 'a restored device does not match the server');
    }
  }

  /** A choice made after seeing the other device's choice must win, whatever the clocks say. */
  async function laterChoiceWins(): Promise<void> {
    count('clock-skew-48h');
    const editionId = random.pick(EDITIONS);
    await drain();
    const fast = second.store;
    const slow = first.store;
    note(second, await asDevice(second, () => fast.recordProgress(editionId, { fraction: 0.8, canonical: 'fast' }, { kind: 'explicit_resume' })));
    await drain();
    const chosen = `slow-${random.int(1e6)}`;
    note(first, await asDevice(first, () => slow.recordProgress(editionId, { fraction: 0.2, canonical: chosen }, { kind: 'explicit_resume' })));
    await drain();
    for (const store of [fast, slow]) {
      if ((await store.getProgress(editionId))?.resumeLocator.canonical !== chosen) {
        violate('clockSkewReorderings', 'the device with the fast clock overruled a later choice');
      }
    }
  }

  async function concurrentEditAndDelete(): Promise<void> {
    await drain();
    const [id] = (await first.store.listHighlights('book-a')).map((h) => h.id);
    if (!id) return;
    count('concurrent-edit-and-delete');
    note(second, await second.store.editHighlight(id, { body: `kept? ${random.int(1e6)}` }));
    note(first, await first.store.deleteHighlight(id));
    await (random.chance(0.5) ? first : second).store.sync(async (r) => deliver(r));
  }

  async function concurrentBodyEdits(): Promise<void> {
    await drain();
    const target = random.pick(await first.store.listHighlights('book-a').then((all) => (all.length ? all : [null])));
    if (!target) return;
    count('concurrent-body-edits');
    const [a, b] = [`from the first device ${random.int(1e6)}`, `from the second device ${random.int(1e6)}`];
    note(first, await first.store.editHighlight(target.id, { body: a }));
    note(second, await second.store.editHighlight(target.id, { body: b }));
    await drain();
    const merged = (await first.store.listHighlights('book-a')).find((h) => h.id === target.id);
    const kept = [merged?.body, ...(merged?.conflictBodies ?? [])];
    // an empty body has nothing to conflict with, so both must survive whenever one did
    if (target.body !== '' && !(kept.includes(a) && kept.includes(b))) violate('lostAckedMutations', `one of two notes vanished: ${JSON.stringify(kept)}`);
    if (target.body === '' && !(kept.includes(a) && kept.includes(b))) violate('lostAckedMutations', `one of two first notes vanished: ${JSON.stringify(kept)}`);
  }

  async function edit(device: Device): Promise<void> {
    const store = random.pick(device.tabs);
    const editionId = random.pick(EDITIONS);
    const highlights = await store.listHighlights(editionId);
    const choice = random.int(highlights.length ? 7 : 3);
    await asDevice(device, async () => {
      switch (choice) {
        case 0:
        case 1: {
          const fraction = random.next();
          const kind = random.chance(0.15) ? 'restart' : random.chance(0.3) ? 'explicit_resume' : undefined;
          const canonical = `at ${fraction}`;
          const mutation = await store.recordProgress(editionId, { fraction, canonical }, { ...(kind && { kind }), completed: random.chance(0.05) });
          // forwards or backwards, the book reopens where this reader just was
          const reopened = (await store.getProgress(editionId))?.resumeLocator.canonical;
          if (reopened !== canonical) violate('lostAckedMutations', `left ${editionId} ${canonical}, but it reopens ${reopened}`);
          return note(device, mutation);
        }
        case 2: {
          const id = await store.addHighlight(editionId, { anchor: `anchor ${random.int(1e9)}`, quote: 'a passage' });
          const created = (await store.pendingMutations()).find((m) => m.key === id) ?? (await latest(store));
          return note(device, created);
        }
        case 3:
          return note(device, await store.editHighlight(random.pick(highlights).id, { color: random.pick(['amber', 'green', 'blue']) }));
        case 4:
        case 5:
          return note(device, await store.editHighlight(random.pick(highlights).id, { body: `note ${random.int(1e9)}` }));
        default:
          return note(device, await store.deleteHighlight(random.pick(highlights).id));
      }
    });
  }

  /** The network recovers and everyone catches up. */
  async function drain(): Promise<void> {
    while (delayed.length) await delayed.splice(random.int(delayed.length), 1)[0]!();
    // the first device goes again to pick up what the second one just sent
    for (const device of [first, second, first]) await device.store.sync(async (request) => deliver(request));
  }

  // Every story contains each of these once, at a random point; the rest is chance.
  const required: Array<() => Promise<void>> = [
    switchAccount, laterChoiceWins, concurrentBodyEdits, concurrentEditAndDelete,
    () => storageFull(random.pick(devices)),
    () => wipe(random.pick(devices)),
    () => signOut(random.pick(devices)),
  ];
  const at = new Map<number, () => Promise<void>>();
  for (const step of required) {
    let index = 4 + random.int(STEPS - 4);
    while (at.has(index)) index = 4 + ((index - 3) % (STEPS - 4));
    at.set(index, step);
  }
  for (let step = 0; step < STEPS; step += 1) {
    const scheduled = at.get(step);
    const roll = random.next();
    if (scheduled) await scheduled();
    else if (roll < 0.62) await edit(random.pick(devices));
    else if (roll < 0.84) await syncWithFaults(random.pick(devices));
    else if (roll < 0.92) await downloadWithFaults(random.pick(devices));
    else if (delayed.length) await delayed.splice(random.int(delayed.length), 1)[0]!();
  }
  await drain();

  // --- What must be true now ---
  const truth = server.snapshot(READER);
  for (const device of devices) {
    for (const tab of device.tabs) {
      if (canonical(await tab.snapshot()) !== canonical(truth)) violate('divergentReplicas', `${device.namespace} differs from the server`);
      if ((await tab.pendingMutations()).length) violate('divergentReplicas', `${device.namespace} still has unsent changes`);
    }
  }
  const log = server.log(READER);
  const applied = new Map<string, number>();
  for (const { mutationId } of log) applied.set(mutationId, (applied.get(mutationId) ?? 0) + 1);
  for (const id of saved.keys()) if (!applied.has(id)) violate('lostAckedMutations', `${id} never reached the server`);
  for (const [id, times] of applied) {
    if (times > 1) violate('duplicateCommittedMutations', `${id} applied ${times} times`);
    if (!issued.has(id)) violate('duplicateCommittedMutations', `${id} was never made by anyone`);
  }
  // replaying each mutation once must give the same state, or something was applied twice
  const replayed = new Map<string, EntityState>();
  for (const mutation of log) {
    const id = `${mutation.entity}:${mutation.key}`;
    replayed.set(id, applyMutation(replayed.get(id) ?? null, mutation));
  }
  if (canonical(Object.fromEntries(replayed)) !== canonical(truth)) violate('duplicateCommittedMutations', 'replay differs');
  for (const id of deleted) {
    if (!log.some((m) => m.key === id && m.op.kind === 'delete')) continue; // erased with the device
    for (const state of [truth, ...(await Promise.all(devices.map((d) => d.store.snapshot())))]) {
      const annotation = state[`annotation:${id}`] as AnnotationState | undefined;
      if (annotation && !annotation.deleted) violate('resurrectedHighlights', id);
    }
  }
  // the furthest position ever saved in the latest reading is never forgotten
  for (const editionId of EDITIONS) {
    const progress = truth[`progress:${editionId}`] as ProgressState | undefined;
    const ops = log.filter((m) => m.key === editionId).map((m) => m.op as ProgressOp).filter((op) => op.epoch === progress?.epoch);
    const furthest = Math.max(...ops.filter((op, i) => op.kind !== 'restart' || i === 0).map((op) => op.locator.fraction));
    if (progress && progress.furthestLocator.fraction < furthest) violate('lostAckedMutations', `furthest place in ${editionId} went backwards`);
  }
  for (const device of devices) {
    if (sabotage !== 'never-clean-up') {
      // clean-up steps aside while a download holds the lock, and a browser may take
      // a moment to release the lock of a worker that was just terminated
      const giveUpAt = performance.now() + 5_000;
      while (!(await cleanUp(device.store))) {
        count('clean-up-had-to-wait');
        if (performance.now() > giveUpAt) {
          violate('strayFiles', 'a closed tab kept clean-up from ever running');
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    await checkPublications(device);
    const listed = new Set((await device.store.listPublications()).map((p) => `objects/${p.sha256}`));
    for (const file of await listFiles(device.store)) if (!listed.has(file)) violate('strayFiles', file);
  }

  // Not a violation of the contract, but worth knowing about.
  let replacedConflictBodies = 0;
  const bodies = new Map<string, AnnotationState>();
  for (const mutation of log) {
    if (mutation.entity !== 'annotation') continue;
    const before = bodies.get(mutation.key) ?? null;
    const after = applyMutation(before, mutation) as AnnotationState;
    for (const body of before?.conflictBodies ?? [])
      if (body !== after.body && !after.conflictBodies.includes(body)) replacedConflictBodies += 1;
    bodies.set(mutation.key, after);
  }

  for (const device of devices) {
    device.close();
    for (const account of [READER, OTHER]) {
      indexedDB.deleteDatabase(databaseName(account, device.namespace));
    }
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(`${device.namespace}accounts`, { recursive: true }).catch(() => {});
  }
  return {
    seed, violations, details, faults, mutations: log.length, unsentAtWipe, replacedConflictBodies,
    digest: bytesToHex(sha256(new TextEncoder().encode(canonical(truth)))).slice(0, 16),
  };
}

Object.assign(globalThis, {
  SABOTAGES,
  async runSeeds(seeds: number[], sabotage: Sabotage | null = null): Promise<SeedResult[]> {
    const pool = new DownloadPool();
    const results: SeedResult[] = [];
    try {
      for (const seed of seeds) results.push(await runSeed(seed, pool, sabotage));
    } finally {
      pool.close();
    }
    return results;
  },
});
document.body.dataset.ready = 'true';
