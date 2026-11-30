/**
 * Opt-In Heavy On-Device Audio Chapter Title Evaluation Suite (ADR-14).
 *
 * Excluded from default `npm test` and `npm run precheck`.
 * Run manually and scope to any directory or subdirectory hierarchy:
 *   - Fast extractor eval (ground-truth transcripts & chunk timestamps):
 *       npm run test:ai-eval:fast
 *       npm run test:ai-eval:fast -- test-data/audio-titles/matilda
 *   - Full browser WASM Whisper end-to-end eval against `dist/`:
 *       npm run test:ai-eval
 *       npm run test:ai-eval -- --dir test-data/audio-titles/povestiri-de-craciun --model accurate
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { chromium, type Browser, type Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OnDeviceAsrModelTier } from '../../types/models';
import {
  extractChapterTitleFromTranscript,
  inferBookLanguageFromMetadata,
  type TranscriptChunk,
} from '../chapterTitleExtractor';
import { extractOpeningSpeechSnippet } from '../openingAudioSnippet';
import { ASR_MODEL_SPECS } from '../whisperTitle.worker';
import {
  computeTitleSimilarity,
  discoverAudioEvalCases,
  loadOpeningPcmFromFile,
  type AudioEvalCase,
} from './evalDataset';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const TARGET_DIR = path.resolve(
  REPO_ROOT,
  process.env.AI_EVAL_DIR || 'test-data/audio-titles',
);
const RUN_WASM = process.env.AI_EVAL_RUN_WASM === '1';
const MODEL_TIER = (process.env.AI_EVAL_MODEL || 'balanced') as OnDeviceAsrModelTier;
const MODEL_SPEC = ASR_MODEL_SPECS[MODEL_TIER] ?? ASR_MODEL_SPECS.balanced;

const discoveredCases = discoverAudioEvalCases(TARGET_DIR);

// Group discovered cases by subdirectory so Vitest output mirrors the folder hierarchy
const casesBySubdir = new Map<string, AudioEvalCase[]>();
for (const c of discoveredCases) {
  const list = casesBySubdir.get(c.subdir) ?? [];
  list.push(c);
  casesBySubdir.set(c.subdir, list);
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 4295;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForServer(url: string): Promise<void> {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // keep waiting
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Preview server failed to start at ${url}`);
}

describe(`On-Device Chapter Title Audio Eval [scope: ${path.relative(REPO_ROOT, TARGET_DIR) || '.'}]`, () => {
  if (discoveredCases.length === 0) {
    it('warns cleanly when no local audio fixtures are present in the scoped directory', () => {
      console.warn(
        `[ai-eval] No audio fixtures found under "${TARGET_DIR}". ` +
          'See src/ai/__eval__/README.md for directory structure & scoping instructions.',
      );
      expect(discoveredCases).toEqual([]);
    });
    return;
  }

  // 1. Fast Ground-Truth Extraction Evaluation (runs in <1s on every subdir)
  const casesWithGroundTruth = discoveredCases.filter((c) => Boolean(c.groundTruth));
  if (casesWithGroundTruth.length > 0) {
    describe('Ground-truth transcript + chunk-boundary extractor accuracy', () => {
      for (const [subdir, cases] of casesBySubdir) {
        const gtCases = cases.filter((c) => Boolean(c.groundTruth));
        if (gtCases.length === 0) continue;

        describe(`dir: ${subdir}`, () => {
          for (const c of gtCases) {
            it(`${c.bookTitle} -> ${c.hasSpokenTitle ? `"${c.expectedTitle}"` : '(prose only -> null)'}`, () => {
              const langHint =
                c.expectedLanguage ||
                inferBookLanguageFromMetadata(c.bookLanguage, c.bookTitle).iso ||
                c.bookLanguage;

              const extracted = extractChapterTitleFromTranscript(c.groundTruth!, {
                bookTitle: c.bookTitle,
                language: langHint,
                chunks: c.groundTruthChunks,
              });

              if (!c.hasSpokenTitle) {
                expect(extracted.title).toBeNull();
              } else {
                expect(extracted.title).not.toBeNull();
                const similarity = computeTitleSimilarity(
                  c.expectedTitle!,
                  extracted.title,
                );
                expect(
                  similarity,
                  `Expected ~"${c.expectedTitle}", got "${extracted.title}" (sim=${(similarity * 100).toFixed(0)}%)`,
                ).toBeGreaterThanOrEqual(0.75);
              }
            });
          }
        });
      }
    });
  }

  // 2. Heavy Real-Audio Browser WASM Whisper Evaluation (runs when AI_EVAL_RUN_WASM=1)
  if (RUN_WASM) {
    describe(`Real Browser WASM Whisper Eval (${MODEL_SPEC.modelId}, tier=${MODEL_TIER})`, () => {
      let previewProc: ChildProcess | null = null;
      let browser: Browser | null = null;
      let page: Page | null = null;
      const scorecardRows: Array<{
        subdir: string;
        expected: string;
        detectedLang: string;
        extracted: string;
        simPct: string;
        latencySec: string;
        transcript: string;
      }> = [];

      beforeAll(async () => {
        const assetsDir = path.join(REPO_ROOT, 'dist', 'assets');
        if (!fs.existsSync(assetsDir)) {
          throw new Error(
            'dist/ not found. Run `npm run build` before `npm run test:ai-eval`.',
          );
        }
        const transformersFile = fs
          .readdirSync(assetsDir)
          .find((f) => f.startsWith('transformers.web-') && f.endsWith('.js'));
        if (!transformersFile) {
          throw new Error(
            'Could not find dist/assets/transformers.web-*.js. Run `npm run build` first.',
          );
        }

        const port = await getFreePort();
        const url = `http://127.0.0.1:${port}/pwa_recorder/`;
        previewProc = spawn(
          './node_modules/.bin/vite',
          ['preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
          { cwd: REPO_ROOT, stdio: 'ignore' },
        );
        await waitForServer(url);

        browser = await chromium.launch({
          headless: true,
          args: ['--no-sandbox', '--disable-dev-shm-usage'],
        });
        page = await browser.newPage();
        await page.goto(url);

        await page.evaluate(
          async ({ tfUrl, modelId, dtype }) => {
            const dynamicImport = new Function('u', 'return import(u)') as (
              u: string,
            ) => Promise<{
              env: { allowLocalModels: boolean; useBrowserCache: boolean };
              pipeline: (
                task: string,
                model: string,
                opts: Record<string, unknown>,
              ) => Promise<unknown>;
            }>;
            const tf = await dynamicImport(tfUrl);
            tf.env.allowLocalModels = false;
            tf.env.useBrowserCache = true;
            const g = window as unknown as Record<string, unknown>;
            g.__aiEvalTf = tf;
            g.__aiEvalPipe = await tf.pipeline(
              'automatic-speech-recognition',
              modelId,
              {
                dtype,
                device: 'wasm',
              },
            );
          },
          {
            tfUrl: `/pwa_recorder/assets/${transformersFile}`,
            modelId: MODEL_SPEC.modelId,
            dtype: MODEL_SPEC.wasmDtype,
          },
        );
      });

      afterAll(async () => {
        if (scorecardRows.length > 0) {
          console.log(
            `\n=== On-Device Audio AI Scorecard (${MODEL_SPEC.modelId}, scope=${path.relative(REPO_ROOT, TARGET_DIR) || '.'}) ===`,
          );
          console.table(scorecardRows);
        }
        await browser?.close();
        previewProc?.kill();
      });

      for (const [subdir, cases] of casesBySubdir) {
        const audioCases = cases.filter((c) => Boolean(c.audioPath));
        if (audioCases.length === 0) continue;

        describe(`dir: ${subdir}`, () => {
          for (const c of audioCases) {
            it(`transcribes & extracts ${c.bookTitle} (${c.hasSpokenTitle ? `"${c.expectedTitle}"` : 'prose-only'})`, async () => {
              const { pcm, sampleRate } = loadOpeningPcmFromFile(c.audioPath!, 25);
              const snippet = extractOpeningSpeechSnippet([pcm], sampleRate);
              expect(snippet.hasSpeech).toBe(true);

              const metaLang = inferBookLanguageFromMetadata(
                c.bookLanguage,
                c.bookTitle,
              );

              const t0 = performance.now();
              const wasmOut = await page!.evaluate(
                async ({ samples, hintLang }) => {
                  const g = window as unknown as {
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    __aiEvalPipe: any;
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    __aiEvalTf: any;
                  };
                  const pipe = g.__aiEvalPipe;
                  const tf = g.__aiEvalTf;
                  const arr = new Float32Array(samples);

                  let effectiveLang = hintLang || undefined;
                  if (!effectiveLang) {
                    const genCfg = pipe.model?.generation_config;
                    const langToId = (genCfg?.lang_to_id ?? {}) as Record<
                      string,
                      number
                    >;
                    const startId = genCfg?.decoder_start_token_id as
                      | number
                      | undefined;
                    if (typeof startId === 'number') {
                      const processed = await pipe.processor(arr);
                      const decoderIds = new tf.Tensor(
                        'int64',
                        BigInt64Array.from([BigInt(startId)]),
                        [1, 1],
                      );
                      const fwd = await pipe.model.forward({
                        input_features: processed.input_features,
                        decoder_input_ids: decoderIds,
                      });
                      const logits = fwd?.logits?.data as Float32Array;
                      let bestTok: string | null = null;
                      let bestScore = -Infinity;
                      for (const [tok, id] of Object.entries(langToId)) {
                        if (logits[id] > bestScore) {
                          bestScore = logits[id];
                          bestTok = tok;
                        }
                      }
                      if (bestTok) {
                        effectiveLang = bestTok.replace(/^<\||\|>$/g, '');
                      }
                    }
                  }

                  const out = await pipe(arr, {
                    task: 'transcribe',
                    language: effectiveLang,
                    return_timestamps: true,
                    max_new_tokens: 48,
                    no_repeat_ngram_size: 3,
                  });
                  const chunks: TranscriptChunk[] = Array.isArray(out.chunks)
                    ? out.chunks
                        .map(
                          (ch: {
                            text?: string;
                            timestamp?: [number | null, number | null];
                          }) => ({
                            text: (ch?.text ?? '').trim(),
                            startSec:
                              typeof ch?.timestamp?.[0] === 'number'
                                ? ch.timestamp[0]
                                : 0,
                            endSec:
                              typeof ch?.timestamp?.[1] === 'number'
                                ? ch.timestamp[1]
                                : 0,
                          }),
                        )
                        .filter((ch: TranscriptChunk) => ch.text.length > 0)
                    : [];
                  return {
                    detectedLang: effectiveLang ?? 'auto',
                    transcript: (out.text ?? '').trim(),
                    chunks,
                  };
                },
                {
                  samples: Array.from(snippet.pcm16k),
                  hintLang: metaLang.whisper ?? '',
                },
              );
              const latencySec = (performance.now() - t0) / 1000;

              const extracted = extractChapterTitleFromTranscript(
                wasmOut.transcript,
                {
                  bookTitle: c.bookTitle,
                  language: wasmOut.detectedLang,
                  chunks: wasmOut.chunks,
                },
              );

              const sim =
                c.hasSpokenTitle && c.expectedTitle
                  ? computeTitleSimilarity(c.expectedTitle, extracted.title)
                  : extracted.title === null
                    ? 1
                    : 0;

              scorecardRows.push({
                subdir: c.subdir,
                expected: c.hasSpokenTitle ? c.expectedTitle! : '(prose only)',
                detectedLang: wasmOut.detectedLang,
                extracted: extracted.title ?? '(null -> Chapter N)',
                simPct: `${Math.round(sim * 100)}%`,
                latencySec: `${latencySec.toFixed(1)}s`,
                transcript: wasmOut.transcript.slice(0, 64),
              });

              expect(wasmOut.transcript.length).toBeGreaterThan(0);
              if (!c.hasSpokenTitle) {
                expect(extracted.title).toBeNull();
              }
            });
          }
        });
      }
    });
  }
});
