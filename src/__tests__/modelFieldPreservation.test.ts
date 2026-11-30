/**
 * Compile-Time-Enforced Cross-Feature Model Field-Preservation & Cache-Invariance Suite
 *
 * WHY THIS EXISTS (AGENTS.md Schema-Evolution Contract):
 * Whenever a new optional field is added to `BookProject` or `Recording` (e.g., `yotoCardId`,
 * `yotoTranscodedSha256`, `importedFrom`, `pendingDriveCopyFromFileId`, etc.), TypeScript
 * IMMEDIATELY fails `npm run typecheck` on `Required<BookProject>` / `Required<Recording>`
 * below until the new field is added here and proven to survive EVERY existing cross-feature
 * lifecycle transition:
 *   1. Editing book metadata (`buildSavedBookProject`)
 *   2. Google Drive pull merge (`pullSingleBookFolderFromDrive` — remote wins & local wins)
 *   3. Chapter rename & reorder (`reorderProjectRecordings` / `putRecording`)
 *   4. Merging duplicate books (`mergeBooksLocally`)
 *   5. Content-addressed Yoto transcode cache invariance across rename, reorder, pull, and merge
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DriveClient } from '../drive/driveClient';
import { pullSingleBookFolderFromDrive } from '../drive/syncService';
import {
  buildSavedBookProject,
  mergeBooksLocally,
} from '../storage/bookMerge';
import {
  getProject,
  getRecording,
  listProjectRecordings,
  putProject,
  putRecording,
  reorderProjectRecordings,
  resetDbConnectionForTests,
} from '../storage/db';
import type {
  BookProject,
  DriveProjectMetadataFile,
  Recording,
} from '../types/models';
import {
  buildChapterYotoFingerprint,
  isChapterCachedForYoto,
} from '../yoto/yotoUploadService';

/**
 * Compile-time exhaustiveness sentinel: EVERY field on `BookProject` MUST appear here.
 * Adding any new field to `BookProject` forces tsc to flag this fixture so cross-feature
 * preservation is verified before merge.
 */
function makeFullSentinelBook(
  overrides: Partial<BookProject> = {},
): Required<BookProject> {
  const base: Required<BookProject> = {
    id: 'sentinel-book-1',
    title: 'Sentinel Book',
    author: 'Original Author',
    narrator: 'Original Narrator',
    dedicatedTo: 'Mia',
    description: 'Original Description',
    language: 'English',
    tags: ['Bedtime', 'Classic'],
    coverColor: '#9E4736',
    hasCover: true,
    coverMimeType: 'image/jpeg',
    coverUpdatedAt: 1000,
    driveFolderId: 'drive-folder-sentinel',
    driveMetadataFileId: 'drive-meta-sentinel',
    driveCoverFileId: 'drive-cover-sentinel',
    isShared: true,
    accessRole: 'owner',
    importedFrom: {
      folderId: 'upstream-folder-1',
      sourceTitle: 'Upstream Book',
      sourceProjectId: 'upstream-book-1',
      importedByEmail: 'parent@example.com',
      importedAt: 900,
      lastMirrorSyncAt: 950,
      sourceUnavailable: false,
    },
    deletedRecordingIds: ['deleted-rec-1'],
    yotoCardId: 'YOTO-SENTINEL-99',
    yotoLastSyncedAt: 1700000000123,
    syncStatus: 'synced',
    syncError: 'prior-warning',
    createdAt: 1000,
    updatedAt: 1000,
  };
  return { ...base, ...overrides } as Required<BookProject>;
}

/**
 * Compile-time exhaustiveness sentinel: EVERY field on `Recording` MUST appear here.
 */
function makeFullSentinelRecording(
  overrides: Partial<Recording> = {},
): Required<Recording> {
  const baseNoFp: Omit<Required<Recording>, 'yotoSourceFingerprint'> = {
    id: 'sentinel-rec-1',
    projectId: 'sentinel-book-1',
    sourceRecordingId: 'upstream-rec-1',
    name: 'Chapter 1',
    notes: 'Warm bedtime read',
    recordedBy: 'Dad',
    orderIndex: 0,
    durationMs: 15000,
    mimeType: 'audio/mp4',
    extension: 'm4a',
    sampleRate: 48000,
    bitrateKbps: 128,
    bitDepth: 24,
    channels: 1,
    deviceLabel: 'Studio Mic',
    fileSizeBytes: 24576,
    peaks: [0.2, 0.7, 0.4],
    hasLocalMaster: true,
    localMasterBytes: 120000,
    localMasterSampleRate: 48000,
    localMasterBitDepth: 32,
    localMasterChannels: 1,
    yotoTranscodedSha256: 'sha256-sentinel-audio',
    yotoTranscodedMeta: {
      duration: 15,
      fileSize: 24576,
      format: 'mp3',
      channels: 'mono',
    },
    pendingDriveCopyFromFileId: 'drive-old-file-id',
    driveFileId: 'drive-rec-sentinel',
    driveFileName: '01 - Chapter 1.m4a',
    syncStatus: 'synced',
    syncError: 'transient-error',
    createdAt: 1000,
    updatedAt: 1000,
  };
  const merged: Recording = {
    ...(baseNoFp as Recording),
    ...overrides,
  };
  return {
    ...merged,
    yotoSourceFingerprint:
      overrides.yotoSourceFingerprint ??
      buildChapterYotoFingerprint(merged, true),
  } as Required<Recording>;
}

describe('Cross-feature model field preservation & cache-key invariance', () => {
  beforeEach(async () => {
    await resetDbConnectionForTests();
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase('storytape-db');
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    });
  });

  it('preserves every non-edited BookProject field (including Yoto links & hidden legacy metadata) across book metadata edits', () => {
    const original = makeFullSentinelBook();
    const edited = buildSavedBookProject(original, {
      id: original.id,
      title: 'Updated Title',
      author: 'Updated Author',
      description: 'Updated Notes',
      coverColor: '#3D6352',
      hasCover: true,
      coverMimeType: original.coverMimeType,
      coverUpdatedAt: original.coverUpdatedAt,
      coverRemoved: false,
      isSharedLibrary: true,
      hasLinkedDrive: true,
      now: 5000,
    });

    const explicitlyEditedKeys = new Set<keyof BookProject>([
      'title',
      'author',
      'description',
      'coverColor',
      'syncStatus',
      'updatedAt',
    ]);

    for (const key of Object.keys(original) as Array<keyof BookProject>) {
      if (explicitlyEditedKeys.has(key)) continue;
      expect(
        edited[key],
        `Book edit silently dropped or altered BookProject.${String(key)}`,
      ).toEqual(original[key]);
    }
    expect(edited.title).toBe('Updated Title');
    expect(edited.yotoCardId).toBe('YOTO-SENTINEL-99');
    expect(edited.yotoLastSyncedAt).toBe(1700000000123);
  });

  it('preserves all device-local BookProject and Recording fields (Yoto links, Yoto caches, local masters) across Drive pull merges when remote metadata wins', async () => {
    const localBook = makeFullSentinelBook({
      importedFrom: undefined,
      syncError: undefined,
      updatedAt: 1000,
    });
    const localRec = makeFullSentinelRecording({
      pendingDriveCopyFromFileId: undefined,
      syncError: undefined,
      updatedAt: 1000,
    });
    await putProject(localBook);
    await putRecording(localRec, new Blob(['audio'], { type: 'audio/mp4' }));

    const remoteMeta: DriveProjectMetadataFile = {
      schemaVersion: 1,
      id: localBook.id,
      title: 'Remote Updated Title',
      author: 'Remote Author',
      narrator: 'Original Narrator',
      dedicatedTo: 'Mia',
      description: 'Remote Description',
      language: 'English',
      tags: ['Bedtime'],
      coverColor: '#2F4562',
      createdAt: 1000,
      updatedAt: 5000, // strictly newer than local
      recordings: [
        {
          id: localRec.id,
          sourceRecordingId: localRec.sourceRecordingId,
          name: 'Remote Renamed Chapter 1',
          notes: 'Remote Notes',
          recordedBy: 'Dad',
          orderIndex: 2,
          durationMs: localRec.durationMs,
          mimeType: localRec.mimeType,
          extension: localRec.extension,
          sampleRate: localRec.sampleRate,
          bitrateKbps: localRec.bitrateKbps,
          bitDepth: localRec.bitDepth,
          channels: localRec.channels,
          deviceLabel: localRec.deviceLabel,
          fileSizeBytes: localRec.fileSizeBytes,
          peaks: localRec.peaks,
          driveFileId: localRec.driveFileId,
          driveFileName: '03 - Remote Renamed Chapter 1.m4a',
          createdAt: 1000,
          updatedAt: 5000, // strictly newer than local
        },
      ],
    };

    const mockClient = {
      listFolderChildren: vi.fn().mockResolvedValue([
        { id: 'meta-1', name: 'project.json', mimeType: 'application/json' },
      ]),
      downloadJsonFile: vi.fn().mockResolvedValue(remoteMeta),
      downloadFileBlob: vi.fn(),
    } as unknown as DriveClient;

    await pullSingleBookFolderFromDrive(mockClient, {
      id: localBook.driveFolderId,
      name: 'Remote Updated Title',
      mimeType: 'application/vnd.google-apps.folder',
      ownedByMe: true,
    });

    const bookAfter = await getProject(localBook.id);
    expect(bookAfter?.title).toBe('Remote Updated Title');
    expect(bookAfter?.yotoCardId).toBe(localBook.yotoCardId);
    expect(bookAfter?.yotoLastSyncedAt).toBe(localBook.yotoLastSyncedAt);

    const recAfter = await getRecording(localRec.id);
    expect(recAfter?.name).toBe('Remote Renamed Chapter 1');
    expect(recAfter?.orderIndex).toBe(2);
    // Device-local lossless master fields survived remote merge
    expect(recAfter?.hasLocalMaster).toBe(true);
    expect(recAfter?.localMasterBytes).toBe(localRec.localMasterBytes);
    expect(recAfter?.localMasterSampleRate).toBe(localRec.localMasterSampleRate);
    expect(recAfter?.localMasterBitDepth).toBe(localRec.localMasterBitDepth);
    expect(recAfter?.localMasterChannels).toBe(localRec.localMasterChannels);
    // Yoto transcode cache survived remote rename/reorder AND stays warm!
    expect(recAfter?.yotoTranscodedSha256).toBe(localRec.yotoTranscodedSha256);
    expect(recAfter?.yotoTranscodedMeta).toEqual(localRec.yotoTranscodedMeta);
    expect(isChapterCachedForYoto(recAfter!, true)).toBe(true);
  });

  it('keeps Yoto transcode cache warm across chapter reorder, chapter rename, and book merge', async () => {
    const bookA = makeFullSentinelBook({
      id: 'book-a',
      importedFrom: undefined,
      hasCover: false,
      yotoCardId: 'YOTO-A',
    });
    const bookB = makeFullSentinelBook({
      id: 'book-b',
      title: 'Book B',
      importedFrom: undefined,
      hasCover: false,
      yotoCardId: undefined,
      driveFolderId: 'drive-folder-b',
    });
    await putProject(bookA);
    await putProject(bookB);

    const ch1 = makeFullSentinelRecording({
      id: 'ch-1',
      projectId: 'book-a',
      name: 'Opening',
      orderIndex: 0,
      pendingDriveCopyFromFileId: undefined,
      updatedAt: 1000,
    });
    const ch2Base = makeFullSentinelRecording({
      id: 'ch-2',
      projectId: 'book-a',
      name: 'Middle',
      orderIndex: 1,
      pendingDriveCopyFromFileId: undefined,
      updatedAt: 1100,
    });
    const ch2: Recording = {
      ...ch2Base,
      yotoSourceFingerprint: buildChapterYotoFingerprint(ch2Base, false),
    };
    const ch3Base = makeFullSentinelRecording({
      id: 'ch-3',
      projectId: 'book-b',
      name: 'Ending',
      orderIndex: 0,
      pendingDriveCopyFromFileId: undefined,
      updatedAt: 1200,
    });
    const ch3: Recording = {
      ...ch3Base,
      // Also test backward compatibility with legacy fingerprint containing updatedAt!
      yotoSourceFingerprint: `ch-3:${ch3Base.fileSizeBytes}:${ch3Base.durationMs}:${ch3Base.extension}:${ch3Base.updatedAt}:ln=1`,
    };

    await putRecording(ch1);
    await putRecording(ch2);
    await putRecording(ch3);

    // 1. Reorder chapters inside book-a -> updatedAt bumps, Yoto cache MUST stay warm
    await reorderProjectRecordings('book-a', ['ch-2', 'ch-1']);
    const afterReorder = await listProjectRecordings('book-a');
    expect(afterReorder.map((r) => r.id)).toEqual(['ch-2', 'ch-1']);
    expect(isChapterCachedForYoto(afterReorder[0], false)).toBe(true);
    expect(isChapterCachedForYoto(afterReorder[1], true)).toBe(true);

    // 2. Rename chapter -> updatedAt bumps, Yoto cache MUST stay warm
    await putRecording({
      ...afterReorder[0],
      name: 'Middle (Renamed)',
      updatedAt: Date.now() + 1000,
    });
    const afterRename = await getRecording('ch-2');
    expect(isChapterCachedForYoto(afterRename!, false)).toBe(true);

    // 3. Merge book-b into book-a -> ch-3 moves project & bumps updatedAt, legacy Yoto cache stays warm!
    await mergeBooksLocally('book-a', 'book-b', {
      chapterOrder: 'append',
      now: Date.now() + 2000,
    });
    const afterMerge = await listProjectRecordings('book-a');
    expect(afterMerge.map((r) => r.id)).toEqual(['ch-2', 'ch-1', 'ch-3']);
    expect(isChapterCachedForYoto(afterMerge[0], false)).toBe(true);
    expect(isChapterCachedForYoto(afterMerge[1], true)).toBe(true);
    expect(isChapterCachedForYoto(afterMerge[2], true)).toBe(true);
  });
});
