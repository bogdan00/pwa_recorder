#!/usr/bin/env node
/**
 * Runner for the opt-in heavy On-Device Audio Chapter Title Evaluation Suite.
 *
 * Examples:
 *   npm run test:ai-eval                                                 # All committed synthetic subdirs (WASM)
 *   npm run test:ai-eval -- test-data/audio-titles-synthetic/en-chapters # Single subdir (WASM)
 *   npm run test:ai-eval -- test-data/audio-titles/matilda --model accurate  # Private local Drive clips
 *   npm run test:ai-eval:fast                                            # Fast ground-truth extractor check (<1s)
 *   npm run test:ai-eval:fast -- test-data/audio-titles-synthetic/prose-only
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
let runWasm = false;
let dirArg = process.env.AI_EVAL_DIR || 'test-data/audio-titles-synthetic';
let modelArg = process.env.AI_EVAL_MODEL || 'balanced';
const extraVitestArgs = [];

for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === '--wasm') {
    runWasm = true;
  } else if (a === '--fast' || a === '--no-wasm') {
    runWasm = false;
  } else if (a === '--dir' || a === '-d') {
    dirArg = args[i + 1] ?? dirArg;
    i += 1;
  } else if (a.startsWith('--dir=')) {
    dirArg = a.slice('--dir='.length);
  } else if (a === '--model' || a === '-m') {
    modelArg = args[i + 1] ?? modelArg;
    i += 1;
  } else if (a.startsWith('--model=')) {
    modelArg = a.slice('--model='.length);
  } else if (!a.startsWith('-') && fs.existsSync(path.resolve(REPO_ROOT, a))) {
    // Positional directory/subdir hierarchy shortcut
    dirArg = a;
  } else {
    extraVitestArgs.push(a);
  }
}

const env = {
  ...process.env,
  AI_EVAL_DIR: dirArg,
  AI_EVAL_MODEL: modelArg,
  AI_EVAL_RUN_WASM: runWasm ? '1' : '0',
};

const res = spawnSync(
  './node_modules/.bin/vitest',
  ['run', '--config', 'vitest.ai-eval.config.ts', ...extraVitestArgs],
  {
    cwd: REPO_ROOT,
    env,
    stdio: 'inherit',
  },
);

process.exit(res.status ?? 1);
