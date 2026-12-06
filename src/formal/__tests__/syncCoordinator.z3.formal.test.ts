/**
 * Tier 2 Formal Verification (Z3 SMT): Unbounded Mathematical Induction for
 * Serialized Coalescing Drive Sync Coordinator (ADR-05 Invariant #10, ADR-11).
 *
 * SINGLE-IR ZERO-DRIFT ARCHITECTURE:
 * Compiles `SYNC_COORDINATOR_INVARIANT_IR` and `SYNC_COORDINATOR_TRANSITIONS_IR`
 * directly from `src/formal/specs/syncCoordinatorSpec.ts` into Z3 SMT via `z3ExprCompiler.ts`.
 *
 * Proves all 7 safety invariants across unbounded `completedCount ∈ ℤ≥0` plus
 * dedicated theorems for Mutual Exclusion, Zero Dropped Writes (distinct-book escalation),
 * Non-Silent Dominance, and Recording Studio Non-Interference.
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
  SYNC_COORDINATOR_INITIAL_STATE,
  SYNC_COORDINATOR_INVARIANT_IR,
  SYNC_COORDINATOR_TRANSITIONS_IR,
  SYNC_SOURCE_CODE,
  SYNC_TARGET_CODE,
  type SyncCoordinatorTransitionIr,
} from '../specs/syncCoordinatorSpec';

interface Z3SyncCoordinatorState {
  readonly activeTarget: Z3Arith;
  readonly activeSource: Z3Arith;
  readonly activeSilent: Z3Bool;
  readonly pendingTarget: Z3Arith;
  readonly pendingSource: Z3Arith;
  readonly pendingSilent: Z3Bool;
  readonly inStudio: Z3Bool;
  readonly completedCount: Z3Arith;
}

function makeZ3State(ctx: Z3Context, prefix: string): Z3SyncCoordinatorState {
  return {
    activeTarget: ctx.Int.const(`${prefix}_activeTarget`),
    activeSource: ctx.Int.const(`${prefix}_activeSource`),
    activeSilent: ctx.Bool.const(`${prefix}_activeSilent`),
    pendingTarget: ctx.Int.const(`${prefix}_pendingTarget`),
    pendingSource: ctx.Int.const(`${prefix}_pendingSource`),
    pendingSilent: ctx.Bool.const(`${prefix}_pendingSilent`),
    inStudio: ctx.Bool.const(`${prefix}_inStudio`),
    completedCount: ctx.Int.const(`${prefix}_completedCount`),
  };
}

function stateToZ3Env(s: Z3SyncCoordinatorState): Z3VarEnv {
  return {
    ints: {
      activeTarget: s.activeTarget,
      activeSource: s.activeSource,
      pendingTarget: s.pendingTarget,
      pendingSource: s.pendingSource,
      completedCount: s.completedCount,
    },
    bools: {
      activeSilent: s.activeSilent,
      pendingSilent: s.pendingSilent,
      inStudio: s.inStudio,
    },
  };
}

function z3Init(ctx: Z3Context, s: Z3SyncCoordinatorState): Z3Bool {
  return ctx.And(
    s.activeTarget.eq(SYNC_TARGET_CODE[SYNC_COORDINATOR_INITIAL_STATE.activeTarget]),
    s.activeSource.eq(SYNC_SOURCE_CODE[SYNC_COORDINATOR_INITIAL_STATE.activeSource]),
    s.activeSilent.eq(SYNC_COORDINATOR_INITIAL_STATE.activeSilent),
    s.pendingTarget.eq(SYNC_TARGET_CODE[SYNC_COORDINATOR_INITIAL_STATE.pendingTarget]),
    s.pendingSource.eq(SYNC_SOURCE_CODE[SYNC_COORDINATOR_INITIAL_STATE.pendingSource]),
    s.pendingSilent.eq(SYNC_COORDINATOR_INITIAL_STATE.pendingSilent),
    s.inStudio.eq(SYNC_COORDINATOR_INITIAL_STATE.inStudio),
    s.completedCount.eq(SYNC_COORDINATOR_INITIAL_STATE.completedCount),
  );
}

function compileInvariant(ctx: Z3Context, s: Z3SyncCoordinatorState): Z3Bool {
  const env = stateToZ3Env(s);
  return ctx.And(
    ...SYNC_COORDINATOR_INVARIANT_IR.map((inv) =>
      compileBoolToZ3(ctx, inv.expr, env),
    ),
  );
}

function compileTransition(
  ctx: Z3Context,
  ir: SyncCoordinatorTransitionIr,
  prev: Z3SyncCoordinatorState,
  next: Z3SyncCoordinatorState,
): Z3Bool {
  const env = stateToZ3Env(prev);
  return ctx.And(
    compileBoolToZ3(ctx, ir.guard, env),
    next.activeTarget.eq(
      ir.next.activeTarget
        ? compileIntToZ3(ctx, ir.next.activeTarget, env)
        : prev.activeTarget,
    ),
    next.activeSource.eq(
      ir.next.activeSource
        ? compileIntToZ3(ctx, ir.next.activeSource, env)
        : prev.activeSource,
    ),
    next.activeSilent.eq(
      ir.next.activeSilent
        ? compileBoolToZ3(ctx, ir.next.activeSilent, env)
        : prev.activeSilent,
    ),
    next.pendingTarget.eq(
      ir.next.pendingTarget
        ? compileIntToZ3(ctx, ir.next.pendingTarget, env)
        : prev.pendingTarget,
    ),
    next.pendingSource.eq(
      ir.next.pendingSource
        ? compileIntToZ3(ctx, ir.next.pendingSource, env)
        : prev.pendingSource,
    ),
    next.pendingSilent.eq(
      ir.next.pendingSilent
        ? compileBoolToZ3(ctx, ir.next.pendingSilent, env)
        : prev.pendingSilent,
    ),
    next.inStudio.eq(
      ir.next.inStudio
        ? compileBoolToZ3(ctx, ir.next.inStudio, env)
        : prev.inStudio,
    ),
    next.completedCount.eq(
      ir.next.completedCount
        ? compileIntToZ3(ctx, ir.next.completedCount, env)
        : prev.completedCount,
    ),
  );
}

describe('Tier 2 Formal Verification (Z3 SMT): Sync Coordinator Unbounded Induction', () => {
  let z3: Z3Context;

  beforeAll(async () => {
    z3 = await getZ3();
  });

  it('proves all 7 safety invariants inductively across unbounded sync completions', async () => {
    const res = await proveInductiveInvariant<Z3SyncCoordinatorState>(
      'SyncCoordinatorLifecycle',
      z3,
      {
        makeState: makeZ3State,
        init: z3Init,
        invariant: compileInvariant,
        transitions: SYNC_COORDINATOR_TRANSITIONS_IR.map((ir) => ({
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

  it('proves Mutual Exclusion, Distinct-Book Escalation, Non-Silent Dominance, and Studio Non-Interference via Z3', async () => {
    const reqMutB = SYNC_COORDINATOR_TRANSITIONS_IR.find(
      (t) => t.action === 'req_mutation_bookB',
    )!;
    const reqUserA = SYNC_COORDINATOR_TRANSITIONS_IR.find(
      (t) => t.action === 'req_user_bookA',
    )!;
    const reqAutoAll = SYNC_COORDINATOR_TRANSITIONS_IR.find(
      (t) => t.action === 'req_auto_all',
    )!;
    const completeActive = SYNC_COORDINATOR_TRANSITIONS_IR.find(
      (t) => t.action === 'complete_active',
    )!;

    // 1. Mutual Exclusion + Distinct-Book Escalation: queueing bookB while active & bookA pending
    //    never disrupts active AND escalates pending to 'all' so neither book is dropped.
    const t1 = await proveTheorem(
      'mutual_exclusion_and_distinct_book_escalation',
      z3,
      (ctx) => {
        const prev = makeZ3State(ctx, 'me_p');
        const next = makeZ3State(ctx, 'me_n');
        return {
          premises: [
            compileInvariant(ctx, prev),
            prev.activeTarget.gt(0),
            prev.pendingTarget.eq(SYNC_TARGET_CODE.bookA),
            compileTransition(ctx, reqMutB, prev, next),
          ],
          conclusion: ctx.And(
            next.activeTarget.eq(prev.activeTarget),
            next.activeSource.eq(prev.activeSource),
            next.activeSilent.eq(prev.activeSilent),
            next.pendingTarget.eq(SYNC_TARGET_CODE.all),
          ),
        };
      },
    );
    expect(t1.status).toBe('proved');

    // 2. Non-Silent Dominance: a user tap while busy always yields non-silent pending job
    const t2 = await proveTheorem(
      'non_silent_user_dominance',
      z3,
      (ctx) => {
        const prev = makeZ3State(ctx, 'ns_p');
        const next = makeZ3State(ctx, 'ns_n');
        return {
          premises: [
            compileInvariant(ctx, prev),
            prev.activeTarget.gt(0),
            compileTransition(ctx, reqUserA, prev, next),
          ],
          conclusion: ctx.And(
            next.pendingTarget.gt(0),
            ctx.Not(next.pendingSilent),
            next.pendingSource.eq(SYNC_SOURCE_CODE.user),
          ),
        };
      },
    );
    expect(t2.status).toBe('proved');

    // 3. Studio Non-Interference: auto sync requests while inStudio are a strict no-op,
    //    and complete_active while inStudio never promotes an auto job to active.
    const t3 = await proveTheorem(
      'studio_blocks_auto_requests',
      z3,
      (ctx) => {
        const prev = makeZ3State(ctx, 'st_p');
        const next = makeZ3State(ctx, 'st_n');
        return {
          premises: [
            compileInvariant(ctx, prev),
            prev.inStudio,
            compileTransition(ctx, reqAutoAll, prev, next),
          ],
          conclusion: ctx.And(
            next.activeTarget.eq(prev.activeTarget),
            next.pendingTarget.eq(prev.pendingTarget),
            next.activeSource.eq(prev.activeSource),
            next.pendingSource.eq(prev.pendingSource),
          ),
        };
      },
    );
    expect(t3.status).toBe('proved');

    const t4 = await proveTheorem(
      'studio_never_promotes_auto_on_complete',
      z3,
      (ctx) => {
        const prev = makeZ3State(ctx, 'sc_p');
        const next = makeZ3State(ctx, 'sc_n');
        return {
          premises: [
            compileInvariant(ctx, prev),
            prev.inStudio,
            compileTransition(ctx, completeActive, prev, next),
          ],
          conclusion: ctx.Not(next.activeSource.eq(SYNC_SOURCE_CODE.auto)),
        };
      },
    );
    expect(t4.status).toBe('proved');
  });
});
