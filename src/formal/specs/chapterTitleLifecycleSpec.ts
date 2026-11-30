/**
 * Formal Specification: Save Recording Dialog On-Device Chapter Title Lifecycle
 * (Single-IR Dual-Backend LTS — ADR-11, ADR-14)
 *
 * Related CUJ: cuj/CUJ-15-on-device-chapter-title.md
 * Related ADR: adr/ADR-14-on-device-chapter-title-intelligence.md
 * Production implementation: src/ai/chapterTitleController.ts, src/components/SaveRecordingSheet.tsx
 *
 * SINGLE SOURCE OF TRUTH (Zero Tier-1 ↔ Tier-2 Drift):
 * All safety invariants AND transition rules are defined ONCE using `exprIr.ts`:
 *   - Tier 1 (BFS Model Checker + Positive/Negative Conformance):
 *       Evaluates `CHAPTER_TITLE_INVARIANT_IR` and `CHAPTER_TITLE_TRANSITIONS_IR` concretely,
 *       then replays BFS-harvested traces against production `reduceChapterTitleDialogState`.
 *   - Tier 2 (Z3 SMT Unbounded Mathematical Induction):
 *       Compiles the EXACT SAME IR ASTs into Z3 SMT expressions via `z3ExprCompiler.ts`,
 *       proving invariants across unbounded `requestEpoch ∈ ℤ≥0` and arbitrary history length.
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

export type NameSourceKind = 'default' | 'user' | 'ai';

export const NAME_SOURCE_CODE: Readonly<Record<NameSourceKind, number>> = {
  default: 0,
  user: 1,
  ai: 2,
};

const CODE_TO_NAME_SOURCE: readonly NameSourceKind[] = ['default', 'user', 'ai'];

export interface ChapterTitleFormalState {
  readonly open: boolean;
  readonly isSaving: boolean;
  readonly userEdited: boolean;
  readonly nameSource: NameSourceKind;
  readonly aiActive: boolean;
  readonly hasPendingSuggestion: boolean;
  readonly requestEpoch: number;
  readonly inFlightEpoch: number;
}

export type ChapterTitleFormalAction =
  | 'open_idle'
  | 'open_auto'
  | 'trigger_detect'
  | 'user_edit'
  | 'ai_result_current'
  | 'ai_result_stale'
  | 'ai_error_current'
  | 'apply_suggestion'
  | 'revert_to_default'
  | 'begin_save'
  | 'save_failed'
  | 'close';

export const CHAPTER_TITLE_ACTIONS: readonly ChapterTitleFormalAction[] = [
  'open_idle',
  'open_auto',
  'trigger_detect',
  'user_edit',
  'ai_result_current',
  'ai_result_stale',
  'ai_error_current',
  'apply_suggestion',
  'revert_to_default',
  'begin_save',
  'save_failed',
  'close',
];

export const CHAPTER_TITLE_INITIAL_STATE: ChapterTitleFormalState = {
  open: false,
  isSaving: false,
  userEdited: false,
  nameSource: 'default',
  aiActive: false,
  hasPendingSuggestion: false,
  requestEpoch: 0,
  inFlightEpoch: 0,
};

export interface ChapterTitleIrStateVars {
  readonly open: BoolExpr;
  readonly isSaving: BoolExpr;
  readonly userEdited: BoolExpr;
  readonly nameSource: IntExpr;
  readonly aiActive: BoolExpr;
  readonly hasPendingSuggestion: BoolExpr;
  readonly requestEpoch: IntExpr;
  readonly inFlightEpoch: IntExpr;
}

export function chapterTitleIrVars(prefix = ''): ChapterTitleIrStateVars {
  const p = (name: string) => (prefix ? `${prefix}_${name}` : name);
  return {
    open: E.boolVar(p('open')),
    isSaving: E.boolVar(p('isSaving')),
    userEdited: E.boolVar(p('userEdited')),
    nameSource: E.intVar(p('nameSource')),
    aiActive: E.boolVar(p('aiActive')),
    hasPendingSuggestion: E.boolVar(p('hasPendingSuggestion')),
    requestEpoch: E.intVar(p('requestEpoch')),
    inFlightEpoch: E.intVar(p('inFlightEpoch')),
  };
}

export function chapterTitleStateToEnv(s: ChapterTitleFormalState): EvalEnv {
  return {
    ints: {
      nameSource: NAME_SOURCE_CODE[s.nameSource],
      requestEpoch: s.requestEpoch,
      inFlightEpoch: s.inFlightEpoch,
    },
    bools: {
      open: s.open,
      isSaving: s.isSaving,
      userEdited: s.userEdited,
      aiActive: s.aiActive,
      hasPendingSuggestion: s.hasPendingSuggestion,
    },
  };
}

export interface ChapterTitleInvariantIr {
  readonly name: string;
  readonly expr: BoolExpr;
}

const S = chapterTitleIrVars();
const SRC_DEFAULT = E.int(NAME_SOURCE_CODE.default);
const SRC_USER = E.int(NAME_SOURCE_CODE.user);
const SRC_AI = E.int(NAME_SOURCE_CODE.ai);

/**
 * The 8 Safety Invariants (□ Inv) defined ONCE as Expression IR ASTs.
 */
export const CHAPTER_TITLE_INVARIANT_IR: readonly ChapterTitleInvariantIr[] = [
  {
    name: 'valid_name_source_enum',
    expr: E.and(E.ge(S.nameSource, SRC_DEFAULT), E.le(S.nameSource, SRC_AI)),
  },
  {
    name: 'non_negative_epochs',
    expr: E.and(E.ge(S.requestEpoch, E.int(0)), E.ge(S.inFlightEpoch, E.int(0))),
  },
  {
    name: 'closed_has_no_active_save_or_ai',
    expr: E.implies(
      E.not(S.open),
      E.and(
        E.not(S.isSaving),
        E.not(S.aiActive),
        E.not(S.hasPendingSuggestion),
      ),
    ),
  },
  {
    name: 'saving_cancels_in_flight_ai',
    expr: E.implies(S.isSaving, E.not(S.aiActive)),
  },
  {
    name: 'in_flight_epoch_matches_request_epoch',
    expr: E.implies(
      S.aiActive,
      E.and(
        S.open,
        E.not(S.isSaving),
        E.eq(S.inFlightEpoch, S.requestEpoch),
        E.gt(S.requestEpoch, E.int(0)),
      ),
    ),
  },
  {
    name: 'inactive_ai_clears_in_flight_epoch',
    expr: E.implies(E.not(S.aiActive), E.eq(S.inFlightEpoch, E.int(0))),
  },
  {
    name: 'pending_suggestion_only_after_user_edit',
    expr: E.implies(
      S.hasPendingSuggestion,
      E.and(S.open, S.userEdited, E.not(S.aiActive)),
    ),
  },
  {
    name: 'user_name_never_exists_without_user_edited',
    expr: E.implies(E.eq(S.nameSource, SRC_USER), S.userEdited),
  },
];

export interface ChapterTitleTransitionIr {
  readonly action: ChapterTitleFormalAction;
  readonly guard: BoolExpr;
  readonly next: {
    readonly open?: BoolExpr;
    readonly isSaving?: BoolExpr;
    readonly userEdited?: BoolExpr;
    readonly nameSource?: IntExpr;
    readonly aiActive?: BoolExpr;
    readonly hasPendingSuggestion?: BoolExpr;
    readonly requestEpoch?: IntExpr;
    readonly inFlightEpoch?: IntExpr;
  };
}

const NEXT_EPOCH = E.add(S.requestEpoch, E.int(1));

export const CHAPTER_TITLE_TRANSITIONS_IR: readonly ChapterTitleTransitionIr[] = [
  {
    action: 'open_idle',
    guard: E.not(S.open),
    next: {
      open: E.bool(true),
      isSaving: E.bool(false),
      userEdited: E.bool(false),
      nameSource: SRC_DEFAULT,
      aiActive: E.bool(false),
      hasPendingSuggestion: E.bool(false),
      requestEpoch: NEXT_EPOCH,
      inFlightEpoch: E.int(0),
    },
  },
  {
    action: 'open_auto',
    guard: E.not(S.open),
    next: {
      open: E.bool(true),
      isSaving: E.bool(false),
      userEdited: E.bool(false),
      nameSource: SRC_DEFAULT,
      aiActive: E.bool(true),
      hasPendingSuggestion: E.bool(false),
      requestEpoch: NEXT_EPOCH,
      inFlightEpoch: NEXT_EPOCH,
    },
  },
  {
    action: 'trigger_detect',
    guard: E.and(S.open, E.not(S.isSaving)),
    next: {
      aiActive: E.bool(true),
      hasPendingSuggestion: E.bool(false),
      requestEpoch: NEXT_EPOCH,
      inFlightEpoch: NEXT_EPOCH,
    },
  },
  {
    action: 'user_edit',
    guard: E.and(S.open, E.not(S.isSaving)),
    next: {
      userEdited: E.bool(true),
      nameSource: SRC_USER,
    },
  },
  {
    action: 'ai_result_current',
    guard: E.and(
      S.open,
      E.not(S.isSaving),
      S.aiActive,
      E.eq(S.inFlightEpoch, S.requestEpoch),
    ),
    next: {
      // Non-clobbering user precedence: if userEdited is true, keep nameSource
      // untouched and surface a non-destructive pendingSuggestion instead.
      nameSource: E.iteInt(S.userEdited, S.nameSource, SRC_AI),
      aiActive: E.bool(false),
      hasPendingSuggestion: S.userEdited,
      inFlightEpoch: E.int(0),
    },
  },
  {
    action: 'ai_result_stale',
    // Represents a late response from an older requestEpoch (epoch < requestEpoch)
    // arriving in any state: MUST be a complete no-op!
    guard: E.gt(S.requestEpoch, E.int(0)),
    next: {},
  },
  {
    action: 'ai_error_current',
    guard: E.and(
      S.open,
      E.not(S.isSaving),
      S.aiActive,
      E.eq(S.inFlightEpoch, S.requestEpoch),
    ),
    next: {
      aiActive: E.bool(false),
      hasPendingSuggestion: E.bool(false),
      inFlightEpoch: E.int(0),
    },
  },
  {
    action: 'apply_suggestion',
    guard: E.and(S.open, E.not(S.isSaving), S.hasPendingSuggestion),
    next: {
      nameSource: SRC_AI,
      hasPendingSuggestion: E.bool(false),
    },
  },
  {
    action: 'revert_to_default',
    guard: E.and(S.open, E.not(S.isSaving), E.not(S.aiActive)),
    next: {
      nameSource: SRC_DEFAULT,
      userEdited: E.bool(false),
      hasPendingSuggestion: E.bool(false),
    },
  },
  {
    action: 'begin_save',
    guard: E.and(S.open, E.not(S.isSaving)),
    next: {
      isSaving: E.bool(true),
      aiActive: E.bool(false),
      requestEpoch: NEXT_EPOCH,
      inFlightEpoch: E.int(0),
    },
  },
  {
    action: 'save_failed',
    guard: E.and(S.open, S.isSaving),
    next: {
      isSaving: E.bool(false),
    },
  },
  {
    action: 'close',
    guard: E.and(S.open, E.not(S.isSaving)),
    next: {
      open: E.bool(false),
      aiActive: E.bool(false),
      hasPendingSuggestion: E.bool(false),
      requestEpoch: NEXT_EPOCH,
      inFlightEpoch: E.int(0),
    },
  },
];

const TRANSITION_BY_ACTION = new Map<
  ChapterTitleFormalAction,
  ChapterTitleTransitionIr
>(CHAPTER_TITLE_TRANSITIONS_IR.map((t) => [t.action, t]));

export function stepChapterTitleIr(
  s: ChapterTitleFormalState,
  action: ChapterTitleFormalAction,
  maxEpochForBfs?: number,
): ChapterTitleFormalState | null {
  const tr = TRANSITION_BY_ACTION.get(action);
  if (!tr) return null;
  const env = chapterTitleStateToEnv(s);
  if (!evalBool(tr.guard, env)) return null;

  const nextEpoch = tr.next.requestEpoch
    ? evalInt(tr.next.requestEpoch, env)
    : s.requestEpoch;
  if (maxEpochForBfs !== undefined && nextEpoch > maxEpochForBfs) {
    return null;
  }

  const nextNameSourceCode = tr.next.nameSource
    ? evalInt(tr.next.nameSource, env)
    : NAME_SOURCE_CODE[s.nameSource];

  return {
    open: tr.next.open ? evalBool(tr.next.open, env) : s.open,
    isSaving: tr.next.isSaving ? evalBool(tr.next.isSaving, env) : s.isSaving,
    userEdited: tr.next.userEdited
      ? evalBool(tr.next.userEdited, env)
      : s.userEdited,
    nameSource: CODE_TO_NAME_SOURCE[nextNameSourceCode] ?? 'default',
    aiActive: tr.next.aiActive ? evalBool(tr.next.aiActive, env) : s.aiActive,
    hasPendingSuggestion: tr.next.hasPendingSuggestion
      ? evalBool(tr.next.hasPendingSuggestion, env)
      : s.hasPendingSuggestion,
    requestEpoch: nextEpoch,
    inFlightEpoch: tr.next.inFlightEpoch
      ? evalInt(tr.next.inFlightEpoch, env)
      : s.inFlightEpoch,
  };
}

export function createChapterTitleLifecycleLts(
  maxEpoch = 4,
): LabeledTransitionSystem<ChapterTitleFormalState, ChapterTitleFormalAction> {
  const invariants: SafetyInvariant<ChapterTitleFormalState>[] =
    CHAPTER_TITLE_INVARIANT_IR.map((inv) => ({
      name: inv.name,
      check: (state) => evalBool(inv.expr, chapterTitleStateToEnv(state)),
    }));

  const reachabilityGoals: ReachabilityGoal<ChapterTitleFormalState>[] = [
    {
      name: 'reach_auto_applied_title',
      check: (s) => s.open && !s.userEdited && s.nameSource === 'ai' && !s.aiActive,
    },
    {
      name: 'reach_non_clobbering_suggestion',
      check: (s) =>
        s.open &&
        s.userEdited &&
        s.nameSource === 'user' &&
        s.hasPendingSuggestion &&
        !s.aiActive,
    },
    {
      name: 'reach_applied_suggestion_after_user_edit',
      check: (s) =>
        s.open &&
        s.userEdited &&
        s.nameSource === 'ai' &&
        !s.hasPendingSuggestion,
    },
    {
      name: 'reach_saving_cancels_ai',
      check: (s) => s.open && s.isSaving && !s.aiActive,
    },
    {
      name: 'reach_close_and_reopen',
      check: (s) => !s.open && s.requestEpoch >= 2,
    },
  ];

  return {
    name: 'ChapterTitleDialogLifecycle',
    initialStates: [CHAPTER_TITLE_INITIAL_STATE],
    actions: CHAPTER_TITLE_ACTIONS,
    serialize: (s) =>
      `${Number(s.open)}|${Number(s.isSaving)}|${Number(s.userEdited)}|${s.nameSource}|${Number(s.aiActive)}|${Number(s.hasPendingSuggestion)}|${s.requestEpoch}|${s.inFlightEpoch}`,
    step: (s, a) => {
      const next = stepChapterTitleIr(s, a, maxEpoch);
      return next ? [next] : null;
    },
    invariants,
    reachabilityGoals,
    maxStates: 25_000,
  };
}
