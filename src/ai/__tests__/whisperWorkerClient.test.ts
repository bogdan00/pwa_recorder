import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearOnDeviceAiModelCache,
  getOnDeviceAiCacheSummary,
} from '../whisperWorkerClient';

describe('whisperWorkerClient cache helpers', () => {
  const originalCaches = globalThis.caches;

  afterEach(() => {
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
    expect(await getOnDeviceAiCacheSummary()).toEqual({
      cached: false,
      entryCount: 0,
    });
  });

  it('reports cached entries and deletes both model and runtime caches on clear', async () => {
    const store = new Map<string, string[]>([
      ['transformers-cache', ['config.json', 'encoder_model_quantized.onnx']],
      ['on-device-ai-runtime', ['ort-wasm-simd-threaded.wasm']],
    ]);

    Object.defineProperty(globalThis, 'caches', {
      value: {
        has: vi.fn(async (name: string) => store.has(name)),
        open: vi.fn(async (name: string) => ({
          keys: vi.fn(async () => store.get(name) ?? []),
        })),
        delete: vi.fn(async (name: string) => store.delete(name)),
      },
      configurable: true,
      writable: true,
    });

    expect(await getOnDeviceAiCacheSummary()).toEqual({
      cached: true,
      entryCount: 2,
    });

    const cleared = await clearOnDeviceAiModelCache();
    expect(cleared).toBe(true);
    expect(store.size).toBe(0);
    expect(await getOnDeviceAiCacheSummary()).toEqual({
      cached: false,
      entryCount: 0,
    });
  });
});
