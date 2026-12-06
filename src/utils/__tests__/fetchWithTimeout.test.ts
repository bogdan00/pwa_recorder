import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchWithTimeout } from '../fetchWithTimeout';

describe('fetchWithTimeout', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('aborts hung requests after timeoutMs and throws a descriptive timeout error', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const pending = fetchWithTimeout(
      'https://example.test/api',
      { method: 'POST' },
      { timeoutMs: 20_000, label: 'Auth refresh' },
    );
    const assertion = expect(pending).rejects.toThrow(
      /Auth refresh timed out after 20s/i,
    );

    await vi.advanceTimersByTimeAsync(20_500);
    await assertion;
  });

  it('preserves caller-initiated AbortError cancellation without misreporting a timeout', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Upload cancelled', 'AbortError'));
        });
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const callerController = new AbortController();
    const pending = fetchWithTimeout(
      'https://example.test/upload',
      { method: 'PUT', signal: callerController.signal },
      { timeoutMs: 60_000, label: 'Yoto audio upload' },
    );

    callerController.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('rejects immediately without calling fetch when caller signal is already aborted', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const callerController = new AbortController();
    callerController.abort();

    await expect(
      fetchWithTimeout(
        'https://example.test/upload',
        { method: 'GET', signal: callerController.signal },
        10_000,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
