/**
 * Lazy Dedicated Web Worker client & offline cache manager for on-device Whisper ASR (ADR-14).
 *
 * The worker is NEVER spawned at startup or during active recording—only when
 * opening-audio transcription is actually requested in the Save dialog.
 */

import type { OnDeviceAsrModelTier } from '../types/models';
import type { TranscriptChunk } from './chapterTitleExtractor';
import type {
  WhisperWorkerRequest,
  WhisperWorkerResponse,
} from './whisperTitle.worker';

export interface WhisperProgressEvent {
  phase: 'downloading' | 'loading' | 'transcribing';
  progress?: number;
  detail?: string;
}

export interface WhisperTranscriptionOutput {
  transcript: string;
  chunks: TranscriptChunk[];
  detectedLanguage?: string;
}

export interface OnDeviceAiCacheSummary {
  cached: boolean;
  entryCount: number;
}

const TRANSFORMERS_CACHE_NAME = 'transformers-cache';
const AI_RUNTIME_CACHE_NAME = 'on-device-ai-runtime';

interface PendingRequest {
  resolve: (output: WhisperTranscriptionOutput) => void;
  reject: (error: Error) => void;
  onProgress?: (event: WhisperProgressEvent) => void;
}

let workerInstance: Worker | null = null;
let nextRequestId = 1;
const pendingRequests = new Map<number, PendingRequest>();

function ensureWorker(): Worker {
  if (workerInstance) return workerInstance;
  if (typeof Worker === 'undefined') {
    throw new Error('Web Workers are not supported in this browser.');
  }
  const worker = new Worker(
    new URL('./whisperTitle.worker.ts', import.meta.url),
    { type: 'module' },
  );

  worker.addEventListener('message', (event: MessageEvent<WhisperWorkerResponse>) => {
    const msg = event.data;
    if (!msg) return;
    const pending = pendingRequests.get(msg.requestId);
    if (!pending) return;

    if (msg.type === 'progress') {
      pending.onProgress?.({
        phase: msg.phase,
        progress: msg.progress,
        detail: msg.detail,
      });
      return;
    }

    pendingRequests.delete(msg.requestId);
    if (msg.type === 'result') {
      pending.resolve({
        transcript: msg.transcript,
        chunks: msg.chunks ?? [],
        detectedLanguage: msg.detectedLanguage,
      });
    } else {
      pending.reject(new Error(msg.message));
    }
  });

  worker.addEventListener('error', (event) => {
    const err = new Error(event.message || 'On-device voice worker failed.');
    for (const [id, pending] of pendingRequests) {
      pendingRequests.delete(id);
      pending.reject(err);
    }
    worker.terminate();
    if (workerInstance === worker) {
      workerInstance = null;
    }
  });

  workerInstance = worker;
  return worker;
}

/**
 * Transcribes a 16 kHz mono Float32 PCM snippet off the main thread.
 */
export function transcribeOpeningWithWhisperWorker(
  pcm16k: Float32Array,
  options: {
    language?: string;
    modelTier?: OnDeviceAsrModelTier;
    signal?: AbortSignal;
    onProgress?: (event: WhisperProgressEvent) => void;
  } = {},
): Promise<WhisperTranscriptionOutput> {
  if (options.signal?.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }

  const worker = ensureWorker();
  const requestId = nextRequestId++;

  return new Promise<WhisperTranscriptionOutput>((resolve, reject) => {
    const onAbort = () => {
      pendingRequests.delete(requestId);
      reject(new DOMException('Aborted', 'AbortError'));
    };

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    pendingRequests.set(requestId, {
      resolve: (output) => {
        options.signal?.removeEventListener('abort', onAbort);
        resolve(output);
      },
      reject: (err) => {
        options.signal?.removeEventListener('abort', onAbort);
        reject(err);
      },
      onProgress: options.onProgress,
    });

    const copy = new Float32Array(pcm16k);
    const payload: WhisperWorkerRequest = {
      type: 'transcribe',
      requestId,
      pcm16k: copy,
      language: options.language,
      modelTier: options.modelTier,
    };
    worker.postMessage(payload, [copy.buffer]);
  });
}

export function disposeWhisperWorker(): void {
  if (workerInstance) {
    workerInstance.terminate();
    workerInstance = null;
  }
  for (const [id, pending] of pendingRequests) {
    pendingRequests.delete(id);
    pending.reject(new DOMException('Worker disposed', 'AbortError'));
  }
}

export async function getOnDeviceAiCacheSummary(): Promise<OnDeviceAiCacheSummary> {
  if (typeof caches === 'undefined') {
    return { cached: false, entryCount: 0 };
  }
  try {
    const hasTransformers = await caches.has(TRANSFORMERS_CACHE_NAME);
    if (!hasTransformers) {
      return { cached: false, entryCount: 0 };
    }
    const cache = await caches.open(TRANSFORMERS_CACHE_NAME);
    const keys = await cache.keys();
    return {
      cached: keys.length > 0,
      entryCount: keys.length,
    };
  } catch {
    return { cached: false, entryCount: 0 };
  }
}

export async function clearOnDeviceAiModelCache(): Promise<boolean> {
  disposeWhisperWorker();
  if (typeof caches === 'undefined') return false;
  let cleared = false;
  try {
    const deletedWeights = await caches.delete(TRANSFORMERS_CACHE_NAME);
    const deletedRuntime = await caches.delete(AI_RUNTIME_CACHE_NAME);
    cleared = deletedWeights || deletedRuntime;
  } catch {
    return false;
  }
  return cleared;
}
