/**
 * Shared timeout-bounded `fetch()` wrapper with external `AbortSignal` composition.
 *
 * Prevents hung mobile cellular sockets from locking auth refresh promises,
 * Google Drive sync loops, or Yoto uploads indefinitely while preserving
 * caller-initiated `AbortError` cancellations cleanly.
 */
export const DEFAULT_AUTH_FETCH_TIMEOUT_MS = 20_000;
export const DEFAULT_METADATA_FETCH_TIMEOUT_MS = 30_000;
export const DEFAULT_BINARY_DOWNLOAD_TIMEOUT_MS = 180_000;

export function computeScaledUploadTimeoutMs(byteLength: number): number {
  // Minimum 2 minutes, scaled generously (~16 KB/s floor) for slow cellular uploads
  return Math.max(120_000, Math.ceil(byteLength / (16 * 1024)) * 1000);
}

export interface FetchWithTimeoutOptions {
  readonly timeoutMs: number;
  readonly label?: string;
}

export async function fetchWithTimeout(
  url: string,
  init: RequestInit | undefined,
  options: number | FetchWithTimeoutOptions,
): Promise<Response> {
  const timeoutMs = typeof options === 'number' ? options : options.timeoutMs;
  const label =
    typeof options === 'number' ? 'Network request' : (options.label ?? 'Network request');

  const externalSignal = init?.signal;
  if (externalSignal?.aborted) {
    throw externalSignal.reason instanceof Error
      ? externalSignal.reason
      : new DOMException('Request aborted', 'AbortError');
  }

  if (typeof AbortController === 'undefined') {
    return fetch(url, init);
  }

  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (timedOut) {
      throw new Error(
        `${label} timed out after ${Math.round(timeoutMs / 1000)}s. Please check your connection and try again.`,
      );
    }
    throw err;
  } finally {
    globalThis.clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}
