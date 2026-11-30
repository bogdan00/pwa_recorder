/**
 * Lazy Dedicated Web Worker client, preemptive model downloader & offline cache
 * manager for on-device Whisper ASR (ADR-14).
 *
 * The worker is NEVER spawned at startup or during active recording—only when
 * opening-audio transcription is requested in the Save dialog or when the user
 * explicitly taps "Download Now" in Studio Settings -> App.
 */

import type { OnDeviceAsrModelTier } from '../types/models';
import { ASR_MODEL_SPECS } from './asrModelSpecs';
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

export interface OnDeviceAiTierCacheInfo {
  cached: boolean;
  entryCount: number;
  bytes: number;
}

export interface OnDeviceAiCacheSummary {
  cached: boolean;
  entryCount: number;
  totalBytes: number;
  tiers: Record<OnDeviceAsrModelTier, OnDeviceAiTierCacheInfo>;
}

export interface ModelDownloadState {
  status: 'idle' | 'downloading' | 'ready' | 'error';
  tier: OnDeviceAsrModelTier | null;
  progress: number | null; // 0..1
  detail: string | null;
  error: string | null;
}

type ModelPreloadTestHookFn = (
  tier: OnDeviceAsrModelTier,
  opts: {
    signal?: AbortSignal;
    onProgress?: (event: WhisperProgressEvent) => void;
  },
) => Promise<void>;

const TRANSFORMERS_CACHE_NAME = 'transformers-cache';
const AI_RUNTIME_CACHE_NAME = 'on-device-ai-runtime';
const ALL_MODEL_TIERS: readonly OnDeviceAsrModelTier[] = [
  'compact',
  'balanced',
  'accurate',
  'turbo',
];

interface PendingTranscribeRequest {
  kind: 'transcribe';
  resolve: (output: WhisperTranscriptionOutput) => void;
  reject: (error: Error) => void;
  onProgress?: (event: WhisperProgressEvent) => void;
}

interface PendingPreloadRequest {
  kind: 'preload';
  resolve: () => void;
  reject: (error: Error) => void;
  onProgress?: (event: WhisperProgressEvent) => void;
}

type PendingRequest = PendingTranscribeRequest | PendingPreloadRequest;

let workerInstance: Worker | null = null;
let nextRequestId = 1;
const pendingRequests = new Map<number, PendingRequest>();

// Module-level observable download state so preemptive Settings downloads
// survive closing & reopening the Settings sheet cleanly.
let downloadState: ModelDownloadState = {
  status: 'idle',
  tier: null,
  progress: null,
  detail: null,
  error: null,
};
let activeDownloadAbort: AbortController | null = null;
const downloadListeners = new Set<(state: ModelDownloadState) => void>();

function emitDownloadState(next: ModelDownloadState): void {
  downloadState = next;
  for (const listener of downloadListeners) {
    listener(next);
  }
}

function getTestPreloadHook(): ModelPreloadTestHookFn | undefined {
  if (typeof window === 'undefined') return undefined;
  const hook = (
    window as unknown as {
      __STORYTAPE_CHAPTER_TITLE_TEST_HOOK__?: {
        preloadModel?: ModelPreloadTestHookFn;
      };
    }
  ).__STORYTAPE_CHAPTER_TITLE_TEST_HOOK__;
  return typeof hook?.preloadModel === 'function' ? hook.preloadModel : undefined;
}

function createEmptyTiersRecord(): Record<
  OnDeviceAsrModelTier,
  OnDeviceAiTierCacheInfo
> {
  return {
    compact: { cached: false, entryCount: 0, bytes: 0 },
    balanced: { cached: false, entryCount: 0, bytes: 0 },
    accurate: { cached: false, entryCount: 0, bytes: 0 },
    turbo: { cached: false, entryCount: 0, bytes: 0 },
  };
}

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
    if (msg.type === 'result' && pending.kind === 'transcribe') {
      pending.resolve({
        transcript: msg.transcript,
        chunks: msg.chunks ?? [],
        detectedLanguage: msg.detectedLanguage,
      });
    } else if (msg.type === 'preloaded' && pending.kind === 'preload') {
      pending.resolve();
    } else if (msg.type === 'error') {
      pending.reject(new Error(msg.message));
    } else {
      pending.reject(new Error('Unexpected response from on-device voice worker.'));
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
      kind: 'transcribe',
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

/**
 * Pre-downloads and caches a Whisper voice model tier in the Dedicated Web Worker.
 */
export function preloadWhisperModel(
  modelTier: OnDeviceAsrModelTier,
  options: {
    signal?: AbortSignal;
    onProgress?: (event: WhisperProgressEvent) => void;
  } = {},
): Promise<void> {
  if (options.signal?.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }

  const testHook = getTestPreloadHook();
  if (testHook) {
    return testHook(modelTier, options);
  }

  const worker = ensureWorker();
  const requestId = nextRequestId++;

  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      pendingRequests.delete(requestId);
      reject(new DOMException('Aborted', 'AbortError'));
    };

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    pendingRequests.set(requestId, {
      kind: 'preload',
      resolve: () => {
        options.signal?.removeEventListener('abort', onAbort);
        resolve();
      },
      reject: (err) => {
        options.signal?.removeEventListener('abort', onAbort);
        reject(err);
      },
      onProgress: options.onProgress,
    });

    const payload: WhisperWorkerRequest = {
      type: 'preload',
      requestId,
      modelTier,
    };
    worker.postMessage(payload);
  });
}

export function getModelDownloadState(): ModelDownloadState {
  return downloadState;
}

export function subscribeModelDownloadState(
  listener: (state: ModelDownloadState) => void,
): () => void {
  downloadListeners.add(listener);
  return () => {
    downloadListeners.delete(listener);
  };
}

/**
 * Starts a preemptive model download (e.g. from Studio Settings -> App) and
 * publishes live progress to all mounted listeners.
 */
export function startModelPreload(
  modelTier: OnDeviceAsrModelTier,
  callbacks?: {
    onCompleted?: (tier: OnDeviceAsrModelTier) => void;
    onError?: (message: string) => void;
  },
): Promise<boolean> {
  // Abort any previous in-flight preload cleanly
  if (activeDownloadAbort) {
    activeDownloadAbort.abort();
    activeDownloadAbort = null;
  }

  const spec = ASR_MODEL_SPECS[modelTier] ?? ASR_MODEL_SPECS.balanced;
  const controller = new AbortController();
  activeDownloadAbort = controller;

  emitDownloadState({
    status: 'downloading',
    tier: modelTier,
    progress: 0,
    detail: `Preparing ${spec.label} (${spec.approxSizeLabel})…`,
    error: null,
  });

  return preloadWhisperModel(modelTier, {
    signal: controller.signal,
    onProgress: (ev) => {
      if (controller.signal.aborted) return;
      const nextProgress =
        typeof ev.progress === 'number'
          ? ev.progress
          : downloadState.progress;
      const detail =
        ev.phase === 'transcribing'
          ? `Finalizing ${spec.label} offline cache…`
          : ev.detail || `Downloading ${spec.label} (${spec.approxSizeLabel})…`;
      emitDownloadState({
        status: 'downloading',
        tier: modelTier,
        progress: nextProgress,
        detail,
        error: null,
      });
    },
  })
    .then(() => {
      if (controller.signal.aborted) return false;
      if (activeDownloadAbort === controller) {
        activeDownloadAbort = null;
      }
      emitDownloadState({
        status: 'ready',
        tier: modelTier,
        progress: 1,
        detail: `${spec.label} is ready offline.`,
        error: null,
      });
      callbacks?.onCompleted?.(modelTier);
      return true;
    })
    .catch((err) => {
      if (
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === 'AbortError')
      ) {
        return false;
      }
      if (activeDownloadAbort === controller) {
        activeDownloadAbort = null;
      }
      const msg =
        err instanceof Error ? err.message : `Failed to download ${spec.label}.`;
      emitDownloadState({
        status: 'error',
        tier: modelTier,
        progress: null,
        detail: null,
        error: msg,
      });
      callbacks?.onError?.(msg);
      return false;
    });
}

export function cancelModelPreload(): void {
  if (activeDownloadAbort) {
    activeDownloadAbort.abort();
    activeDownloadAbort = null;
  }
  // Terminate the worker so an active HuggingFace fetch stream actually stops
  if (!getTestPreloadHook()) {
    disposeWhisperWorker();
  }
  emitDownloadState({
    status: 'idle',
    tier: null,
    progress: null,
    detail: null,
    error: null,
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

function getRequestUrl(entry: Request | string): string {
  return typeof entry === 'string' ? entry : entry.url ?? '';
}

export async function getOnDeviceAiCacheSummary(): Promise<OnDeviceAiCacheSummary> {
  const tiers = createEmptyTiersRecord();
  if (typeof caches === 'undefined') {
    return { cached: false, entryCount: 0, totalBytes: 0, tiers };
  }
  try {
    const hasTransformers = await caches.has(TRANSFORMERS_CACHE_NAME);
    if (!hasTransformers) {
      return { cached: false, entryCount: 0, totalBytes: 0, tiers };
    }
    const cache = await caches.open(TRANSFORMERS_CACHE_NAME);
    const keys = (await cache.keys()) as Array<Request | string>;
    let totalBytes = 0;

    for (const key of keys) {
      const url = getRequestUrl(key);
      let entryBytes = 0;
      if (typeof cache.match === 'function') {
        try {
          const resp = await cache.match(key);
          const lenHeader = resp?.headers?.get?.('content-length');
          const parsedLen = lenHeader ? Number(lenHeader) : NaN;
          if (Number.isFinite(parsedLen) && parsedLen > 0) {
            entryBytes = parsedLen;
          }
        } catch {
          // ignore header inspection errors
        }
      }
      totalBytes += entryBytes;

      for (const tier of ALL_MODEL_TIERS) {
        const modelId = ASR_MODEL_SPECS[tier].modelId;
        if (url.includes(modelId)) {
          tiers[tier].entryCount += 1;
          tiers[tier].bytes += entryBytes;
          tiers[tier].cached = true;
          break;
        }
      }
    }

    return {
      cached: keys.length > 0,
      entryCount: keys.length,
      totalBytes,
      tiers,
    };
  } catch {
    return { cached: false, entryCount: 0, totalBytes: 0, tiers };
  }
}

export async function clearOnDeviceAiModelCache(): Promise<boolean> {
  cancelModelPreload();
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
