import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cancelModelPreload,
  clearOnDeviceAiModelCache,
  getModelDownloadState,
  getOnDeviceAiCacheSummary,
  startModelPreload,
  subscribeModelDownloadState,
  type ModelDownloadState,
} from '../whisperWorkerClient';

describe('whisperWorkerClient cache & preload helpers', () => {
  const originalCaches = globalThis.caches;

  afterEach(() => {
    cancelModelPreload();
    delete (
      window as unknown as {
        __STORYTAPE_CHAPTER_TITLE_TEST_HOOK__?: unknown;
      }
    ).__STORYTAPE_CHAPTER_TITLE_TEST_HOOK__;
    Object.defineProperty(globalThis, 'caches', {
      value: originalCaches,
      configurable: true,
      writable: true,
    });
    vi.restoreAllMocks();
  });

  it('reports uncached when Cache Storage is unavailable or empty', async () => {
    Object.defineProperty(globalThis, 'caches', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    const summary = await getOnDeviceAiCacheSummary();
    expect(summary.cached).toBe(false);
    expect(summary.entryCount).toBe(0);
    expect(summary.totalBytes).toBe(0);
    expect(summary.tiers.balanced.cached).toBe(false);
    expect(summary.tiers.accurate.cached).toBe(false);
  });

  it('tracks per-tier cached models, byte totals, and deletes both caches on clear', async () => {
    const urls = [
      {
        url: 'https://huggingface.co/onnx-community/whisper-small/resolve/main/config.json',
        bytes: 1024,
      },
      {
        url: 'https://huggingface.co/onnx-community/whisper-small/resolve/main/onnx/encoder_model_quantized.onnx',
        bytes: 88_000_000,
      },
    ];
    const store = new Map<string, Array<{ url: string; bytes: number }>>([
      ['transformers-cache', urls],
      [
        'on-device-ai-runtime',
        [{ url: 'ort-wasm-simd-threaded.wasm', bytes: 20_000_000 }],
      ],
    ]);

    Object.defineProperty(globalThis, 'caches', {
      value: {
        has: vi.fn(async (name: string) => store.has(name)),
        open: vi.fn(async (name: string) => ({
          keys: vi.fn(async () =>
            (store.get(name) ?? []).map((e) => ({ url: e.url })),
          ),
          match: vi.fn(async (req: { url: string }) => {
            const found = (store.get(name) ?? []).find((e) => e.url === req.url);
            if (!found) return undefined;
            return {
              headers: {
                get: (h: string) =>
                  h.toLowerCase() === 'content-length'
                    ? String(found.bytes)
                    : null,
              },
            };
          }),
        })),
        delete: vi.fn(async (name: string) => store.delete(name)),
      },
      configurable: true,
      writable: true,
    });

    const summary = await getOnDeviceAiCacheSummary();
    expect(summary.cached).toBe(true);
    expect(summary.entryCount).toBe(2);
    expect(summary.totalBytes).toBe(88_001_024);
    expect(summary.tiers.accurate).toEqual({
      cached: true,
      entryCount: 2,
      bytes: 88_001_024,
    });
    expect(summary.tiers.balanced.cached).toBe(false);
    expect(summary.tiers.compact.cached).toBe(false);

    const cleared = await clearOnDeviceAiModelCache();
    expect(cleared).toBe(true);
    expect(store.size).toBe(0);
    const afterClear = await getOnDeviceAiCacheSummary();
    expect(afterClear.cached).toBe(false);
    expect(afterClear.tiers.accurate.cached).toBe(false);
  });

  it('publishes live preload progress, completion, and supports cancellation', async () => {
    const observed: ModelDownloadState[] = [];
    const unsub = subscribeModelDownloadState((s) => observed.push(s));

    let resolveHook!: () => void;
    let hookSignal: AbortSignal | undefined;

    (
      window as unknown as {
        __STORYTAPE_CHAPTER_TITLE_TEST_HOOK__?: {
          preloadModel?: (
            tier: string,
            opts: {
              signal?: AbortSignal;
              onProgress?: (ev: {
                phase: 'downloading' | 'loading' | 'transcribing';
                progress?: number;
                detail?: string;
              }) => void;
            },
          ) => Promise<void>;
        };
      }
    ).__STORYTAPE_CHAPTER_TITLE_TEST_HOOK__ = {
      preloadModel: (_tier, opts) => {
        hookSignal = opts.signal;
        opts.onProgress?.({
          phase: 'downloading',
          progress: 0.42,
          detail: 'Downloading Whisper Small…',
        });
        return new Promise<void>((resolve, reject) => {
          resolveHook = resolve;
          opts.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      },
    };

    const onCompleted = vi.fn();
    const run1 = startModelPreload('accurate', { onCompleted });

    expect(getModelDownloadState().status).toBe('downloading');
    expect(getModelDownloadState().tier).toBe('accurate');
    expect(getModelDownloadState().progress).toBe(0.42);

    resolveHook();
    expect(await run1).toBe(true);
    expect(onCompleted).toHaveBeenCalledWith('accurate');
    expect(getModelDownloadState().status).toBe('ready');

    // Now test cancellation mid-download
    const run2 = startModelPreload('turbo');
    expect(getModelDownloadState().status).toBe('downloading');
    expect(getModelDownloadState().tier).toBe('turbo');
    cancelModelPreload();
    expect(hookSignal?.aborted).toBe(true);
    expect(await run2).toBe(false);
    expect(getModelDownloadState().status).toBe('idle');

    unsub();
    expect(observed.length).toBeGreaterThanOrEqual(4);
  });
});
