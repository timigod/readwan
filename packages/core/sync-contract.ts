export interface ProgressLocator {
  /** Normalized comparable progress in [0, 1] for deterministic monotonic comparisons. */
  fraction: number;
  /** Format-specific canonical locator string (e.g. page/rect, chapter+offset, spine+CFI). */
  canonical: string;
}

export interface ProgressState {
  epoch: number;
  resumeLocator: ProgressLocator;
  resumeEventId: string;
  resumeExplicit: boolean;
  furthestLocator: ProgressLocator;
  completed: boolean;
}

export interface ProgressOp {
  eventId: string;
  epoch: number;
  kind: 'passive' | 'explicit_resume' | 'restart';
  locator: ProgressLocator;
  completed?: boolean;
}

export interface AnnotationState {
  id: string;
  anchor: string;
  quote: string;
  color: string;
  body: string;
  /** The last of `conflictBodies`, for clients that know only one. */
  conflictBody: string | null;
  /** Texts other devices wrote at the same time, oldest first, until someone settles them. */
  conflictBodies: string[];
  revision: number;
  deleted: boolean;
}

export type AnnotationOp =
  | {
      kind: 'upsert';
      id: string;
      baseRevision: number;
      anchor: string;
      quote: string;
      color?: string;
      body?: string;
      /** The reader saw every text and this one is the answer. */
      resolveConflicts?: boolean;
    }
  | {
      kind: 'delete';
      id: string;
      baseRevision: number;
    };

/** Unsettled texts of a note, including one saved before notes could hold more than one. */
export function conflictsOf(
  state: Pick<AnnotationState, 'conflictBody'> & { conflictBodies?: string[] },
): string[] {
  return state.conflictBodies ?? (state.conflictBody === null ? [] : [state.conflictBody]);
}

function clampFraction(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function normalizeLocator(locator: ProgressLocator): ProgressLocator {
  return { fraction: clampFraction(locator.fraction), canonical: locator.canonical };
}

function isFurther(candidate: ProgressLocator, existing: ProgressLocator): boolean {
  return (
    candidate.fraction > existing.fraction ||
    (candidate.fraction === existing.fraction && candidate.canonical > existing.canonical)
  );
}

export function applyProgressOp(current: ProgressState | null, rawOp: ProgressOp): ProgressState {
  const locator = normalizeLocator(rawOp.locator);
  const opCompleted = rawOp.completed === true;

  if (current === null || rawOp.epoch > current.epoch) {
    return {
      epoch: rawOp.epoch,
      resumeLocator: locator,
      resumeEventId: rawOp.eventId,
      resumeExplicit: rawOp.kind === 'explicit_resume',
      furthestLocator: locator,
      completed: opCompleted,
    };
  }

  // Older reading epochs or same-epoch restarts cannot roll back or re-complete a session.
  if (rawOp.epoch < current.epoch || rawOp.kind === 'restart') {
    return current;
  }

  const nextFurthest = isFurther(locator, current.furthestLocator) ? locator : current.furthestLocator;
  const nextCompleted = current.completed || opCompleted;

  if (rawOp.kind === 'explicit_resume') {
    const wins = !current.resumeExplicit || rawOp.eventId > current.resumeEventId;
    return {
      epoch: current.epoch,
      resumeLocator: wins ? locator : current.resumeLocator,
      resumeEventId: wins ? rawOp.eventId : current.resumeEventId,
      resumeExplicit: true,
      furthestLocator: nextFurthest,
      completed: nextCompleted,
    };
  }

  // Passive update: cannot override an explicit resume choice in the same epoch.
  if (current.resumeExplicit) {
    return {
      ...current,
      furthestLocator: nextFurthest,
      completed: nextCompleted,
    };
  }

  // Concurrent passive updates pick furthest position, with strict eventId tie-break.
  const passiveWins =
    locator.fraction > current.resumeLocator.fraction ||
    (locator.fraction === current.resumeLocator.fraction && rawOp.eventId > current.resumeEventId);

  return {
    epoch: current.epoch,
    resumeLocator: passiveWins ? locator : current.resumeLocator,
    resumeEventId: passiveWins ? rawOp.eventId : current.resumeEventId,
    resumeExplicit: false,
    furthestLocator: nextFurthest,
    completed: nextCompleted,
  };
}

export function applyAnnotationOp(current: AnnotationState | null, op: AnnotationOp): AnnotationState {
  if (op.kind === 'delete') {
    if (current === null) {
      return {
        id: op.id,
        anchor: '',
        quote: '',
        color: '',
        body: '',
        conflictBody: null,
        conflictBodies: [],
        revision: op.baseRevision + 1,
        deleted: true,
      };
    }
    if (current.deleted) {
      return current;
    }
    return {
      ...current,
      revision: Math.max(current.revision, op.baseRevision) + 1,
      deleted: true,
    };
  }

  if (current === null) {
    return {
      id: op.id,
      anchor: op.anchor,
      quote: op.quote,
      color: op.color ?? 'amber',
      body: op.body ?? '',
      conflictBody: null,
      conflictBodies: [],
      revision: op.baseRevision + 1,
      deleted: false,
    };
  }

  // Deletion wins permanently over stale edits; restoring must allocate a new UUID.
  if (current.deleted) {
    return current;
  }

  const nextColor = op.color !== undefined ? op.color : current.color;
  const isConcurrent = op.baseRevision < current.revision;

  let nextBody = current.body;
  let nextConflicts = conflictsOf(current);

  if (op.body !== undefined && op.body !== current.body) {
    const { body } = op;
    const others = nextConflicts.filter((kept) => kept !== body);
    // Devices wrote at once: keep every text and let the person choose.
    if (isConcurrent && current.body !== '') {
      if (others.length === nextConflicts.length) nextConflicts = [...nextConflicts, body];
    } else {
      nextBody = body;
      nextConflicts = others;
    }
  }
  // An answer given before the latest text arrived has not seen everything.
  if (op.resolveConflicts === true && !isConcurrent) nextConflicts = [];

  return {
    id: current.id,
    anchor: current.anchor,
    quote: current.quote,
    color: nextColor,
    body: nextBody,
    conflictBody: nextConflicts.at(-1) ?? null,
    conflictBodies: nextConflicts,
    revision: Math.max(current.revision, op.baseRevision) + 1,
    deleted: false,
  };
}
