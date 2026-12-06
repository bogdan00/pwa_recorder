import type {
  BookProject,
  Recording,
  YotoTranscodedMeta,
} from '../types/models';
import { resolveCanonicalUploadContentType } from '../audio/audioMime';
import { preparePlayableAudioBlob } from '../player/playbackBlob';
import {
  getProject,
  getProjectCover,
  getRecording,
  getRecordingBlob,
  putProject,
  putRecording,
  putRecordingBlob,
} from '../storage/db';
import { blobToArrayBuffer } from '../utils/blob';
import { formatBookNarrators, sanitizeFileName } from '../utils/format';
import {
  YOTO_DEFAULT_TRACK_ICON,
  type YotoCardPayload,
  type YotoChapterPayload,
  getAudioUploadUrl,
  getPlaylist,
  pollTranscodedAudio,
  savePlaylist,
  uploadAudioBinary,
  uploadCoverImage,
  uploadDisplayIcon,
} from './yotoClient';

export const YOTO_MYO_MAX_TRACKS = 100;
export const YOTO_MYO_MAX_TRACK_BYTES = 100 * 1024 * 1024; // 100 MB
export const YOTO_MYO_MAX_TRACK_DURATION_MS = 60 * 60 * 1000; // 60 minutes
export const YOTO_MYO_MAX_TOTAL_BYTES = 500 * 1024 * 1024; // 500 MB

export interface YotoLimitWarning {
  code: 'too_many_tracks' | 'track_too_large' | 'track_too_long' | 'total_too_large';
  message: string;
}

export type YotoUploadPhase =
  | 'preparing'
  | 'uploading_cover'
  | 'downloading_chapter'
  | 'uploading_chapter'
  | 'transcoding_chapter'
  | 'saving_playlist'
  | 'complete';

export interface YotoUploadProgress {
  phase: YotoUploadPhase;
  currentChapterIndex: number;
  totalChapters: number;
  currentChapterName: string;
  uploadedCount: number;
  reusedCount: number;
}

export interface UploadBookToYotoOptions {
  project: BookProject;
  recordings: Recording[];
  /**
   * When provided, updates this Yoto playlist in place.
   * When null/undefined, creates a brand-new MYO playlist.
   */
  targetCardId?: string | null;
  /**
   * Whether to ask Yoto to normalize audio loudness during transcoding.
   */
  loudnorm?: boolean;
  /**
   * Optional callback to hydrate a cloud_only chapter from Google Drive before uploading.
   */
  ensureRecordingBlob?: (recording: Recording) => Promise<Blob | null>;
  onProgress?: (progress: YotoUploadProgress) => void;
  signal?: AbortSignal;
}

export interface UploadBookToYotoResult {
  cardId: string;
  updatedExisting: boolean;
  uploadedChapters: number;
  reusedChapters: number;
  totalChapters: number;
}

export function buildChapterYotoFingerprint(
  recording: Recording,
  loudnorm = false,
): string {
  return `${recording.id}:${recording.fileSizeBytes}:${recording.durationMs}:${recording.extension}:ln=${loudnorm ? 1 : 0}`;
}

export function isChapterCachedForYoto(
  recording: Recording,
  loudnorm = false,
): boolean {
  if (!recording.yotoTranscodedSha256 || !recording.yotoSourceFingerprint) {
    return false;
  }
  const contentFingerprint = buildChapterYotoFingerprint(recording, loudnorm);
  if (recording.yotoSourceFingerprint === contentFingerprint) {
    return true;
  }
  // Backward-compatible match for legacy fingerprints stored prior to removing mutable `updatedAt`
  const legacyPrefix = `${recording.id}:${recording.fileSizeBytes}:${recording.durationMs}:${recording.extension}:`;
  const legacySuffix = `:ln=${loudnorm ? 1 : 0}`;
  return (
    recording.yotoSourceFingerprint.startsWith(legacyPrefix) &&
    recording.yotoSourceFingerprint.endsWith(legacySuffix)
  );
}

export function normalizeAudioContentType(
  mimeType: string | undefined,
  extension: string,
): string {
  return resolveCanonicalUploadContentType(mimeType, extension);
}

export function validateYotoMyoLimits(
  recordings: Recording[],
): YotoLimitWarning[] {
  const warnings: YotoLimitWarning[] = [];

  if (recordings.length > YOTO_MYO_MAX_TRACKS) {
    warnings.push({
      code: 'too_many_tracks',
      message: `This book has ${recordings.length} chapters. Yoto MYO cards support up to ${YOTO_MYO_MAX_TRACKS} tracks per card.`,
    });
  }

  let totalBytes = 0;
  for (const rec of recordings) {
    totalBytes += rec.fileSizeBytes || 0;
    if (rec.fileSizeBytes > YOTO_MYO_MAX_TRACK_BYTES) {
      warnings.push({
        code: 'track_too_large',
        message: `"${rec.name}" exceeds Yoto's 100 MB per-track limit.`,
      });
    }
    if (rec.durationMs > YOTO_MYO_MAX_TRACK_DURATION_MS) {
      warnings.push({
        code: 'track_too_long',
        message: `"${rec.name}" is longer than Yoto's 60-minute per-track limit.`,
      });
    }
  }

  if (totalBytes > YOTO_MYO_MAX_TOTAL_BYTES) {
    warnings.push({
      code: 'total_too_large',
      message: `Total audio exceeds Yoto's 500 MB per-card limit.`,
    });
  }

  return warnings;
}

export async function computeBlobSha256Hex(blob: Blob): Promise<string> {
  const buffer = await blobToArrayBuffer(blob);
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function normalizeYotoChannels(
  channels: 'mono' | 'stereo' | number | undefined,
  fallbackCount: number,
): 'mono' | 'stereo' {
  if (channels === 'mono' || channels === 1) return 'mono';
  if (channels === 'stereo' || channels === 2) return 'stereo';
  return fallbackCount === 1 ? 'mono' : 'stereo';
}

function formatChapterKey(indexZeroBased: number): string {
  return String(indexZeroBased + 1).padStart(2, '0');
}

async function acquireWakeLock(): Promise<{ release: () => Promise<void> } | null> {
  try {
    const nav = navigator as Navigator & {
      wakeLock?: {
        request: (type: 'screen') => Promise<{ release: () => Promise<void> }>;
      };
    };
    if (nav.wakeLock && typeof nav.wakeLock.request === 'function') {
      return await nav.wakeLock.request('screen');
    }
  } catch {
    // Wake Lock is best-effort
  }
  return null;
}

export async function uploadBookToYoto(
  options: UploadBookToYotoOptions,
): Promise<UploadBookToYotoResult> {
  const {
    project,
    targetCardId,
    loudnorm = false,
    ensureRecordingBlob,
    onProgress,
    signal,
  } = options;
  const ordered = [...options.recordings].sort(
    (a, b) => a.orderIndex - b.orderIndex,
  );

  if (ordered.length === 0) {
    throw new Error('Add at least one chapter before uploading to Yoto.');
  }

  const wakeLock = await acquireWakeLock();
  let uploadedCount = 0;
  let reusedCount = 0;

  try {
    onProgress?.({
      phase: 'preparing',
      currentChapterIndex: 0,
      totalChapters: ordered.length,
      currentChapterName: ordered[0].name,
      uploadedCount: 0,
      reusedCount: 0,
    });

    // If updating an existing Yoto card, fetch it first to preserve Yoto-managed fields & icons
    let existingCard: YotoCardPayload | null = null;
    if (targetCardId) {
      existingCard = await getPlaylist(targetCardId, signal);
    }

    // Upload book cover art + auto-converted 16x16 pixel-art display icon if present locally
    let coverImageUrl: string | undefined = existingCard?.metadata?.cover?.imageL;
    let bookCoverIconRef: string | undefined;
    if (project.hasCover) {
      const coverBlob = await getProjectCover(project.id);
      if (coverBlob) {
        onProgress?.({
          phase: 'uploading_cover',
          currentChapterIndex: 0,
          totalChapters: ordered.length,
          currentChapterName: 'Cover artwork & 16×16 icon',
          uploadedCount: 0,
          reusedCount: 0,
        });
        coverImageUrl = await uploadCoverImage(coverBlob, signal);
        // Best-effort: convert the book cover into a 16x16 Yoto LED matrix icon
        try {
          const iconSlug =
            project.title
              .replace(/[^a-zA-Z0-9_-]+/g, '-')
              .replace(/^-+|-+$/g, '')
              .slice(0, 40) || 'book-cover';
          bookCoverIconRef = await uploadDisplayIcon(
            coverBlob,
            iconSlug,
            signal,
          );
        } catch {
          // Fall back cleanly to default Yoto icon if icon conversion is unavailable
        }
      }
    }

    // Map existing chapter icons by trackUrl so custom icons set in the Yoto app are preserved
    const existingIconByTrackUrl = new Map<string, string>();
    if (existingCard?.content?.chapters) {
      for (const ch of existingCard.content.chapters) {
        const icon = ch.display?.icon16x16;
        if (!icon) continue;
        for (const tr of ch.tracks || []) {
          if (tr.trackUrl) {
            existingIconByTrackUrl.set(tr.trackUrl, icon);
          }
        }
      }
    }

    const chapters: YotoChapterPayload[] = [];
    let totalDurationSec = 0;
    let totalFileSizeBytes = 0;

    for (let i = 0; i < ordered.length; i += 1) {
      // Re-read the latest persisted recording from IndexedDB before checking cache
      // so retrying after a partial failure/cancel reuses chapters checkpointed earlier
      // even if the caller's React prop snapshot hasn't refreshed yet.
      let rec = (await getRecording(ordered[i].id)) ?? ordered[i];
      ordered[i] = rec;
      if (signal?.aborted) {
        throw new DOMException('Upload cancelled', 'AbortError');
      }

      let transcodedSha256 = rec.yotoTranscodedSha256;
      let transcodedMeta: YotoTranscodedMeta | undefined = rec.yotoTranscodedMeta;

      if (isChapterCachedForYoto(rec, loudnorm) && transcodedSha256) {
        reusedCount += 1;
      } else {
        let blob: Blob | null | undefined = await getRecordingBlob(rec.id);
        if (!blob && ensureRecordingBlob) {
          onProgress?.({
            phase: 'downloading_chapter',
            currentChapterIndex: i,
            totalChapters: ordered.length,
            currentChapterName: rec.name,
            uploadedCount,
            reusedCount,
          });
          blob = await ensureRecordingBlob(rec);
          // Re-read the recording from IndexedDB because `downloadCloudRecording`
          // may have hydrated `syncStatus: 'synced'`, `durationMs`, `peaks`, and `name`.
          rec = (await getRecording(rec.id)) ?? rec;
          ordered[i] = rec;
        }

        if (!blob) {
          throw new Error(
            `Audio file for "${rec.name}" is not available locally. Sync or download it first.`,
          );
        }

        // Run the same canonical MIME + iOS 26 ESDS repair pipeline as playback
        const prepared = await preparePlayableAudioBlob(blob, rec);
        blob = prepared.blob;
        if (prepared.repaired) {
          await putRecordingBlob(rec.id, blob).catch(() => {});
        }

        onProgress?.({
          phase: 'uploading_chapter',
          currentChapterIndex: i,
          totalChapters: ordered.length,
          currentChapterName: rec.name,
          uploadedCount,
          reusedCount,
        });

        const sha256 = await computeBlobSha256Hex(blob);
        const safeBaseName = sanitizeFileName(rec.name, `chapter-${i + 1}`);
        const filename = `${safeBaseName}.${rec.extension || 'm4a'}`;
        const { uploadUrl, uploadId } = await getAudioUploadUrl({
          sha256,
          filename,
          signal,
        });

        if (uploadUrl) {
          const contentType = normalizeAudioContentType(
            blob.type || rec.mimeType,
            rec.extension,
          );
          await uploadAudioBinary(uploadUrl, blob, contentType, signal);
        }

        onProgress?.({
          phase: 'transcoding_chapter',
          currentChapterIndex: i,
          totalChapters: ordered.length,
          currentChapterName: rec.name,
          uploadedCount,
          reusedCount,
        });

        const transcoded = await pollTranscodedAudio(uploadId, {
          loudnorm,
          signal,
        });

        transcodedSha256 = transcoded.transcodedSha256;
        transcodedMeta = {
          duration: Math.max(
            1,
            Math.round(
              transcoded.transcodedInfo?.duration ?? rec.durationMs / 1000,
            ),
          ),
          fileSize:
            transcoded.transcodedInfo?.fileSize ?? rec.fileSizeBytes ?? blob.size,
          format: transcoded.transcodedInfo?.format || 'aac',
          channels: normalizeYotoChannels(
            transcoded.transcodedInfo?.channels,
            rec.channels,
          ),
        };

        // Re-read latest recording right before persisting Yoto cache so we never
        // overwrite hydrated metadata or concurrent updates with a stale snapshot.
        const latestRec = (await getRecording(rec.id)) ?? rec;
        rec = latestRec;
        ordered[i] = latestRec;
        await putRecording({
          ...latestRec,
          yotoTranscodedSha256: transcodedSha256,
          yotoSourceFingerprint: buildChapterYotoFingerprint(latestRec, loudnorm),
          yotoTranscodedMeta: transcodedMeta,
        });

        uploadedCount += 1;
      }

      const durationSec = Math.max(
        1,
        Math.round(transcodedMeta?.duration ?? rec.durationMs / 1000),
      );
      const fileSize = transcodedMeta?.fileSize ?? rec.fileSizeBytes ?? 0;
      const format = transcodedMeta?.format || 'aac';
      const channels =
        transcodedMeta?.channels ?? (rec.channels === 1 ? 'mono' : 'stereo');
      const trackUrl = `yoto:#${transcodedSha256}`;
      const icon16x16 =
        existingIconByTrackUrl.get(trackUrl) ??
        bookCoverIconRef ??
        YOTO_DEFAULT_TRACK_ICON;
      const key = formatChapterKey(i);
      const overlayLabel = String(i + 1);

      totalDurationSec += durationSec;
      totalFileSizeBytes += fileSize;

      chapters.push({
        key,
        title: rec.name.slice(0, 140),
        overlayLabel,
        duration: durationSec,
        fileSize,
        display: { icon16x16 },
        tracks: [
          {
            key: '01',
            title: rec.name.slice(0, 140),
            trackUrl,
            duration: durationSec,
            fileSize,
            channels,
            format,
            type: 'audio',
            overlayLabel,
            uid: rec.id,
            display: { icon16x16 },
          },
        ],
      });
    }

    onProgress?.({
      phase: 'saving_playlist',
      currentChapterIndex: ordered.length,
      totalChapters: ordered.length,
      currentChapterName: project.title,
      uploadedCount,
      reusedCount,
    });

    const narrator = formatBookNarrators(ordered) || project.narrator || undefined;
    const payload: YotoCardPayload = {
      ...(existingCard?.cardId ? { cardId: existingCard.cardId } : {}),
      ...(existingCard?.userId ? { userId: existingCard.userId } : {}),
      ...(existingCard?.createdAt ? { createdAt: existingCard.createdAt } : {}),
      title: project.title.trim().slice(0, 140) || 'StoryTape Audiobook',
      content: {
        chapters,
        config: existingCard?.content?.config ?? { resumeTimeout: 2592000 },
        playbackType: 'linear',
      },
      metadata: {
        ...(existingCard?.metadata ?? {}),
        ...(project.author ? { author: project.author } : {}),
        ...(narrator ? { readBy: narrator } : {}),
        ...(project.description ? { description: project.description } : {}),
        category: 'stories',
        ...(coverImageUrl ? { cover: { imageL: coverImageUrl } } : {}),
        media: {
          duration: totalDurationSec,
          fileSize: totalFileSizeBytes,
          readableFileSize:
            Math.round((totalFileSizeBytes / (1024 * 1024)) * 10) / 10,
        },
      },
    };

    const saved = await savePlaylist(payload, signal);
    const now = Date.now();

    const latestProject = (await getProject(project.id)) ?? project;
    await putProject({
      ...latestProject,
      yotoCardId: saved.cardId,
      yotoLastSyncedAt: now,
    });

    onProgress?.({
      phase: 'complete',
      currentChapterIndex: ordered.length,
      totalChapters: ordered.length,
      currentChapterName: project.title,
      uploadedCount,
      reusedCount,
    });

    return {
      cardId: saved.cardId,
      updatedExisting: Boolean(existingCard?.cardId),
      uploadedChapters: uploadedCount,
      reusedChapters: reusedCount,
      totalChapters: ordered.length,
    };
  } finally {
    if (wakeLock) {
      await wakeLock.release().catch(() => {});
    }
  }
}
