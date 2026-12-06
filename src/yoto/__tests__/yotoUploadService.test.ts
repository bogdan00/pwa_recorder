import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BookProject, Recording } from '../../types/models';
import {
  getProject,
  listProjectRecordings,
  putProject,
  putProjectCover,
  putRecording,
  putRecordingBlob,
} from '../../storage/db';
import { yotoAuth } from '../yotoAuth';
import {
  YOTO_MYO_MAX_TRACKS,
  YOTO_MYO_MAX_TRACK_BYTES,
  YOTO_MYO_MAX_TRACK_DURATION_MS,
  normalizeAudioContentType,
  uploadBookToYoto,
  validateYotoMyoLimits,
} from '../yotoUploadService';

function makeBook(overrides?: Partial<BookProject>): BookProject {
  return {
    id: 'book-yoto-1',
    title: 'Bedtime Adventures',
    author: 'Grandma',
    narrator: 'Grandma',
    dedicatedTo: 'Leo',
    description: 'Cozy stories',
    language: 'en',
    tags: [],
    coverColor: '#3D6352',
    hasCover: true,
    syncStatus: 'local_only',
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

function makeRec(overrides?: Partial<Recording>): Recording {
  return {
    id: 'rec-1',
    projectId: 'book-yoto-1',
    name: 'Chapter 1',
    notes: '',
    orderIndex: 0,
    durationMs: 12_000,
    mimeType: 'audio/mp4; codecs="mp4a.40.2"',
    extension: 'm4a',
    sampleRate: 48000,
    bitrateKbps: 128,
    channels: 1,
    fileSizeBytes: 1024,
    peaks: [0.2, 0.5],
    syncStatus: 'local_only',
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

describe('yotoUploadService', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.localStorage.setItem(
      'storytape.yotoAuth.v1',
      JSON.stringify({
        accessToken: 'valid-yoto-token',
        refreshToken: 'refresh-1',
        expiresAt: Date.now() + 3600_000,
        connectedAt: Date.now(),
      }),
    );
    yotoAuth.reloadFromStorage();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('normalizes audio MIME types by stripping codec parameters', () => {
    expect(normalizeAudioContentType('audio/mp4; codecs="mp4a.40.2"', 'm4a')).toBe(
      'audio/mp4',
    );
    expect(normalizeAudioContentType('audio/x-m4a', 'm4a')).toBe('audio/mp4');
    expect(normalizeAudioContentType('audio/webm;codecs=opus', 'webm')).toBe(
      'audio/webm',
    );
    expect(normalizeAudioContentType('', 'wav')).toBe('audio/wav');
  });

  it('flags Yoto MYO track count, per-track size/duration, and total size caps', () => {
    const oversized = [
      makeRec({
        id: 'big',
        name: 'Epic Chapter',
        fileSizeBytes: YOTO_MYO_MAX_TRACK_BYTES + 1,
        durationMs: YOTO_MYO_MAX_TRACK_DURATION_MS + 1000,
      }),
    ];
    const warnings = validateYotoMyoLimits(oversized);
    expect(warnings.map((w) => w.code)).toContain('track_too_large');
    expect(warnings.map((w) => w.code)).toContain('track_too_long');

    const many = Array.from({ length: YOTO_MYO_MAX_TRACKS + 1 }, (_, i) =>
      makeRec({ id: `r-${i}`, orderIndex: i, fileSizeBytes: 1000 }),
    );
    expect(validateYotoMyoLimits(many).map((w) => w.code)).toContain(
      'too_many_tracks',
    );
  });

  it('uploads cover + chapters, persists yotoCardId & chapter sha256, and skips unchanged chapters on update', async () => {
    const book = makeBook();
    const ch1 = makeRec({ id: 'rec-1', name: 'Chapter 1', orderIndex: 0 });
    await putProject(book);
    await putProjectCover(book.id, new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }));
    await putRecording(ch1);
    await putRecordingBlob(ch1.id, new Blob([new Uint8Array([10, 20, 30])], { type: 'audio/mp4' }));

    let uploadUrlCalls = 0;
    let putAudioCalls = 0;
    const contentPayloads: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();

      if (url.includes('/media/coverImage/user/me/upload') && method === 'POST') {
        return new Response(
          JSON.stringify({
            coverImage: {
              mediaId: 'cover-id-1',
              mediaUrl: 'https://card-content.aws.fooropa.com/pub/cover-id-1',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.includes('/media/displayIcons/user/me/upload') && method === 'POST') {
        return new Response(
          JSON.stringify({
            displayIcon: {
              mediaId: 'cover-icon-16x16',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.includes('/media/transcode/audio/uploadUrl') && method === 'GET') {
        uploadUrlCalls += 1;
        return new Response(
          JSON.stringify({
            upload: {
              uploadUrl: `https://uploads.yotoplay.test/put-${uploadUrlCalls}`,
              uploadId: `upload-${uploadUrlCalls}`,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.startsWith('https://uploads.yotoplay.test/put-') && method === 'PUT') {
        putAudioCalls += 1;
        return new Response(null, { status: 200 });
      }

      if (url.includes('/media/upload/upload-') && method === 'GET') {
        const match = url.match(/upload-(\d+)/);
        const idx = match ? match[1] : '1';
        return new Response(
          JSON.stringify({
            transcode: {
              transcodedSha256: `sha256-chapter-${idx}`,
              transcodedInfo: {
                duration: 12,
                fileSize: 1024,
                channels: 'mono',
                format: 'aac',
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.endsWith('/content/CARD1') && method === 'GET') {
        return new Response(
          JSON.stringify({
            card: {
              cardId: 'CARD1',
              userId: 'auth0|user-1',
              createdAt: '2026-11-30T00:00:00.000Z',
              title: 'Bedtime Adventures',
              content: {
                chapters: [
                  {
                    key: '01',
                    title: 'Chapter 1',
                    overlayLabel: '1',
                    display: { icon16x16: 'yoto:#custom-icon-preserved' },
                    tracks: [
                      {
                        key: '01',
                        title: 'Chapter 1',
                        trackUrl: 'yoto:#sha256-chapter-1',
                        duration: 12,
                        fileSize: 1024,
                        format: 'aac',
                        type: 'audio',
                        overlayLabel: '1',
                        display: { icon16x16: 'yoto:#custom-icon-preserved' },
                      },
                    ],
                  },
                ],
              },
              metadata: {
                cover: { imageL: 'https://card-content.aws.fooropa.com/pub/cover-id-1' },
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.endsWith('/content') && method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
        contentPayloads.push(body);
        return new Response(
          JSON.stringify({
            card: {
              ...body,
              cardId: (body.cardId as string) || 'CARD1',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response('Not Found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    // 1. Initial upload
    const first = await uploadBookToYoto({
      project: book,
      recordings: [ch1],
    });
    expect(first).toEqual({
      cardId: 'CARD1',
      updatedExisting: false,
      uploadedChapters: 1,
      reusedChapters: 0,
      totalChapters: 1,
    });
    expect(uploadUrlCalls).toBe(1);
    expect(putAudioCalls).toBe(1);

    const firstBody = contentPayloads[0] as {
      content: { chapters: Array<{ display: { icon16x16: string } }> };
    };
    expect(firstBody.content.chapters[0].display.icon16x16).toBe(
      'yoto:#cover-icon-16x16',
    );

    const savedProject = await getProject(book.id);
    expect(savedProject?.yotoCardId).toBe('CARD1');

    // 2. Add Chapter 2 and update in place — Chapter 1 must be reused without re-uploading!
    const ch2 = makeRec({ id: 'rec-2', name: 'Chapter 2', orderIndex: 1 });
    await putRecording(ch2);
    await putRecordingBlob(ch2.id, new Blob([new Uint8Array([40, 50, 60])], { type: 'audio/mp4' }));
    const updatedRecs = await listProjectRecordings(book.id);

    const second = await uploadBookToYoto({
      project: savedProject!,
      recordings: updatedRecs,
      targetCardId: savedProject!.yotoCardId,
    });

    expect(second).toEqual({
      cardId: 'CARD1',
      updatedExisting: true,
      uploadedChapters: 1,
      reusedChapters: 1,
      totalChapters: 2,
    });
    // Only Chapter 2 triggered a new uploadUrl + PUT!
    expect(uploadUrlCalls).toBe(2);
    expect(putAudioCalls).toBe(2);

    // Second POST /content must include cardId, userId, preserve Chapter 1's custom icon,
    // and use the auto-converted cover icon for Chapter 2
    const updateBody = contentPayloads[1] as {
      cardId?: string;
      userId?: string;
      content: { chapters: Array<{ display: { icon16x16: string } }> };
    };
    expect(updateBody.cardId).toBe('CARD1');
    expect(updateBody.userId).toBe('auth0|user-1');
    expect(updateBody.content.chapters).toHaveLength(2);
    expect(updateBody.content.chapters[0].display.icon16x16).toBe(
      'yoto:#custom-icon-preserved',
    );
    expect(updateBody.content.chapters[1].display.icon16x16).toBe(
      'yoto:#cover-icon-16x16',
    );

    // 3. Reorder & rename existing chapters (bumping updatedAt) -> ZERO redundant audio uploads!
    const refreshed = await listProjectRecordings(book.id);
    const reorderedAndRenamed = [
      {
        ...refreshed[1],
        name: 'Chapter 2 (Moved First)',
        orderIndex: 0,
        updatedAt: Date.now() + 5000,
      },
      {
        ...refreshed[0],
        name: 'Chapter 1 (Moved Second)',
        orderIndex: 1,
        updatedAt: Date.now() + 5000,
      },
    ];
    for (const r of reorderedAndRenamed) {
      await putRecording(r);
    }

    const third = await uploadBookToYoto({
      project: savedProject!,
      recordings: reorderedAndRenamed,
      targetCardId: savedProject!.yotoCardId,
    });

    expect(third).toEqual({
      cardId: 'CARD1',
      updatedExisting: true,
      uploadedChapters: 0,
      reusedChapters: 2,
      totalChapters: 2,
    });
    expect(uploadUrlCalls).toBe(2);
    expect(putAudioCalls).toBe(2);

    const thirdBody = contentPayloads[2] as {
      content: { chapters: Array<{ title: string }> };
    };
    expect(thirdBody.content.chapters.map((c) => c.title)).toEqual([
      'Chapter 2 (Moved First)',
      'Chapter 1 (Moved Second)',
    ]);
  });

  it('uses canonical audioMime table (.aac -> audio/aac), preserves hydrated cloud_only chapter fields, sanitizes filenames, and falls back to book-cover for non-ASCII iconSlug', async () => {
    expect(normalizeAudioContentType('', 'aac')).toBe('audio/aac');
    expect(normalizeAudioContentType('audio/x-wav', 'wav')).toBe('audio/wav');
    expect(normalizeAudioContentType('audio/mp3', 'mp3')).toBe('audio/mpeg');
    expect(normalizeAudioContentType('audio/x-m4a', 'm4a')).toBe('audio/mp4');

    const book = makeBook({
      id: 'book-yoto-hydrate',
      title: 'Приключения', // pure non-ASCII -> iconSlug must fall back to 'book-cover'
      hasCover: true,
    });
    const cloudRec = makeRec({
      id: 'rec-yoto-cloud',
      projectId: book.id,
      name: 'Chapter 1: Wild / Forest?',
      durationMs: 0,
      peaks: [],
      syncStatus: 'cloud_only',
    });
    await putProject(book);
    await putProjectCover(book.id, new Blob(['fake-jpg'], { type: 'image/jpeg' }));
    await putRecording(cloudRec);

    let capturedIconUrl = '';
    let capturedAudioFilename = '';

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/media/coverImage/user/me/upload')) {
        return new Response(
          JSON.stringify({ coverImage: { mediaUrl: 'https://yoto.cdn/cover.jpg' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/media/displayIcons/user/me/upload')) {
        capturedIconUrl = url;
        return new Response(
          JSON.stringify({ displayIcon: { mediaId: 'icon-1' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/media/transcode/audio/uploadUrl')) {
        capturedAudioFilename = new URL(url).searchParams.get('filename') || '';
        return new Response(
          JSON.stringify({ upload: { uploadUrl: 'https://s3.yoto/up', uploadId: 'up-1' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.startsWith('https://s3.yoto/up')) {
        return new Response('', { status: 200 });
      }
      if (url.includes('/media/upload/up-1/transcoded')) {
        return new Response(
          JSON.stringify({
            transcode: {
              transcodedSha256: 'sha-hydrated-1',
              transcodedInfo: { duration: 12, fileSize: 1000, format: 'aac', channels: 'mono' },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/content')) {
        return new Response(
          JSON.stringify({ card: { cardId: 'card-hydrated-1', title: book.title } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    await uploadBookToYoto({
      project: book,
      recordings: [cloudRec],
      loudnorm: false,
      ensureRecordingBlob: async (r) => {
        const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/mp4' });
        await putRecordingBlob(r.id, blob);
        // Simulate downloadCloudRecording hydrating syncStatus, durationMs, peaks & name
        await putRecording({
          ...r,
          name: 'Hydrated: Chapter / 1',
          durationMs: 12345,
          peaks: [0.4, 0.7],
          syncStatus: 'synced',
        });
        return blob;
      },
    });

    // Non-ASCII title fell back cleanly to 'book-cover' instead of '-'
    expect(capturedIconUrl).toContain('filename=book-cover');
    // Filename was sanitized (no ':' or '/')
    expect(capturedAudioFilename).toBe('Hydrated Chapter 1.m4a');

    // Hydrated recording fields MUST be preserved alongside Yoto cache!
    const [savedRec] = await listProjectRecordings(book.id);
    expect(savedRec.syncStatus).toBe('synced');
    expect(savedRec.durationMs).toBe(12345);
    expect(savedRec.peaks).toEqual([0.4, 0.7]);
    expect(savedRec.name).toBe('Hydrated: Chapter / 1');
    expect(savedRec.yotoTranscodedSha256).toBe('sha-hydrated-1');
  });

  it('reuses already-checkpointed chapters on retry after partial failure even when called with stale React prop recordings', async () => {
    const book = makeBook({ id: 'book-yoto-retry', hasCover: false });
    const ch1 = makeRec({ id: 'rec-retry-1', projectId: book.id, name: 'Chapter 1', orderIndex: 0 });
    const ch2 = makeRec({ id: 'rec-retry-2', projectId: book.id, name: 'Chapter 2', orderIndex: 1 });
    await putProject(book);
    await putRecording(ch1, new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/mp4' }));
    await putRecording(ch2, new Blob([new Uint8Array([4, 5, 6])], { type: 'audio/mp4' }));

    let putCalls = 0;
    let shouldFailCh2 = true;

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();

      if (url.includes('/media/transcode/audio/uploadUrl') && method === 'GET') {
        const parsed = new URL(url);
        const filename = parsed.searchParams.get('filename') || '';
        const id = filename.includes('Chapter 2') ? 'u-ch2' : 'u-ch1';
        return new Response(
          JSON.stringify({
            upload: { uploadUrl: `https://uploads.yotoplay.test/${id}`, uploadId: id },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.startsWith('https://uploads.yotoplay.test/') && method === 'PUT') {
        putCalls += 1;
        if (url.endsWith('/u-ch2') && shouldFailCh2) {
          shouldFailCh2 = false;
          throw new TypeError('Failed to fetch');
        }
        return new Response(null, { status: 200 });
      }
      if (url.includes('/media/upload/') && method === 'GET') {
        const id = url.includes('u-ch2') ? 'sha-retry-2' : 'sha-retry-1';
        return new Response(
          JSON.stringify({
            transcode: {
              transcodedSha256: id,
              transcodedInfo: { duration: 12, fileSize: 1024, channels: 'mono', format: 'aac' },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/content') && method === 'POST') {
        return new Response(
          JSON.stringify({ card: { cardId: 'CARD-RETRY', title: book.title } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    // Attempt 1: Chapter 1 succeeds & checkpoints to IndexedDB, Chapter 2 fails mid-upload
    await expect(
      uploadBookToYoto({ project: book, recordings: [ch1, ch2] }),
    ).rejects.toThrow(/Failed to fetch/);
    expect(putCalls).toBe(2); // ch1 PUT ok + ch2 PUT threw

    // Attempt 2: Caller retries passing the EXACT SAME stale [ch1, ch2] objects (without yotoTranscodedSha256)
    // uploadBookToYoto MUST re-read IndexedDB and reuse Chapter 1 with ZERO redundant upload!
    const retryRes = await uploadBookToYoto({
      project: book,
      recordings: [ch1, ch2],
    });
    expect(retryRes).toEqual({
      cardId: 'CARD-RETRY',
      updatedExisting: false,
      uploadedChapters: 1,
      reusedChapters: 1,
      totalChapters: 2,
    });
    expect(putCalls).toBe(3); // ONLY ch2 retried — ch1 was NOT re-uploaded!
  });
});

