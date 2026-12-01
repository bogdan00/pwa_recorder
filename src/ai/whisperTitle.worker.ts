/**
 * Dedicated Web Worker for On-Device Whisper ASR (ADR-14).
 *
 * Lazily imports `@huggingface/transformers` inside the worker so zero ML bytes
 * enter the main app bundle or block the UI / recording audio pipeline.
 *
 * Key production features validated against real multilingual audiobooks:
 * - Four selectable model tiers (`compact` whisper-tiny, `balanced` whisper-base,
 *   `accurate` whisper-small, `turbo` whisper-large-v3-turbo).
 * - Automatic WebGPU acceleration when available, with reliable WASM fallback.
 * - Native 1-step Whisper acoustic language detection when book language metadata
 *   is blank (working around Transformers.js's default English fallback).
 * - Chunk-level timestamps + `max_new_tokens: 48` + `no_repeat_ngram_size: 3`
 *   so title pause boundaries are preserved and repetition loops are eliminated.
 */

import type { OnDeviceAsrModelTier } from '../types/models';
import { ASR_MODEL_SPECS, type AsrModelSpec } from './asrModelSpecs';
import type { TranscriptChunk } from './chapterTitleExtractor';

export { ASR_MODEL_SPECS, type AsrModelSpec };

export type WhisperWorkerRequest =
  | {
      type: 'transcribe';
      requestId: number;
      pcm16k: Float32Array;
      language?: string;
      modelTier?: OnDeviceAsrModelTier;
    }
  | {
      type: 'preload';
      requestId: number;
      modelTier?: OnDeviceAsrModelTier;
    };

export type WhisperWorkerResponse =
  | {
      type: 'progress';
      requestId: number;
      phase: 'downloading' | 'loading' | 'transcribing';
      progress?: number; // 0..1
      detail?: string;
    }
  | {
      type: 'result';
      requestId: number;
      transcript: string;
      chunks: TranscriptChunk[];
      detectedLanguage?: string;
    }
  | {
      type: 'preloaded';
      requestId: number;
      modelTier: OnDeviceAsrModelTier;
    }
  | {
      type: 'error';
      requestId: number;
      message: string;
    };

interface WhisperRawOutput {
  text?: string;
  chunks?: Array<{
    text?: string;
    timestamp?: [number | null, number | null];
  }>;
}

interface LoadedPipelineBundle {
  tier: OnDeviceAsrModelTier;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tf: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  transcriber: any;
}

let cachedBundlePromise: Promise<LoadedPipelineBundle> | null = null;
let cachedTier: OnDeviceAsrModelTier | null = null;
let activeProgressRequestId = 0;

interface FileProgressState {
  loaded: number;
  total: number;
}

const fileProgressMap = new Map<string, FileProgressState>();

function emitProgress(
  requestId: number,
  phase: 'downloading' | 'loading' | 'transcribing',
  progress?: number,
  detail?: string,
): void {
  const msg: WhisperWorkerResponse = {
    type: 'progress',
    requestId,
    phase,
    progress,
    detail,
  };
  self.postMessage(msg);
}

async function hasUsableWebGpu(): Promise<boolean> {
  try {
    const nav = self.navigator as Navigator & {
      gpu?: { requestAdapter?: () => Promise<unknown | null> };
    };
    if (!nav?.gpu || typeof nav.gpu.requestAdapter !== 'function') {
      return false;
    }
    const adapter = await nav.gpu.requestAdapter();
    return Boolean(adapter);
  } catch {
    return false;
  }
}

async function getOrCreateBundle(
  requestId: number,
  tier: OnDeviceAsrModelTier,
): Promise<LoadedPipelineBundle> {
  activeProgressRequestId = requestId;
  if (cachedBundlePromise && cachedTier === tier) {
    return cachedBundlePromise;
  }

  // Dispose previous pipeline if user switched model tier in Settings
  if (cachedBundlePromise && cachedTier !== tier) {
    const prevPromise = cachedBundlePromise;
    cachedBundlePromise = null;
    cachedTier = null;
    void prevPromise
      .then((prev) => prev.transcriber?.dispose?.())
      .catch(() => {});
  }

  const spec = ASR_MODEL_SPECS[tier] ?? ASR_MODEL_SPECS.balanced;
  fileProgressMap.clear();
  cachedTier = tier;

  cachedBundlePromise = (async () => {
    emitProgress(
      requestId,
      'loading',
      undefined,
      'Starting on-device voice engine…',
    );
    const tf = await import('@huggingface/transformers');
    tf.env.allowLocalModels = false;
    tf.env.useBrowserCache = true;
    // Leave at least half the CPU cores free so background recognition during
    // active recording never competes with audio capture or 60fps canvas rAF.
    const wasmBackend = tf.env?.backends?.onnx?.wasm;
    if (wasmBackend) {
      const cores =
        typeof self !== 'undefined' && self.navigator?.hardwareConcurrency
          ? self.navigator.hardwareConcurrency
          : 2;
      wasmBackend.numThreads = Math.max(1, Math.min(2, Math.floor(cores / 2)));
    }

    const progressCallback = (info: {
      status?: string;
      file?: string;
      loaded?: number;
      total?: number;
      progress?: number;
    }) => {
      const rid = activeProgressRequestId;
      if (!rid) return;

      if (info.status === 'initiate' && info.file) {
        fileProgressMap.set(info.file, { loaded: 0, total: 0 });
        emitProgress(
          rid,
          'downloading',
          0,
          `Downloading on-device voice model (${spec.approxSizeLabel})…`,
        );
        return;
      }

      if (info.status === 'progress' && info.file) {
        const loaded = typeof info.loaded === 'number' ? info.loaded : 0;
        const total = typeof info.total === 'number' ? info.total : 0;
        if (total > 0) {
          fileProgressMap.set(info.file, { loaded, total });
        }
        let sumLoaded = 0;
        let sumTotal = 0;
        for (const entry of fileProgressMap.values()) {
          sumLoaded += entry.loaded;
          sumTotal += entry.total;
        }
        const ratio =
          sumTotal > 0
            ? Math.max(0, Math.min(1, sumLoaded / sumTotal))
            : typeof info.progress === 'number'
              ? Math.max(0, Math.min(1, info.progress / 100))
              : undefined;
        emitProgress(
          rid,
          'downloading',
          ratio,
          `Downloading on-device voice model (${spec.approxSizeLabel})…`,
        );
        return;
      }

      if (info.status === 'ready') {
        emitProgress(rid, 'transcribing', 1, 'Listening to opening sentence…');
      }
    };

    const useWebGpu = await hasUsableWebGpu();
    let transcriber: unknown;

    if (useWebGpu) {
      try {
        transcriber = await tf.pipeline(
          'automatic-speech-recognition',
          spec.modelId,
          {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            dtype: spec.webgpuDtype as any,
            device: 'webgpu',
            progress_callback: progressCallback,
          },
        );
      } catch {
        // Fall back seamlessly to WASM if WebGPU session init fails on this GPU/driver
        fileProgressMap.clear();
        transcriber = await tf.pipeline(
          'automatic-speech-recognition',
          spec.modelId,
          {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            dtype: spec.wasmDtype as any,
            device: 'wasm',
            progress_callback: progressCallback,
          },
        );
      }
    } else {
      transcriber = await tf.pipeline(
        'automatic-speech-recognition',
        spec.modelId,
        {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          dtype: spec.wasmDtype as any,
          device: 'wasm',
          progress_callback: progressCallback,
        },
      );
    }

    return { tier, tf, transcriber };
  })().catch((err) => {
    cachedBundlePromise = null;
    cachedTier = null;
    throw err;
  });

  return cachedBundlePromise;
}

/**
 * Native 1-step Whisper acoustic language detection.
 * Required because Transformers.js defaults to `'en'` whenever `language` is omitted.
 */
async function detectWhisperLanguage(
  bundle: LoadedPipelineBundle,
  pcm16k: Float32Array,
): Promise<string | undefined> {
  try {
    const { transcriber, tf } = bundle;
    const genCfg = transcriber?.model?.generation_config;
    const langToId = genCfg?.lang_to_id as Record<string, number> | undefined;
    const startId = genCfg?.decoder_start_token_id as number | undefined;
    if (!langToId || typeof startId !== 'number') return undefined;

    const processed = await transcriber.processor(pcm16k);
    const decoderIds = new tf.Tensor(
      'int64',
      BigInt64Array.from([BigInt(startId)]),
      [1, 1],
    );
    const forwardOut = await transcriber.model.forward({
      input_features: processed.input_features,
      decoder_input_ids: decoderIds,
    });
    const logits = forwardOut?.logits?.data as Float32Array | undefined;
    if (!logits) return undefined;

    let bestToken: string | null = null;
    let bestScore = -Infinity;
    for (const [token, id] of Object.entries(langToId)) {
      const score = logits[id];
      if (typeof score === 'number' && score > bestScore) {
        bestScore = score;
        bestToken = token;
      }
    }
    return bestToken ? bestToken.replace(/^<\||\|>$/g, '') : undefined;
  } catch {
    return undefined;
  }
}

if (typeof self !== 'undefined' && typeof self.addEventListener === 'function') {
  self.addEventListener('message', async (event: MessageEvent<WhisperWorkerRequest>) => {
    const data = event.data;
    if (!data) return;

    if (data.type === 'preload') {
      const { requestId, modelTier = 'balanced' } = data;
      const spec = ASR_MODEL_SPECS[modelTier] ?? ASR_MODEL_SPECS.balanced;
      try {
        await getOrCreateBundle(requestId, modelTier);
        const res: WhisperWorkerResponse = {
          type: 'preloaded',
          requestId,
          modelTier,
        };
        self.postMessage(res);
      } catch (err) {
        const rawMsg =
          err instanceof Error ? err.message : 'Model download failed.';
        const friendlyMsg =
          /failed to fetch|networkerror|load failed|offline/i.test(rawMsg)
            ? `Connect to the internet to download ${spec.label} (${spec.approxSizeLabel}) for offline use.`
            : rawMsg;
        const res: WhisperWorkerResponse = {
          type: 'error',
          requestId,
          message: friendlyMsg,
        };
        self.postMessage(res);
      }
      return;
    }

    if (data.type !== 'transcribe') return;

    const { requestId, pcm16k, language, modelTier = 'balanced' } = data;
    const spec = ASR_MODEL_SPECS[modelTier] ?? ASR_MODEL_SPECS.balanced;

    try {
      const bundle = await getOrCreateBundle(requestId, modelTier);
      emitProgress(
        requestId,
        'transcribing',
        undefined,
        'Listening to opening sentence…',
      );

      const effectiveLanguage =
        language || (await detectWhisperLanguage(bundle, pcm16k));

      const options: Record<string, unknown> = {
        task: 'transcribe',
        return_timestamps: true,
        max_new_tokens: 48,
        no_repeat_ngram_size: 3,
      };
      if (effectiveLanguage) {
        options.language = effectiveLanguage;
      }

      const rawOutput = (await bundle.transcriber(pcm16k, options)) as
        | WhisperRawOutput
        | WhisperRawOutput[];
      const primary: WhisperRawOutput = Array.isArray(rawOutput)
        ? rawOutput[0] ?? {}
        : rawOutput ?? {};

      const transcript = (primary.text ?? '').trim();
      const chunks: TranscriptChunk[] = Array.isArray(primary.chunks)
        ? primary.chunks
            .map((c) => ({
              text: (c?.text ?? '').trim(),
              startSec: typeof c?.timestamp?.[0] === 'number' ? c.timestamp[0] : 0,
              endSec: typeof c?.timestamp?.[1] === 'number' ? c.timestamp[1] : 0,
            }))
            .filter((c) => c.text.length > 0)
        : [];

      const res: WhisperWorkerResponse = {
        type: 'result',
        requestId,
        transcript,
        chunks,
        detectedLanguage: effectiveLanguage,
      };
      self.postMessage(res);
    } catch (err) {
      const rawMsg =
        err instanceof Error ? err.message : 'On-device transcription failed.';
      const friendlyMsg =
        /failed to fetch|networkerror|load failed|offline/i.test(rawMsg)
          ? `Connect once to download the on-device voice model (${spec.approxSizeLabel}) for offline auto-titling.`
          : rawMsg;
      const res: WhisperWorkerResponse = {
        type: 'error',
        requestId,
        message: friendlyMsg,
      };
      self.postMessage(res);
    }
  });
}
