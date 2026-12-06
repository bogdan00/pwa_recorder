import type { AppSettings } from '../types/models';

export type SyncJobKind = 'all' | 'project' | 'merged';
export type SyncRequestSource = 'user' | 'mutation' | 'auto';

export interface SyncJob {
  readonly kind: SyncJobKind;
  readonly projectId?: string;
  readonly silent: boolean;
  readonly source: SyncRequestSource;
  readonly overrideSettings?: AppSettings;
}

export interface SyncCoordinatorState {
  readonly active: SyncJob | null;
  readonly pending: SyncJob | null;
  readonly inStudio: boolean;
  readonly completedCount: number;
}

export type SyncCoordinatorAction =
  | { readonly type: 'request'; readonly job: SyncJob }
  | { readonly type: 'complete_active' }
  | { readonly type: 'enter_studio' }
  | { readonly type: 'leave_studio' };

export interface SyncCoordinatorTransition {
  readonly state: SyncCoordinatorState;
  readonly startJob: SyncJob | null;
}

const SOURCE_PRIORITY: Readonly<Record<SyncRequestSource, number>> = {
  auto: 0,
  mutation: 1,
  user: 2,
};

export function createInitialSyncCoordinatorState(
  inStudio = false,
): SyncCoordinatorState {
  return {
    active: null,
    pending: null,
    inStudio,
    completedCount: 0,
  };
}

function isAutoJobCoveredByActive(active: SyncJob, incoming: SyncJob): boolean {
  if (incoming.source !== 'auto') return false;
  if (active.kind === 'all') return true;
  if (
    incoming.kind === 'project' &&
    incoming.projectId &&
    active.projectId === incoming.projectId
  ) {
    return true;
  }
  return false;
}

export function coalesceSyncJobs(existing: SyncJob, incoming: SyncJob): SyncJob {
  const silent = existing.silent && incoming.silent;
  const source: SyncRequestSource =
    SOURCE_PRIORITY[incoming.source] >= SOURCE_PRIORITY[existing.source]
      ? incoming.source
      : existing.source;
  const overrideSettings = incoming.overrideSettings ?? existing.overrideSettings;

  if (existing.kind === 'all' || incoming.kind === 'all') {
    return {
      kind: 'all',
      silent,
      source,
      ...(overrideSettings ? { overrideSettings } : {}),
    };
  }

  if (existing.projectId && existing.projectId === incoming.projectId) {
    const kind: SyncJobKind =
      existing.kind === 'merged' || incoming.kind === 'merged'
        ? 'merged'
        : 'project';
    return {
      kind,
      projectId: existing.projectId,
      silent,
      source,
      ...(overrideSettings ? { overrideSettings } : {}),
    };
  }

  // Two distinct books queued while a sync is active -> escalate to full library sync
  // so neither book's pending changes are dropped.
  return {
    kind: 'all',
    silent,
    source,
    ...(overrideSettings ? { overrideSettings } : {}),
  };
}

/**
 * Pure serialized coalescing sync coordinator reducer (ADR-05 Invariant #10).
 *
 * Guarantees:
 * - Mutual exclusion: at most one Drive sync job runs at a time (`active`).
 * - Zero dropped writes/user taps: any non-auto request arriving while busy
 *   coalesces into `pending` (escalating distinct books to `'all'`).
 * - Non-silent dominance: coalescing a user-visible job with a silent job
 *   always keeps `silent: false`.
 * - Studio non-interference: `'auto'` background jobs never start or promote
 *   while Recording Studio is active (`inStudio === true`).
 */
export function reduceSyncCoordinator(
  state: SyncCoordinatorState,
  action: SyncCoordinatorAction,
): SyncCoordinatorTransition {
  switch (action.type) {
    case 'enter_studio': {
      const nextPending =
        state.pending?.source === 'auto' ? null : state.pending;
      return {
        state: {
          ...state,
          inStudio: true,
          pending: nextPending,
        },
        startJob: null,
      };
    }

    case 'leave_studio': {
      return {
        state: {
          ...state,
          inStudio: false,
        },
        startJob: null,
      };
    }

    case 'request': {
      const { job } = action;
      if (state.inStudio && job.source === 'auto') {
        return { state, startJob: null };
      }

      if (state.active === null) {
        return {
          state: {
            ...state,
            active: job,
          },
          startJob: job,
        };
      }

      if (isAutoJobCoveredByActive(state.active, job)) {
        return { state, startJob: null };
      }

      const nextPending = state.pending
        ? coalesceSyncJobs(state.pending, job)
        : job;

      return {
        state: {
          ...state,
          pending: nextPending,
        },
        startJob: null,
      };
    }

    case 'complete_active': {
      if (state.active === null) {
        return { state, startJob: null };
      }
      const completedCount = state.completedCount + 1;
      const nextJob =
        state.pending && !(state.inStudio && state.pending.source === 'auto')
          ? state.pending
          : null;

      return {
        state: {
          ...state,
          active: nextJob,
          pending: null,
          completedCount,
        },
        startJob: nextJob,
      };
    }
  }
}
