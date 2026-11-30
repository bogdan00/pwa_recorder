#!/usr/bin/env node
/**
 * Streamlined Affected-Journey Test Runner (ADR-09).
 *
 * Determines which journeys are impacted by changed files and runs ONLY the
 * relevant tests—exiting early in <50ms when no key journey files changed.
 *
 * Usage:
 *   node scripts/runAffectedTests.mjs --commit HEAD                     # post-commit fast check
 *   node scripts/runAffectedTests.mjs --range origin/main...HEAD --with-build --e2e --perf-if-affected
 *   node scripts/runAffectedTests.mjs --working-tree                    # local unstaged + staged diff
 *   node scripts/runAffectedTests.mjs --files src/ai/chapterTitleExtractor.ts --dry-run
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { planAffectedTests } from './testImpactMap.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    commit: null,
    range: null,
    workingTree: false,
    files: [],
    withBuild: false,
    runE2e: false,
    perfIfAffected: false,
    includeWasmEval: process.env.STORYTAPE_EVAL_WASM === '1',
    skipZ3: false,
    dryRun: false,
    forceFull: process.env.PRECHECK_FULL === '1',
    label: 'affected-tests',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--commit') {
      opts.commit = argv[i + 1] ?? 'HEAD';
      i += 1;
    } else if (a === '--range') {
      opts.range = argv[i + 1] ?? '';
      i += 1;
    } else if (a === '--working-tree') {
      opts.workingTree = true;
    } else if (a === '--files') {
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        opts.files.push(argv[i + 1]);
        i += 1;
      }
    } else if (a === '--with-build') {
      opts.withBuild = true;
    } else if (a === '--e2e') {
      opts.runE2e = true;
    } else if (a === '--perf-if-affected') {
      opts.perfIfAffected = true;
    } else if (a === '--wasm-eval') {
      opts.includeWasmEval = true;
    } else if (a === '--skip-z3') {
      opts.skipZ3 = true;
    } else if (a === '--dry-run') {
      opts.dryRun = true;
    } else if (a === '--full') {
      opts.forceFull = true;
    } else if (a === '--label') {
      opts.label = argv[i + 1] ?? opts.label;
      i += 1;
    }
  }
  return opts;
}

function gitLines(args) {
  try {
    const out = execFileSync('git', args, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function collectChangedFiles(opts) {
  if (opts.files.length > 0) return opts.files;

  if (opts.commit) {
    return gitLines([
      'diff-tree',
      '--no-commit-id',
      '--name-only',
      '-r',
      '--root',
      opts.commit,
    ]);
  }

  if (opts.range) {
    return gitLines(['diff', '--name-only', opts.range]);
  }

  // Default: staged + unstaged + untracked changes; fallback to HEAD commit if tree is clean
  const working = [
    ...gitLines(['diff', '--name-only']),
    ...gitLines(['diff', '--name-only', '--cached']),
    ...gitLines(['ls-files', '--others', '--exclude-standard']),
  ];
  if (working.length > 0 || opts.workingTree) {
    return working;
  }
  return gitLines([
    'diff-tree',
    '--no-commit-id',
    '--name-only',
    '-r',
    '--root',
    'HEAD',
  ]);
}

function runStep(title, cmd, args, extraEnv = {}) {
  console.log(`\n▶ [${title}] ${cmd} ${args.join(' ')}`);
  const res = spawnSync(cmd, args, {
    cwd: REPO_ROOT,
    env: { ...process.env, ...extraEnv },
    stdio: 'inherit',
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

function filterExisting(files) {
  return files.filter((f) => fs.existsSync(path.join(REPO_ROOT, f)));
}

const opts = parseArgs(process.argv.slice(2));
const changedFiles = collectChangedFiles(opts);
const plan = planAffectedTests(changedFiles);

if (opts.forceFull && plan.mode !== 'none') {
  plan.mode = 'full';
  plan.reason = 'Forced full verification (--full / PRECHECK_FULL=1)';
}

console.log('');
console.log('=================================================================');
console.log(`  StoryTape ${opts.label} — ${plan.mode.toUpperCase()} (${plan.reason})`);
console.log('=================================================================');

if (plan.mode === 'none') {
  console.log('  No key journey files changed. Exiting early.');
  console.log('');
  process.exit(0);
}

if (opts.dryRun) {
  console.log(JSON.stringify(plan, null, 2));
  process.exit(0);
}

if (plan.mode === 'docs') {
  runStep('repo-invariants', './node_modules/.bin/vitest', [
    'run',
    'src/__tests__/repoInvariants.test.ts',
  ]);
  console.log('\nDocs-only invariants passed.');
  process.exit(0);
}

if (plan.mode === 'full') {
  if (opts.runE2e) {
    // Full precheck parity (typecheck -> unit -> Z3 -> build -> all E2E -> perf)
    runStep('full-precheck', 'npm', ['run', 'precheck']);
  } else {
    // Post-commit / fast local full path: typecheck + unit/Tier 1 + Z3 (no 6-min E2E)
    runStep('typecheck', 'npm', ['run', 'typecheck']);
    runStep('unit+formal-tier1', 'npm', ['test']);
    if (!opts.skipZ3) {
      runStep('formal-tier2-z3', 'npm', ['run', 'test:formal']);
    }
  }
  process.exit(0);
}

// Scoped journey-only execution
if (plan.runTypecheck) {
  runStep('typecheck', 'npm', ['run', 'typecheck']);
}

const unitFiles = filterExisting(plan.unitTests);
if (unitFiles.length > 0) {
  runStep('affected-unit+tier1', './node_modules/.bin/vitest', [
    'run',
    ...unitFiles,
  ]);
}

const z3Files = filterExisting(plan.formalZ3Tests);
if (!opts.skipZ3 && z3Files.length > 0) {
  runStep('affected-z3-formal', './node_modules/.bin/vitest', [
    'run',
    '--config',
    'vitest.formal.config.ts',
    ...z3Files,
  ]);
}

if (plan.runAiEvalFast) {
  const aiEvalCmd = opts.includeWasmEval ? 'test:ai-eval' : 'test:ai-eval:fast';
  runStep('affected-ai-eval', 'npm', ['run', aiEvalCmd]);
}

const e2eFiles = filterExisting(plan.e2eSpecs);
const needsBuild =
  opts.withBuild && ((opts.runE2e && e2eFiles.length > 0) || (opts.perfIfAffected && plan.runPerf));

if (needsBuild) {
  runStep('build', 'npm', ['run', 'build']);
}

if (opts.runE2e && e2eFiles.length > 0) {
  runStep(
    'affected-e2e',
    './node_modules/.bin/playwright',
    ['test', ...e2eFiles],
    { PRECHECK: '1' },
  );
}

if (opts.perfIfAffected && plan.runPerf) {
  runStep('recording-perf-gate', 'npm', ['run', 'test:perf']);
}

console.log(`\nAll affected checks passed (${plan.matchedJourneys.join(', ')}).\n`);
