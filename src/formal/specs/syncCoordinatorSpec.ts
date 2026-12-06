/**
 * Formal Specification: Serialized Coalescing Google Drive Sync Coordinator
 * (Single-IR Dual-Backend LTS — ADR-05 Invariant #10, ADR-11)
 *
 * Related CUJs: cuj/CUJ-08-draft-recovery-drive-pwa.md, cuj/CUJ-09-multi-user-sharing.md
 * Related ADR:  adr/ADR-05-client-side-drive-oauth-and-conflict-safe-sync.md
 * Production implementation: src/drive/syncCoordinator.ts, src/hooks/useDriveSync.ts
 *
 * SINGLE SOURCE OF TRUTH (Zero Tier-1 <-> Tier-2 Drift):
 * All 7 safety invariants AND all 9 transition rules are defined ONCE using `exprIr.ts`:
 *   - Tier 1 (BFS Model Checker + Positive/Negative Conformance):
 *       Evaluates `SYNC_COORDINATOR_INVARIANT_IR` and `SYNC_COORDINATOR_TRANSITIONS_IR`
 *       concretely, then replays BFS-harvested traces against production `reduceSyncCoordinator`.
 *   - Tier 2 (Z3 SMT Unbounded Mathematical Induction):
 *       Compiles the EXACT SAME IR ASTs into Z3 SMT expressions via `z3ExprCompiler.ts`,
 *       proving invariants across unbounded `completedCount ∈ ℤ≥0`.
 */

import {
  E,
  evalBool,
  evalInt,
  type BoolExpr,
  type EvalEnv,
  type IntExpr,
} from '../core/exprIr';
import type {
  LabeledTransitionSystem,
  ReachabilityGoal,
  SafetyInvariant,
} from '../core/modelChecker';

export type SyncTargetCodeName = 'none' | 'bookA' | 'bookB' | 'all';
export type SyncSourceCodeName = 'none' | 'auto' | 'mutation' | 'user';

export const SYNC_TARGET_CODE: Readonly<Record<SyncTargetCodeName, number>> = {
  none: 0,
  bookA: 1,
  bookB: 2,
  all: 3,
};

export const SYNC_SOURCE_CODE: Readonly<Record<SyncSourceCodeName, number>> = {
  none: 0,
  auto: 1,
  mutation: 2,
  user: 3,
};

const CODE_TO_TARGET: readonly SyncTargetCodeName[] = [
  'none',
  'bookA',
  'bookB',
  'all',
];

const CODE_TO_SOURCE: readonly SyncSourceCodeName[] = [
  'none',
  'auto',
  'mutation',
  'user',
];

export interface SyncCoordinatorFormalState {
  readonly activeTarget: SyncTargetCodeName;
  readonly activeSource: SyncSourceCodeName;
  readonly activeSilent: boolean;
  readonly pendingTarget: SyncTargetCodeName;
  readonly pendingSource: SyncSourceCodeName;
  readonly pendingSilent: boolean;
  readonly inStudio: boolean;
  readonly completedCount: number;
}

export type SyncCoordinatorFormalAction =
  | 'enter_studio'
  | 'leave_studio'
  | 'req_auto_all'
  | 'req_auto_bookA'
  | 'req_mutation_bookA'
  | 'req_mutation_bookB'
  | 'req_user_all'
  | 'req_user_bookA'
  | 'complete_active';

export const SYNC_COORDINATOR_ACTIONS: readonly SyncCoordinatorFormalAction[] = [
  'enter_studio',
  'leave_studio',
  'req_auto_all',
  'req_auto_bookA',
  'req_mutation_bookA',
  'req_mutation_bookB',
  'req_user_all',
  'req_user_bookA',
  'complete_active',
];

export const SYNC_COORDINATOR_INITIAL_STATE: SyncCoordinatorFormalState = {
  activeTarget: 'none',
  activeSource: 'none',
  activeSilent: true,
  pendingTarget: 'none',
  pendingSource: 'none',
  pendingSilent: true,
  inStudio: false,
  completedCount: 0,
};

export interface SyncCoordinatorIrStateVars {
  readonly activeTarget: IntExpr;
  readonly activeSource: IntExpr;
  readonly activeSilent: BoolExpr;
  readonly pendingTarget: IntExpr;
  readonly pendingSource: IntExpr;
  readonly pendingSilent: BoolExpr;
  readonly inStudio: BoolExpr;
  readonly completedCount: IntExpr;
}

export function syncCoordinatorIrVars(prefix = ''): SyncCoordinatorIrStateVars {
  const p = (name: string) => (prefix ? `${prefix}_${name}` : name);
  return {
    activeTarget: E.intVar(p('activeTarget')),
    activeSource: E.intVar(p('activeSource')),
    activeSilent: E.boolVar(p('activeSilent')),
    pendingTarget: E.intVar(p('pendingTarget')),
    pendingSource: E.intVar(p('pendingSource')),
    pendingSilent: E.boolVar(p('pendingSilent')),
    inStudio: E.boolVar(p('inStudio')),
    completedCount: E.intVar(p('completedCount')),
  };
}

export function syncCoordinatorStateToEnv(
  s: SyncCoordinatorFormalState,
): EvalEnv {
  return {
    ints: {
      activeTarget: SYNC_TARGET_CODE[s.activeTarget],
      activeSource: SYNC_SOURCE_CODE[s.activeSource],
      pendingTarget: SYNC_TARGET_CODE[s.pendingTarget],
      pendingSource: SYNC_SOURCE_CODE[s.pendingSource],
      completedCount: s.completedCount,
    },
    bools: {
      activeSilent: s.activeSilent,
      pendingSilent: s.pendingSilent,
      inStudio: s.inStudio,
    },
  };
}

export interface SyncCoordinatorInvariantIr {
  readonly name: string;
  readonly expr: BoolExpr;
}

const S = syncCoordinatorIrVars();
const TGT_NONE = E.int(SYNC_TARGET_CODE.none);
const TGT_A = E.int(SYNC_TARGET_CODE.bookA);
const TGT_B = E.int(SYNC_TARGET_CODE.bookB);
const TGT_ALL = E.int(SYNC_TARGET_CODE.all);

const SRC_NONE = E.int(SYNC_SOURCE_CODE.none);
const SRC_AUTO = E.int(SYNC_SOURCE_CODE.auto);
const SRC_MUT = E.int(SYNC_SOURCE_CODE.mutation);
const SRC_USER = E.int(SYNC_SOURCE_CODE.user);

const HAS_ACTIVE = E.gt(S.activeTarget, TGT_NONE);
const HAS_PENDING = E.gt(S.pendingTarget, TGT_NONE);

export const SYNC_COORDINATOR_INVARIANT_IR: readonly SyncCoordinatorInvariantIr[] = [
  {
    name: 'valid_enums',
    expr: E.and(
      E.ge(S.activeTarget, TGT_NONE),
      E.le(S.activeTarget, TGT_ALL),
      E.ge(S.pendingTarget, TGT_NONE),
      E.le(S.pendingTarget, TGT_ALL),
      E.ge(S.activeSource, SRC_NONE),
      E.le(S.activeSource, SRC_USER),
      E.ge(S.pendingSource, SRC_NONE),
      E.le(S.pendingSource, SRC_USER),
    ),
  },
  {
    name: 'non_negative_completed_count',
    expr: E.ge(S.completedCount, E.int(0)),
  },
  {
    name: 'active_presence_matches_source',
    expr: E.boolEq(HAS_ACTIVE, E.gt(S.activeSource, SRC_NONE)),
  },
  {
    name: 'pending_presence_matches_source',
    expr: E.boolEq(HAS_PENDING, E.gt(S.pendingSource, SRC_NONE)),
  },
  {
    name: 'idle_never_holds_pending_job',
    expr: E.implies(E.not(HAS_ACTIVE), E.not(HAS_PENDING)),
  },
  {
    name: 'studio_never_holds_pending_auto_job',
    expr: E.implies(S.inStudio, E.not(E.eq(S.pendingSource, SRC_AUTO))),
  },
  {
    name: 'user_source_is_always_non_silent',
    expr: E.and(
      E.implies(E.eq(S.activeSource, SRC_USER), E.not(S.activeSilent)),
      E.implies(E.eq(S.pendingSource, SRC_USER), E.not(S.pendingSilent)),
    ),
  },
];

export interface SyncCoordinatorTransitionIr {
  readonly action: SyncCoordinatorFormalAction;
  readonly guard: BoolExpr;
  readonly next: {
    readonly activeTarget?: IntExpr;
    readonly activeSource?: IntExpr;
    readonly activeSilent?: BoolExpr;
    readonly pendingTarget?: IntExpr;
    readonly pendingSource?: IntExpr;
    readonly pendingSilent?: BoolExpr;
    readonly inStudio?: BoolExpr;
    readonly completedCount?: IntExpr;
  };
}

function coalesceTargetIr(existing: IntExpr, incoming: IntExpr): IntExpr {
  return E.iteInt(
    E.eq(existing, TGT_NONE),
    incoming,
    E.iteInt(
      E.or(E.eq(existing, TGT_ALL), E.eq(incoming, TGT_ALL)),
      TGT_ALL,
      E.iteInt(E.eq(existing, incoming), existing, TGT_ALL),
    ),
  );
}

function coalesceSourceIr(existing: IntExpr, incoming: IntExpr): IntExpr {
  return E.iteInt(E.ge(incoming, existing), incoming, existing);
}

function coalesceSilentIr(
  hasPending: BoolExpr,
  existingSilent: BoolExpr,
  incomingSilent: BoolExpr,
): BoolExpr {
  return E.iteBool(
    hasPending,
    E.and(existingSilent, incomingSilent),
    incomingSilent,
  );
}

function buildRequestTransition(
  action: SyncCoordinatorFormalAction,
  incomingTarget: IntExpr,
  incomingSource: IntExpr,
  incomingSilent: BoolExpr,
  isAuto: boolean,
): SyncCoordinatorTransitionIr {
  const autoBlocked = isAuto ? S.inStudio : E.bool(false);
  const autoCovered = isAuto
    ? E.and(
        HAS_ACTIVE,
        E.or(
          E.eq(S.activeTarget, TGT_ALL),
          E.eq(S.activeTarget, incomingTarget),
        ),
      )
    : E.bool(false);
  const ignored = E.or(autoBlocked, autoCovered);
  const startsImmediately = E.and(E.not(ignored), E.not(HAS_ACTIVE));
  const enqueuesPending = E.and(E.not(ignored), HAS_ACTIVE);

  return {
    action,
    guard: E.bool(true),
    next: {
      activeTarget: E.iteInt(startsImmediately, incomingTarget, S.activeTarget),
      activeSource: E.iteInt(startsImmediately, incomingSource, S.activeSource),
      activeSilent: E.iteBool(startsImmediately, incomingSilent, S.activeSilent),
      pendingTarget: E.iteInt(
        enqueuesPending,
        coalesceTargetIr(S.pendingTarget, incomingTarget),
        S.pendingTarget,
      ),
      pendingSource: E.iteInt(
        enqueuesPending,
        coalesceSourceIr(S.pendingSource, incomingSource),
        S.pendingSource,
      ),
      pendingSilent: E.iteBool(
        enqueuesPending,
        coalesceSilentIr(HAS_PENDING, S.pendingSilent, incomingSilent),
        S.pendingSilent,
      ),
    },
  };
}

const PROMOTE_PENDING = E.and(
  HAS_PENDING,
  E.not(E.and(S.inStudio, E.eq(S.pendingSource, SRC_AUTO))),
);

export const SYNC_COORDINATOR_TRANSITIONS_IR: readonly SyncCoordinatorTransitionIr[] = [
  {
    action: 'enter_studio',
    guard: E.not(S.inStudio),
    next: {
      inStudio: E.bool(true),
      pendingTarget: E.iteInt(
        E.eq(S.pendingSource, SRC_AUTO),
        TGT_NONE,
        S.pendingTarget,
      ),
      pendingSource: E.iteInt(
        E.eq(S.pendingSource, SRC_AUTO),
        SRC_NONE,
        S.pendingSource,
      ),
      pendingSilent: E.iteBool(
        E.eq(S.pendingSource, SRC_AUTO),
        E.bool(true),
        S.pendingSilent,
      ),
    },
  },
  {
    action: 'leave_studio',
    guard: S.inStudio,
    next: {
      inStudio: E.bool(false),
    },
  },
  buildRequestTransition('req_auto_all', TGT_ALL, SRC_AUTO, E.bool(true), true),
  buildRequestTransition('req_auto_bookA', TGT_A, SRC_AUTO, E.bool(true), true),
  buildRequestTransition('req_mutation_bookA', TGT_A, SRC_MUT, E.bool(true), false),
  buildRequestTransition('req_mutation_bookB', TGT_B, SRC_MUT, E.bool(true), false),
  buildRequestTransition('req_user_all', TGT_ALL, SRC_USER, E.bool(false), false),
  buildRequestTransition('req_user_bookA', TGT_A, SRC_USER, E.bool(false), false),
  {
    action: 'complete_active',
    guard: HAS_ACTIVE,
    next: {
      activeTarget: E.iteInt(PROMOTE_PENDING, S.pendingTarget, TGT_NONE),
      activeSource: E.iteInt(PROMOTE_PENDING, S.pendingSource, SRC_NONE),
      activeSilent: E.iteBool(PROMOTE_PENDING, S.pendingSilent, E.bool(true)),
      pendingTarget: TGT_NONE,
      pendingSource: SRC_NONE,
      pendingSilent: E.bool(true),
      completedCount: E.add(S.completedCount, E.int(1)),
    },
  },
];

const TRANSITION_BY_ACTION = new Map<
  SyncCoordinatorFormalAction,
  SyncCoordinatorTransitionIr
>(SYNC_COORDINATOR_TRANSITIONS_IR.map((t) => [t.action, t]));

export function stepSyncCoordinatorIr(
  s: SyncCoordinatorFormalState,
  action: SyncCoordinatorFormalAction,
  maxCompletedForBfs?: number,
): SyncCoordinatorFormalState | null {
  const tr = TRANSITION_BY_ACTION.get(action);
  if (!tr) return null;
  const env = syncCoordinatorStateToEnv(s);
  if (!evalBool(tr.guard, env)) return null;

  const nextCompleted = tr.next.completedCount
    ? evalInt(tr.next.completedCount, env)
    : s.completedCount;
  if (
    maxCompletedForBfs !== undefined &&
    nextCompleted > maxCompletedForBfs
  ) {
    return null;
  }

  const nextActiveTargetCode = tr.next.activeTarget
    ? evalInt(tr.next.activeTarget, env)
    : SYNC_TARGET_CODE[s.activeTarget];
  const nextActiveSourceCode = tr.next.activeSource
    ? evalInt(tr.next.activeSource, env)
    : SYNC_SOURCE_CODE[s.activeSource];
  const nextPendingTargetCode = tr.next.pendingTarget
    ? evalInt(tr.next.pendingTarget, env)
    : SYNC_TARGET_CODE[s.pendingTarget];
  const nextPendingSourceCode = tr.next.pendingSource
    ? evalInt(tr.next.pendingSource, env)
    : SYNC_SOURCE_CODE[s.pendingSource];

  return {
    activeTarget: CODE_TO_TARGET[nextActiveTargetCode] ?? 'none',
    activeSource: CODE_TO_SOURCE[nextActiveSourceCode] ?? 'none',
    activeSilent: tr.next.activeSilent
      ? evalBool(tr.next.activeSilent, env)
      : s.activeSilent,
    pendingTarget: CODE_TO_TARGET[nextPendingTargetCode] ?? 'none',
    pendingSource: CODE_TO_SOURCE[nextPendingSourceCode] ?? 'none',
    pendingSilent: tr.next.pendingSilent
      ? evalBool(tr.next.pendingSilent, env)
      : s.pendingSilent,
    inStudio: tr.next.inStudio ? evalBool(tr.next.inStudio, env) : s.inStudio,
    completedCount: nextCompleted,
  };
}

export function createSyncCoordinatorLts(
  maxCompleted = 2,
): LabeledTransitionSystem<
  SyncCoordinatorFormalState,
  SyncCoordinatorFormalAction
> {
  const invariants: SafetyInvariant<SyncCoordinatorFormalState>[] =
    SYNC_COORDINATOR_INVARIANT_IR.map((inv) => ({
      name: inv.name,
      check: (s) => evalBool(inv.expr, syncCoordinatorStateToEnv(s)),
    }));

  const goals: ReachabilityGoal<SyncCoordinatorFormalState>[] = [
    {
      name: 'coalesced_distinct_books_escalate_to_all',
      check: (s) => s.activeTarget !== 'none' && s.pendingTarget === 'all',
    },
    {
      name: 'non_silent_user_dominates_pending_queue',
      check: (s) =>
        s.activeSilent && s.pendingTarget !== 'none' && !s.pendingSilent,
    },
    {
      name: 'pending_promoted_to_active_after_completion',
      check: (s) => s.completedCount >= 1 && s.activeTarget !== 'none',
    },
    {
      name: 'studio_blocks_auto_while_preserving_mutations',
      check: (s) => s.inStudio && s.pendingSource === 'mutation',
    },
    {
      name: 'drains_cleanly_back_to_idle',
      check: (s) =>
        s.completedCount >= 2 &&
        s.activeTarget === 'none' &&
        s.pendingTarget === 'none',
    },
  ];

  return {
    name: 'SyncCoordinatorLTS',
    initialStates: [SYNC_COORDINATOR_INITIAL_STATE],
    serialize: (s) =>
      `${s.activeTarget}|${s.activeSource}|${s.activeSilent ? 1 : 0}|${s.pendingTarget}|${s.pendingSource}|${s.pendingSilent ? 1 : 0}|${s.inStudio ? 1 : 0}|${s.completedCount}`,
    actions: SYNC_COORDINATOR_ACTIONS,
    step: (s, a) => stepSyncCoordinatorIr(s, a, maxCompleted),
    invariants,
    reachabilityGoals: goals,
  };
}
