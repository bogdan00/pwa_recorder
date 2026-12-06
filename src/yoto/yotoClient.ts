import {
  DEFAULT_METADATA_FETCH_TIMEOUT_MS,
  computeScaledUploadTimeoutMs,
  fetchWithTimeout,
} from '../utils/fetchWithTimeout';
import { yotoAuth } from './yotoAuth';

export const YOTO_API_BASE = 'https://api.yotoplay.com';
export const YOTO_DEFAULT_TRACK_ICON =
  'yoto:#aUm9i3ex3qqAMYBv-i-O-pYMKuMJGICtR3Vhf289u2Q';

export class YotoApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'YotoApiError';
    this.status = status;
    this.code = code;
  }
}

export interface YotoUploadUrlResponse {
  upload: {
    uploadUrl: string | null;
    uploadId: string;
  };
}

export interface YotoTranscodedInfo {
  duration?: number;
  fileSize?: number;
  channels?: 'mono' | 'stereo' | number;
  format?: string;
  metadata?: {
    title?: string;
  };
}

export interface YotoTranscodedAudio {
  transcodedSha256?: string;
  transcodedInfo?: YotoTranscodedInfo;
}

export interface YotoCoverUploadResponse {
  coverImage: {
    mediaId: string;
    mediaUrl: string;
  };
}

export interface YotoTrackPayload {
  key: string;
  title: string;
  trackUrl: string;
  duration: number;
  fileSize: number;
  channels?: 'mono' | 'stereo';
  format: string;
  type: 'audio' | 'stream';
  overlayLabel: string;
  uid?: string;
  display: {
    icon16x16: string | null;
  };
}

export interface YotoChapterPayload {
  key: string;
  title: string;
  overlayLabel: string;
  duration?: number;
  fileSize?: number;
  tracks: YotoTrackPayload[];
  display: {
    icon16x16: string | null;
  };
}

export interface YotoCardPayload {
  cardId?: string;
  userId?: string;
  createdAt?: string;
  updatedAt?: string;
  title: string;
  content: {
    chapters: YotoChapterPayload[];
    config?: Record<string, unknown>;
    playbackType?: 'linear' | 'interactive';
  };
  metadata?: {
    author?: string;
    readBy?: string;
    description?: string;
    category?: string;
    cover?: {
      imageL?: string;
    };
    media?: {
      duration: number;
      fileSize: number;
      readableFileSize?: number;
    };
    [key: string]: unknown;
  };
}

export interface YotoCardSummary {
  cardId: string;
  title: string;
  updatedAt?: string;
  metadata?: {
    cover?: {
      imageL?: string;
    };
  };
}

export interface YotoDeviceSummary {
  deviceId: string;
  name: string;
  description?: string;
  online: boolean;
  deviceType?: string;
}

export interface YotoDisplayIconUploadResponse {
  displayIcon: {
    mediaId: string;
    url?: string;
  };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('Upload cancelled', 'AbortError');
  }
}

async function parseErrorMessage(response: Response): Promise<{
  message: string;
  code?: string;
}> {
  const text = await response.text().catch(() => '');
  if (!text) {
    return { message: `Yoto API request failed (HTTP ${response.status})` };
  }
  try {
    const parsed = JSON.parse(text) as {
      error?: { message?: string; code?: string } | string;
      message?: string;
    };
    if (typeof parsed.error === 'object' && parsed.error) {
      return {
        message:
          parsed.error.message ||
          `Yoto API request failed (HTTP ${response.status})`,
        code: parsed.error.code,
      };
    }
    if (typeof parsed.message === 'string') {
      return { message: parsed.message };
    }
    if (typeof parsed.error === 'string') {
      return { message: parsed.error };
    }
  } catch {
    // plain text
  }
  return { message: text.slice(0, 240) };
}

async function isExpiredTokenResponse(response: Response): Promise<boolean> {
  if (response.status === 401) return true;
  if (response.status === 403) {
    // Yoto API returns 403 {"error":{"code":"unauthorized"}} for expired JWTs
    // (distinct from missing-scope 403s which use "forbidden")
    const cloned = response.clone();
    const { code } = await parseErrorMessage(cloned);
    return code === 'unauthorized';
  }
  return false;
}

async function authorizedFetch(
  url: string,
  init: RequestInit,
  explicitToken?: string,
): Promise<Response> {
  const token = explicitToken ?? (await yotoAuth.ensureValidAccessToken(false));
  if (!token) {
    throw new YotoApiError(
      'Not connected to Yoto. Please connect your Yoto account.',
      401,
      'unauthorized',
    );
  }

  const makeRequest = (bearer: string) =>
    fetchWithTimeout(
      url,
      {
        ...init,
        headers: {
          ...(init.headers as Record<string, string> | undefined),
          Authorization: `Bearer ${bearer}`,
        },
      },
      { timeoutMs: DEFAULT_METADATA_FETCH_TIMEOUT_MS, label: 'Yoto API request' },
    );

  let response = await makeRequest(token);

  // Retry once on 401 or 403 unauthorized after rotating refresh token
  if (!explicitToken && (await isExpiredTokenResponse(response))) {
    const refreshed = await yotoAuth.ensureValidAccessToken(true);
    if (refreshed) {
      response = await makeRequest(refreshed);
    }
  }

  if (!response.ok) {
    const { message, code } = await parseErrorMessage(response);
    throw new YotoApiError(message, response.status, code);
  }

  return response;
}

export async function getAudioUploadUrl(options?: {
  sha256?: string;
  filename?: string;
  signal?: AbortSignal;
}): Promise<{ uploadUrl: string | null; uploadId: string }> {
  const url = new URL(`${YOTO_API_BASE}/media/transcode/audio/uploadUrl`);
  if (options?.sha256) {
    url.searchParams.set('sha256', options.sha256);
  }
  if (options?.filename) {
    url.searchParams.set('filename', options.filename);
  }

  const response = await authorizedFetch(url.toString(), {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: options?.signal,
  });

  const data = (await response.json()) as YotoUploadUrlResponse;
  if (!data?.upload?.uploadId) {
    throw new YotoApiError('Yoto did not return an audio uploadId.', 502);
  }
  return {
    uploadUrl: data.upload.uploadUrl ?? null,
    uploadId: data.upload.uploadId,
  };
}

export async function uploadAudioBinary(
  uploadUrl: string,
  blob: Blob,
  contentType: string,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  const response = await fetchWithTimeout(
    uploadUrl,
    {
      method: 'PUT',
      headers: {
        'Content-Type': contentType,
      },
      body: blob,
      signal,
    },
    {
      timeoutMs: computeScaledUploadTimeoutMs(blob.size),
      label: 'Yoto audio upload',
    },
  );

  if (!response.ok) {
    const { message, code } = await parseErrorMessage(response);
    throw new YotoApiError(
      `Failed to upload audio file: ${message}`,
      response.status,
      code,
    );
  }
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Upload cancelled', 'AbortError'));
      return;
    }
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      reject(new DOMException('Upload cancelled', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function pollTranscodedAudio(
  uploadId: string,
  options?: {
    loudnorm?: boolean;
    signal?: AbortSignal;
    maxAttempts?: number;
    initialDelayMs?: number;
    maxDelayMs?: number;
  },
): Promise<{
  transcodedSha256: string;
  transcodedInfo?: YotoTranscodedInfo;
}> {
  const maxAttempts = options?.maxAttempts ?? 120;
  const initialDelayMs = options?.initialDelayMs ?? 500;
  const maxDelayMs = options?.maxDelayMs ?? 2000;
  const loudnorm = options?.loudnorm ? 'true' : 'false';
  const url = `${YOTO_API_BASE}/media/upload/${encodeURIComponent(uploadId)}/transcoded?loudnorm=${loudnorm}`;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    throwIfAborted(options?.signal);
    const response = await authorizedFetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: options?.signal,
    });
    const data = (await response.json()) as { transcode?: YotoTranscodedAudio };
    if (data?.transcode?.transcodedSha256) {
      return {
        transcodedSha256: data.transcode.transcodedSha256,
        transcodedInfo: data.transcode.transcodedInfo,
      };
    }
    const delay = Math.min(maxDelayMs, initialDelayMs + attempt * 150);
    await sleepWithAbort(delay, options?.signal);
  }

  throw new YotoApiError(
    'Timed out waiting for Yoto to finish transcoding audio.',
    504,
    'transcode_timeout',
  );
}

export async function uploadCoverImage(
  blob: Blob,
  signal?: AbortSignal,
): Promise<string> {
  const cleanType =
    blob.type && blob.type.startsWith('image/')
      ? blob.type.split(';')[0].trim()
      : 'image/jpeg';
  const url = `${YOTO_API_BASE}/media/coverImage/user/me/upload?autoconvert=true&coverType=default`;

  const response = await authorizedFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': cleanType,
      Accept: 'application/json',
    },
    body: blob,
    signal,
  });

  const data = (await response.json()) as YotoCoverUploadResponse;
  if (!data?.coverImage?.mediaUrl) {
    throw new YotoApiError('Yoto did not return a cover image URL.', 502);
  }
  return data.coverImage.mediaUrl;
}

/**
 * Uploads an image as a 16x16 pixel-art display icon for the Yoto Player LED matrix.
 * Returns a `yoto:#<mediaId>` reference.
 */
export async function uploadDisplayIcon(
  blob: Blob,
  filename = 'book-cover',
  signal?: AbortSignal,
): Promise<string> {
  const cleanType =
    blob.type && blob.type.startsWith('image/')
      ? blob.type.split(';')[0].trim()
      : 'image/png';
  const url = new URL(`${YOTO_API_BASE}/media/displayIcons/user/me/upload`);
  url.searchParams.set('autoConvert', 'true');
  url.searchParams.set('filename', filename.slice(0, 60));

  const response = await authorizedFetch(url.toString(), {
    method: 'POST',
    headers: {
      'Content-Type': cleanType,
      Accept: 'application/json',
    },
    body: blob,
    signal,
  });

  const data = (await response.json()) as YotoDisplayIconUploadResponse;
  const mediaId = data?.displayIcon?.mediaId;
  if (!mediaId) {
    throw new YotoApiError('Yoto did not return a display icon mediaId.', 502);
  }
  return `yoto:#${mediaId}`;
}

export async function listMyPlaylists(
  signal?: AbortSignal,
): Promise<YotoCardSummary[]> {
  const response = await authorizedFetch(`${YOTO_API_BASE}/content/mine`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
  const data = (await response.json()) as { cards?: YotoCardSummary[] };
  return Array.isArray(data?.cards) ? data.cards : [];
}

export async function getPlaylist(
  cardId: string,
  signal?: AbortSignal,
): Promise<YotoCardPayload | null> {
  try {
    const response = await authorizedFetch(
      `${YOTO_API_BASE}/content/${encodeURIComponent(cardId)}`,
      {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal,
      },
    );
    const data = (await response.json()) as { card?: YotoCardPayload };
    return data?.card ?? null;
  } catch (err) {
    if (err instanceof YotoApiError && (err.status === 404 || err.status === 400)) {
      return null;
    }
    throw err;
  }
}

export async function savePlaylist(
  payload: YotoCardPayload,
  signal?: AbortSignal,
): Promise<{ cardId: string; card: YotoCardPayload }> {
  const response = await authorizedFetch(`${YOTO_API_BASE}/content`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
    signal,
  });
  const data = (await response.json()) as { card?: YotoCardPayload };
  const card = data?.card;
  const cardId = card?.cardId || payload.cardId;
  if (!cardId) {
    throw new YotoApiError('Yoto did not return a playlist cardId.', 502);
  }
  return { cardId, card: card ?? { ...payload, cardId } };
}

export async function deletePlaylist(
  cardId: string,
  signal?: AbortSignal,
): Promise<void> {
  await authorizedFetch(
    `${YOTO_API_BASE}/content/${encodeURIComponent(cardId)}`,
    {
      method: 'DELETE',
      headers: { Accept: 'application/json' },
      signal,
    },
  );
}

export async function listMyDevices(
  signal?: AbortSignal,
): Promise<YotoDeviceSummary[]> {
  const response = await authorizedFetch(
    `${YOTO_API_BASE}/device-v2/devices/mine`,
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    },
  );
  const data = (await response.json()) as {
    devices?: Array<{
      deviceId?: string;
      name?: string;
      description?: string;
      online?: boolean;
      deviceType?: string;
    }>;
  };
  if (!Array.isArray(data?.devices)) return [];
  return data.devices
    .filter((d): d is typeof d & { deviceId: string } => Boolean(d.deviceId))
    .map((d) => ({
      deviceId: d.deviceId,
      name: d.name?.trim() || d.description?.trim() || 'Yoto Player',
      description: d.description,
      online: Boolean(d.online),
      deviceType: d.deviceType,
    }));
}

export async function playCardOnDevice(
  deviceId: string,
  cardId: string,
  options?: { chapterKey?: string; trackKey?: string; signal?: AbortSignal },
): Promise<void> {
  const body: Record<string, unknown> = {
    uri: `https://yoto.io/${cardId}`,
  };
  if (options?.chapterKey) body.chapterKey = options.chapterKey;
  if (options?.trackKey) body.trackKey = options.trackKey;

  await authorizedFetch(
    `${YOTO_API_BASE}/device-v2/${encodeURIComponent(deviceId)}/command/card/start`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: options?.signal,
    },
  );
}

export async function stopDevicePlayback(
  deviceId: string,
  signal?: AbortSignal,
): Promise<void> {
  await authorizedFetch(
    `${YOTO_API_BASE}/device-v2/${encodeURIComponent(deviceId)}/command/card/stop`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({}),
      signal,
    },
  );
}
