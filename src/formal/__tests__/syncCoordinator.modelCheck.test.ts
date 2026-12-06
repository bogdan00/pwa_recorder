/**
 * Tier 1 Formal Verification: Serialized Coalescing Drive Sync Coordinator
 * Explicit-State BFS Model Check + Automated Positive/Negative Conformance
 * against production `reduceSyncCoordinator` (ADR-05 Invariant #10, ADR-11).
 */

import { describe, expect, it } from 'vitest';
import {
  createInitialSyncCoordinatorState,
  reduceSyncCoordinator,
  type SyncCoordinatorState,
  type SyncJob,
} from '../../drive/syncCoordinator';
import { modelCheck, verifyConformance } from '../core/modelChecker';
import {
  createSyncCoordinatorLts,
  type SyncCoordinatorFormalAction,
  type SyncCoordinatorFormalState,
  type SyncSourceCodeName,
  type SyncTargetCodeName,
} from '../specs/syncCoordinatorSpec';

const BOOK_A = 'book-a';
const BOOK_B = 'book-b';

function jobTarget(job: SyncJob | null): SyncTargetCodeName {
  if (!job) return 'none';
  if (job.kind === 'all') return 'all';
  return job.projectId === BOOK_B ? 'bookB' : 'bookA';
}

function jobSource(job: SyncJob | null): SyncSourceCodeName {
  if (!job) return 'none';
  return job.source;
}

function abstractCoordinatorState(
  s: SyncCoordinatorState,
): SyncCoordinatorFormalState {
  return {
    activeTarget: jobTarget(s.active),
    activeSource: jobSource(s.active),
    activeSilent: s.active ? s.active.silent : true,
    pendingTarget: jobTarget(s.pending),
    pendingSource: jobSource(s.pending),
    pendingSilent: s.pending ? s.pending.silent : true,
    inStudio: s.inStudio,
    completedCount: s.completedCount,
  };
}

function executeAction(
  state: SyncCoordinatorState,
  action: SyncCoordinatorFormalAction,
): SyncCoordinatorState {
  switch (action) {
    case 'enter_studio':
      return reduceSyncCoordinator(state, { type: 'enter_studio' }).state;
    case 'leave_studio':
      return reduceSyncCoordinator(state, { type: 'leave_studio' }).state;
    case 'req_auto_all':
      return reduceSyncCoordinator(state, {
        type: 'request',
        job: { kind: 'all', silent: true, source: 'auto' },
      }).state;
    case 'req_auto_bookA':
      return reduceSyncCoordinator(state, {
        type: 'request',
        job: { kind: 'project', projectId: BOOK_A, silent: true, source: 'auto' },
      }).state;
    case 'req_mutation_bookA':
      return reduceSyncCoordinator(state, {
        type: 'request',
        job: { kind: 'project', projectId: BOOK_A, silent: true, source: 'mutation' },
      }).state;
    case 'req_mutation_bookB':
      return reduceSyncCoordinator(state, {
        type: 'request',
        job: { kind: 'project', projectId: BOOK_B, silent: true, source: 'mutation' },
      }).state;
    case 'req_user_all':
      return reduceSyncCoordinator(state, {
        type: 'request',
        job: { kind: 'all', silent: false, source: 'user' },
      }).state;
    case 'req_user_bookA':
      return reduceSyncCoordinator(state, {
        type: 'request',
        job: { kind: 'project', projectId: BOOK_A, silent: false, source: 'user' },
      }).state;
    case 'complete_active':
      return reduceSyncCoordinator(state, { type: 'complete_active' }).state;
  }
}

describe('Tier 1 Formal Verification: Serialized Coalescing Sync Coordinator (BFS + Conformance)', () => {
  it('exhaustively model-checks all reachable states, 7 safety invariants, and 5 reachability goals', () => {
    const lts = createSyncCoordinatorLts(2);
    const cert = modelCheck(lts);

    expect(cert.statesExplored).toBeGreaterThan(80);
    expect(cert.transitionsExplored).toBeGreaterThan(400);
    expect(cert.reachedGoals).toHaveLength(5);
  });

  it('proves positive + negative conformance of production reduceSyncCoordinator against BFS traces', async () => {
    const lts = createSyncCoordinatorLts(2);
    const cert = modelCheck(lts);

    const report = await verifyConformance<
      SyncCoordinatorFormalState,
      SyncCoordinatorFormalAction,
      { state: SyncCoordinatorState }
    >(lts, cert, {
      createImpl: () => ({
        state: createInitialSyncCoordinatorState(false),
      }),
      execute: (impl, action) => {
        impl.state = executeAction(impl.state, action);
      },
      observe: (impl) => abstractCoordinatorState(impl.state),
      // Probe all non-depth-capped actions as disabled negative guards across every visited state
      // (complete_active is depth-capped by maxCompleted in the finite BFS LTS).
      negativeProbeActions: [
        'enter_studio',
        'leave_studio',
        'req_auto_all',
        'req_auto_bookA',
        'req_mutation_bookA',
        'req_mutation_bookB',
        'req_user_all',
        'req_user_bookA',
      ],
    });

    expect(report.tracesReplayed).toBeGreaterThanOrEqual(5);
    expect(report.enabledStepsVerified).toBeGreaterThan(15);
    expect(report.disabledGuardsVerified).toBeGreaterThan(10);
    expect(report.distinctStatesCovered).toBe(cert.statesExplored);

    // Explicit negative check for complete_active while idle
    const idle = createInitialSyncCoordinatorState(false);
    const afterIdleComplete = reduceSyncCoordinator(idle, {
      type: 'complete_active',
    });
    expect(afterIdleComplete.state).toEqual(idle);
    expect(afterIdleComplete.startJob).toBeNull();
  });
});
