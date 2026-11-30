/**
 * Tier 2 Formal Verification (Z3 SMT): Unbounded Mathematical Induction for
 * Save Recording Dialog On-Device Chapter Title Lifecycle (ADR-11, ADR-14).
 *
 * SINGLE-IR ZERO-DRIFT ARCHITECTURE:
 * Compiles `CHAPTER_TITLE_INVARIANT_IR` and `CHAPTER_TITLE_TRANSITIONS_IR` directly
 * from `src/formal/specs/chapterTitleLifecycleSpec.ts` into Z3 SMT via `z3ExprCompiler.ts`.
 *
 * Proves all 8 safety invariants across:
 *   - Unbounded monotonic `requestEpoch ∈ ℤ≥0`
 *   - Arbitrarily long user-edit / AI-completion / stale-epoch / save / reopen histories
 */

import { beforeAll, describe, expect, it } from 'vitest';
import {
  compileBoolToZ3,
  compileIntToZ3,
  type Z3VarEnv,
} from '../core/z3ExprCompiler';
import {
  getZ3,
  proveInductiveInvariant,
  proveTheorem,
  type Z3Arith,
  type Z3Bool,
  type Z3Context,
} from '../core/z3Prover';
import {
  CHAPTER_TITLE_INITIAL_STATE,
  CHAPTER_TITLE_INVARIANT_IR,
  CHAPTER_TITLE_TRANSITIONS_IR,
  NAME_SOURCE_CODE,
  type ChapterTitleTransitionIr,
} from '../specs/chapterTitleLifecycleSpec';

interface Z3ChapterTitleState {
  readonly open: Z3Bool;
  readonly isSaving: Z3Bool;
  readonly userEdited: Z3Bool;
  readonly nameSource: Z3Arith;
  readonly aiActive: Z3Bool;
  readonly hasPendingSuggestion: Z3Bool;
  readonly requestEpoch: Z3Arith;
  readonly inFlightEpoch: Z3Arith;
}

function makeZ3State(ctx: Z3Context, prefix: string): Z3ChapterTitleState {
  return {
    open: ctx.Bool.const(`${prefix}_open`),
    isSaving: ctx.Bool.const(`${prefix}_isSaving`),
    userEdited: ctx.Bool.const(`${prefix}_userEdited`),
    nameSource: ctx.Int.const(`${prefix}_nameSource`),
    aiActive: ctx.Bool.const(`${prefix}_aiActive`),
    hasPendingSuggestion: ctx.Bool.const(`${prefix}_hasPendingSuggestion`),
    requestEpoch: ctx.Int.const(`${prefix}_requestEpoch`),
    inFlightEpoch: ctx.Int.const(`${prefix}_inFlightEpoch`),
  };
}

function stateToZ3Env(s: Z3ChapterTitleState): Z3VarEnv {
  return {
    ints: {
      nameSource: s.nameSource,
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

function z3Init(ctx: Z3Context, s: Z3ChapterTitleState): Z3Bool {
  return ctx.And(
    s.open.eq(CHAPTER_TITLE_INITIAL_STATE.open),
    s.isSaving.eq(CHAPTER_TITLE_INITIAL_STATE.isSaving),
    s.userEdited.eq(CHAPTER_TITLE_INITIAL_STATE.userEdited),
    s.nameSource.eq(NAME_SOURCE_CODE[CHAPTER_TITLE_INITIAL_STATE.nameSource]),
    s.aiActive.eq(CHAPTER_TITLE_INITIAL_STATE.aiActive),
    s.hasPendingSuggestion.eq(CHAPTER_TITLE_INITIAL_STATE.hasPendingSuggestion),
    s.requestEpoch.eq(CHAPTER_TITLE_INITIAL_STATE.requestEpoch),
    s.inFlightEpoch.eq(CHAPTER_TITLE_INITIAL_STATE.inFlightEpoch),
  );
}

function compileInvariant(ctx: Z3Context, s: Z3ChapterTitleState): Z3Bool {
  const env = stateToZ3Env(s);
  return ctx.And(
    ...CHAPTER_TITLE_INVARIANT_IR.map((inv) =>
      compileBoolToZ3(ctx, inv.expr, env),
    ),
  );
}

function compileTransition(
  ctx: Z3Context,
  ir: ChapterTitleTransitionIr,
  prev: Z3ChapterTitleState,
  next: Z3ChapterTitleState,
): Z3Bool {
  const env = stateToZ3Env(prev);
  return ctx.And(
    compileBoolToZ3(ctx, ir.guard, env),
    next.open.eq(ir.next.open ? compileBoolToZ3(ctx, ir.next.open, env) : prev.open),
    next.isSaving.eq(
      ir.next.isSaving ? compileBoolToZ3(ctx, ir.next.isSaving, env) : prev.isSaving,
    ),
    next.userEdited.eq(
      ir.next.userEdited
        ? compileBoolToZ3(ctx, ir.next.userEdited, env)
        : prev.userEdited,
    ),
    next.nameSource.eq(
      ir.next.nameSource
        ? compileIntToZ3(ctx, ir.next.nameSource, env)
        : prev.nameSource,
    ),
    next.aiActive.eq(
      ir.next.aiActive ? compileBoolToZ3(ctx, ir.next.aiActive, env) : prev.aiActive,
    ),
    next.hasPendingSuggestion.eq(
      ir.next.hasPendingSuggestion
        ? compileBoolToZ3(ctx, ir.next.hasPendingSuggestion, env)
        : prev.hasPendingSuggestion,
    ),
    next.requestEpoch.eq(
      ir.next.requestEpoch
        ? compileIntToZ3(ctx, ir.next.requestEpoch, env)
        : prev.requestEpoch,
    ),
    next.inFlightEpoch.eq(
      ir.next.inFlightEpoch
        ? compileIntToZ3(ctx, ir.next.inFlightEpoch, env)
        : prev.inFlightEpoch,
    ),
  );
}

describe('Tier 2 Formal Verification (Z3 SMT): Chapter Title Lifecycle Unbounded Induction', () => {
  let z3: Z3Context;

  beforeAll(async () => {
    z3 = await getZ3();
  });

  it('proves all 8 safety invariants inductively across unbounded epochs and arbitrary histories', async () => {
    const res = await proveInductiveInvariant<Z3ChapterTitleState>(
      'ChapterTitleDialogLifecycle',
      z3,
      {
        makeState: makeZ3State,
        init: z3Init,
        invariant: compileInvariant,
        transitions: CHAPTER_TITLE_TRANSITIONS_IR.map((ir) => ({
          name: ir.action,
          relation: (ctx, prev, next) => compileTransition(ctx, ir, prev, next),
        })),
      },
    );

    expect(res.baseCase.status).toBe('proved');
    for (const step of res.inductiveSteps) {
      expect(step.status, `Inductive step failed for ${step.name}`).toBe('proved');
    }
  });

  it('proves strict user-edit non-clobbering & stale-epoch non-interference via Z3', async () => {
    const aiCurrentIr = CHAPTER_TITLE_TRANSITIONS_IR.find(
      (t) => t.action === 'ai_result_current',
    )!;
    const t1 = await proveTheorem(
      'user_edit_non_clobbering_on_late_ai_result',
      z3,
      (ctx) => {
        const prev = makeZ3State(ctx, 'p');
        const next = makeZ3State(ctx, 'n');
        return {
          premises: [
            compileInvariant(ctx, prev),
            prev.userEdited,
            compileTransition(ctx, aiCurrentIr, prev, next),
          ],
          conclusion: ctx.And(
            next.nameSource.eq(prev.nameSource),
            next.hasPendingSuggestion,
          ),
        };
      },
    );
    expect(t1.status).toBe('proved');

    const aiStaleIr = CHAPTER_TITLE_TRANSITIONS_IR.find(
      (t) => t.action === 'ai_result_stale',
    )!;
    const t2 = await proveTheorem(
      'stale_epoch_response_complete_non_interference',
      z3,
      (ctx) => {
        const prev = makeZ3State(ctx, 'sp');
        const next = makeZ3State(ctx, 'sn');
        return {
          premises: [
            compileInvariant(ctx, prev),
            compileTransition(ctx, aiStaleIr, prev, next),
          ],
          conclusion: ctx.And(
            next.open.eq(prev.open),
            next.isSaving.eq(prev.isSaving),
            next.userEdited.eq(prev.userEdited),
            next.nameSource.eq(prev.nameSource),
            next.aiActive.eq(prev.aiActive),
            next.hasPendingSuggestion.eq(prev.hasPendingSuggestion),
            next.requestEpoch.eq(prev.requestEpoch),
            next.inFlightEpoch.eq(prev.inFlightEpoch),
          ),
        };
      },
    );
    expect(t2.status).toBe('proved');
  });
});
