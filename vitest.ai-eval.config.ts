import { defineConfig } from 'vitest/config';

/**
 * Dedicated, opt-in Vitest configuration for heavy On-Device Audio AI Evaluation.
 *
 * Excluded from default `npm test` and `npm run precheck` so day-to-day CI stays fast.
 * Supports scoping to any directory or subdirectory hierarchy via `AI_EVAL_DIR` or
 * `npm run test:ai-eval -- --dir <path/to/subdir>`.
 */
export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    include: ['src/ai/__eval__/**/*.eval.test.ts'],
    testTimeout: 300_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});
