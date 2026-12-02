import { beforeEach, describe, expect, it } from 'vitest';
import type { ActiveDraft, BookProject, PlaybackProgress, Recording } from '../../types/models';
import {
  deleteProject,
  getPlaybackProgress,
  getProject,
  getProjectCover,
  getRecordingBlob,
  getRecordingMaster,
  listBookMergeRedirects,
  listDrafts,
  listProjectRecordings,
  putPlaybackProgress,
  putProject,
  putProjectCover,
  putRecording,
  resetDbConnectionForTests,
  saveDraftChunk,
  saveDraftMeta,
} from '../db';
import {
  applyBookMergeRedirectsLocally,
  canMergeBook,
  findDuplicateTitleMatch,
  mergeBooksLocally,
  normalizeBookTitle,
  pickDefaultPrimaryBook,
  rekeyYotoFingerprintOnTimestampChange,
} from '../bookMerge';
import {
  buildChapterYotoFingerprint,
  isChapterCachedForYoto,
} from '../../yoto/yotoUploadService';

function makeBook(overrides: Partial<BookProject> = {}): BookProject {
  return {
    id: 'book-a',
    title: 'The Gruffalo',
    author: '',
    narrator: '',
    dedicatedTo: '',
    description: '',
    language: 'English',
    tags: [],
    coverColor: '#9E4736',
    hasCover: false,
    syncStatus: 'local_only',
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeRec(overrides: Partial<Recording> = {}): Recording {
  return {
    id: 'rec-1',
    projectId: 'book-a',
    name: 'Chapter 1',
    notes: '',
    recordedBy: 'Dad',
    orderIndex: 0,
    durationMs: 12000,
    mimeType: 'audio/mp4',
    extension: 'm4a',
    sampleRate: 48000,
    channels: 1,
    fileSizeBytes: 512,
    peaks: [0.3, 0.7],
    syncStatus: 'local_only',
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

describe('bookMerge domain helpers & atomic IndexedDB merge', () => {
  beforeEach(async () => {
    await resetDbConnectionForTests();
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase('storytape-db');
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    });
  });

  it('normalizes book titles and detects duplicates across case, punctuation, diacritics, and leading articles', () => {
    expect(normalizeBookTitle('The Gruffalo!')).toBe('gruffalo');
    expect(normalizeBookTitle('  gruffalo  ')).toBe('gruffalo');
    expect(normalizeBookTitle('A Café Story')).toBe('cafe story');

    const books = [
      makeBook({ id: 'b1', title: 'The Gruffalo' }),
      makeBook({ id: 'b2', title: 'Goodnight Moon' }),
    ];

    expect(findDuplicateTitleMatch('gruffalo', books)?.id).toBe('b1');
    expect(findDuplicateTitleMatch('THE GRUFFALO!', books)?.id).toBe('b1');
    expect(findDuplicateTitleMatch('The Gruffalo', books, 'b1')).toBeNull();
    expect(findDuplicateTitleMatch('Room on the Broom', books)).toBeNull();
  });

  it('excludes read-only Listener and Imported books from merging and picks the better default Primary', () => {
    const writableA = makeBook({ id: 'a', createdAt: 2000 });
    const writableB = makeBook({ id: 'b', createdAt: 1000 });
    const listener = makeBook({ id: 'ro', accessRole: 'reader' });
    const imported = makeBook({
      id: 'imp',
      importedFrom: { folderId: 'src-1', importedAt: 1000 },
    });

    expect(canMergeBook(writableA)).toBe(true);
    expect(canMergeBook(listener)).toBe(false);
    expect(canMergeBook(imported)).toBe(false);

    // Prefers more chapters
    expect(pickDefaultPrimaryBook(writableA, 3, writableB, 1).primary.id).toBe('a');
    // Tie-breaks on earlier createdAt
    expect(pickDefaultPrimaryBook(writableA, 2, writableB, 2).primary.id).toBe('b');
  });

  it('re-keys Yoto chapter fingerprints when only orderIndex/projectId bumps updatedAt', () => {
    const rec = makeRec({ id: 'rec-yoto', updatedAt: 1000 });
    const withCache: Recording = {
      ...rec,
      yotoTranscodedSha256: 'sha-abc',
      yotoSourceFingerprint: buildChapterYotoFingerprint(rec, true),
    };
    expect(isChapterCachedForYoto(withCache, true)).toBe(true);

    const nextUpdatedAt = 5000;
    const rekeyed = rekeyYotoFingerprintOnTimestampChange(withCache, nextUpdatedAt);
    const updatedRec: Recording = {
      ...withCache,
      updatedAt: nextUpdatedAt,
      yotoSourceFingerprint: rekeyed,
    };
    expect(isChapterCachedForYoto(updatedRec, true)).toBe(true);
    expect(isChapterCachedForYoto(updatedRec, false)).toBe(false);
  });

  it('atomically merges chapters, audio blobs, lossless masters, narrator credits, Yoto link/cache, cover, playback progress, drafts, and redirects', async () => {
    const primary = makeBook({
      id: 'book-primary',
      title: 'The Gruffalo',
      author: '',
      description: '',
      hasCover: false,
      driveFolderId: 'folder-primary',
      syncStatus: 'synced',
      createdAt: 1000,
      updatedAt: 1000,
    });
    const secondary = makeBook({
      id: 'book-secondary',
      title: 'Gruffalo',
      author: 'Julia Donaldson',
      description: 'Mom & Dad reading',
      hasCover: true,
      coverMimeType: 'image/jpeg',
      coverUpdatedAt: 1500,
      driveFolderId: 'folder-secondary',
      yotoCardId: 'YOTO-CARD-9',
      yotoLastSyncedAt: 1800,
      syncStatus: 'synced',
      createdAt: 1200,
      updatedAt: 1800,
    });

    await putProject(primary);
    await putProject(secondary);
    await putProjectCover(
      secondary.id,
      new Blob(['secondary-cover'], { type: 'image/jpeg' }),
    );

    const recPrimary = makeRec({
      id: 'rec-dad',
      projectId: primary.id,
      name: 'Part 2 (Dad)',
      recordedBy: 'Dad',
      orderIndex: 0,
      createdAt: 2000,
      updatedAt: 2000,
      driveFileId: 'drive-dad',
      syncStatus: 'synced',
    });
    const recSecondaryBase = makeRec({
      id: 'rec-mom',
      projectId: secondary.id,
      name: 'Part 1 (Mom)',
      notes: 'Bedtime take',
      recordedBy: 'Mom',
      orderIndex: 0,
      createdAt: 1500,
      updatedAt: 1500,
      driveFileId: 'drive-mom',
      hasLocalMaster: true,
      localMasterBytes: 12,
      syncStatus: 'synced',
    });
    const recSecondary: Recording = {
      ...recSecondaryBase,
      yotoTranscodedSha256: 'sha-mom',
      yotoSourceFingerprint: buildChapterYotoFingerprint(recSecondaryBase, false),
    };

    await putRecording(
      recPrimary,
      new Blob(['dad-audio'], { type: 'audio/mp4' }),
    );
    await putRecording(
      recSecondary,
      new Blob(['mom-audio'], { type: 'audio/mp4' }),
      new Blob(['mom-master-wav'], { type: 'audio/wav' }),
    );

    const progPrimary: PlaybackProgress = {
      projectId: primary.id,
      recordingId: recPrimary.id,
      positionSec: 4,
      durationSec: 12,
      completedRecordingIds: [],
      updatedAt: 2100,
    };
    const progSecondary: PlaybackProgress = {
      projectId: secondary.id,
      recordingId: recSecondary.id,
      positionSec: 10,
      durationSec: 12,
      completedRecordingIds: [recSecondary.id],
      updatedAt: 2500,
    };
    await putPlaybackProgress(progPrimary);
    await putPlaybackProgress(progSecondary);

    const draft: ActiveDraft = {
      id: 'draft-1',
      projectId: secondary.id,
      sampleRate: 48000,
      channels: 1,
      totalFrames: 48000,
      chunkCount: 1,
      peaks: [0.5],
      updatedAt: 2600,
    };
    await saveDraftMeta(draft);

    const res = await mergeBooksLocally(primary.id, secondary.id, {
      chapterOrder: 'chronological',
      hasLinkedDrive: true,
      now: 3000,
    });

    expect(res.mergedChapterCount).toBe(2);
    expect(res.movedDraftCount).toBe(1);

    // Secondary removed, Primary enriched
    expect(await getProject(secondary.id)).toBeUndefined();
    const mergedPrimary = await getProject(primary.id);
    expect(mergedPrimary?.author).toBe('Julia Donaldson');
    expect(mergedPrimary?.description).toBe('Mom & Dad reading');
    expect(mergedPrimary?.hasCover).toBe(true);
    expect(mergedPrimary?.yotoCardId).toBe('YOTO-CARD-9');
    expect(mergedPrimary?.syncStatus).toBe('pending_upload');

    // Cover migrated to Primary
    const primaryCover = await getProjectCover(primary.id);
    expect(primaryCover).toBeDefined();
    expect(await getProjectCover(secondary.id)).toBeUndefined();

    // Chapters ordered chronologically (Mom @1500 before Dad @2000), blobs/masters/Yoto cache preserved
    const recs = await listProjectRecordings(primary.id);
    expect(recs.map((r) => r.id)).toEqual(['rec-mom', 'rec-dad']);
    expect(recs[0].recordedBy).toBe('Mom');
    expect(recs[0].notes).toBe('Bedtime take');
    expect(recs[0].pendingDriveCopyFromFileId).toBe('drive-mom');
    expect(recs[0].driveFileId).toBe('drive-mom');
    expect(isChapterCachedForYoto(recs[0], false)).toBe(true);
    expect(await getRecordingBlob('rec-mom')).toBeDefined();
    expect(await getRecordingMaster('rec-mom')).toBeDefined();
    expect(await getRecordingBlob('rec-dad')).toBeDefined();

    // Playback progress merged & draft re-parented
    const mergedProg = await getPlaybackProgress(primary.id);
    expect(mergedProg?.recordingId).toBe('rec-mom');
    expect(mergedProg?.completedRecordingIds).toEqual(['rec-mom']);
    expect(await getPlaybackProgress(secondary.id)).toBeUndefined();

    const draftsAfter = await listDrafts();
    expect(draftsAfter[0].projectId).toBe(primary.id);

    // Durable merge redirect persisted
    const redirects = await listBookMergeRedirects();
    expect(redirects).toEqual([
      {
        secondaryProjectId: secondary.id,
        intoProjectId: primary.id,
        mergedAt: 3000,
        secondaryDriveFolderId: 'folder-secondary',
      },
    ]);
  });

  it('re-parents offline chapters when applyBookMergeRedirectsLocally absorbs a stale duplicate book', async () => {
    const primary = makeBook({
      id: 'book-a',
      title: 'The Gruffalo',
      driveFolderId: 'folder-a',
      syncStatus: 'synced',
      updatedAt: 2000,
    });
    const staleSecondary = makeBook({
      id: 'book-b',
      title: 'Gruffalo',
      driveFolderId: 'folder-b',
      syncStatus: 'pending_upload',
      updatedAt: 2100,
    });
    await putProject(primary);
    await putProject(staleSecondary);

    await putRecording(
      makeRec({
        id: 'rec-shared',
        projectId: 'book-a',
        name: 'Chapter 1',
        orderIndex: 0,
        driveFileId: 'drive-1',
        syncStatus: 'cloud_only',
      }),
    );
    await putRecording(
      makeRec({
        id: 'rec-offline-wife',
        projectId: 'book-b',
        name: 'Chapter 2 (Offline)',
        recordedBy: 'Mom',
        orderIndex: 0,
        syncStatus: 'pending_upload',
        createdAt: 2100,
        updatedAt: 2100,
      }),
      new Blob(['wife-offline-audio'], { type: 'audio/mp4' }),
    );

    const absorbed = await applyBookMergeRedirectsLocally(
      {
        'book-b': {
          secondaryProjectId: 'book-b',
          intoProjectId: 'book-a',
          mergedAt: 2500,
          secondaryDriveFolderId: 'folder-b',
        },
      },
      { hasLinkedDrive: true, now: 3000 },
    );

    expect(absorbed.absorbedProjectIds).toEqual(['book-b']);
    expect(absorbed.reparentedChapterCount).toBe(1);
    expect(await getProject('book-b')).toBeUndefined();

    const finalRecs = await listProjectRecordings('book-a');
    expect(finalRecs.map((r) => r.id)).toEqual(['rec-shared', 'rec-offline-wife']);
    expect(finalRecs[1].recordedBy).toBe('Mom');
    expect(finalRecs[1].syncStatus).toBe('pending_upload');
    expect(await getRecordingBlob('rec-offline-wife')).toBeDefined();
  });

  it('respects Primary deletedRecordingIds tombstones and cleans up orphaned blobs during applyBookMergeRedirectsLocally', async () => {
    await putProject(
      makeBook({
        id: 'book-primary-tomb',
        title: 'Matilda',
        deletedRecordingIds: ['rec-deleted-remote'],
        driveFolderId: 'folder-p',
      }),
    );
    await putProject(
      makeBook({
        id: 'book-secondary-stale',
        title: 'Matilda',
        driveFolderId: 'folder-s',
      }),
    );
    await putRecording(
      makeRec({
        id: 'rec-deleted-remote',
        projectId: 'book-secondary-stale',
        name: 'Already Deleted Chapter',
        orderIndex: 0,
        syncStatus: 'synced',
      }),
      new Blob(['stale-blob-to-clean'], { type: 'audio/mp4' }),
    );

    const absorbed = await applyBookMergeRedirectsLocally(
      {
        'book-secondary-stale': {
          secondaryProjectId: 'book-secondary-stale',
          intoProjectId: 'book-primary-tomb',
          mergedAt: 4000,
        },
      },
      { hasLinkedDrive: true, now: 5000 },
    );

    expect(absorbed.absorbedProjectIds).toEqual(['book-secondary-stale']);
    expect(absorbed.reparentedChapterCount).toBe(0);
    // Deleted chapter MUST NOT resurrect, and its orphaned audio blob MUST be cleaned up!
    expect(await listProjectRecordings('book-primary-tomb')).toHaveLength(0);
    expect(await getRecordingBlob('rec-deleted-remote')).toBeUndefined();
    expect((await getProject('book-primary-tomb'))?.deletedRecordingIds).toEqual([
      'rec-deleted-remote',
    ]);
  });

  it('preserves Primary driveFileName on shifted chronological chapters so Drive renames them, and deleteProject cascade-deletes drafts', async () => {
    await putProject(
      makeBook({
        id: 'book-shift-p',
        title: 'Shift Primary',
        driveFolderId: 'folder-shift-p',
        updatedAt: 2000,
      }),
    );
    await putProject(
      makeBook({
        id: 'book-shift-s',
        title: 'Shift Secondary',
        driveFolderId: 'folder-shift-s',
        updatedAt: 1500,
      }),
    );
    await putRecording(
      makeRec({
        id: 'rec-p-later',
        projectId: 'book-shift-p',
        name: 'Chapter Two',
        orderIndex: 0,
        driveFileId: 'drive-p-later',
        driveFileName: '01 - Chapter Two.m4a',
        createdAt: 2000,
        updatedAt: 2000,
      }),
    );
    await putRecording(
      makeRec({
        id: 'rec-s-earlier',
        projectId: 'book-shift-s',
        name: 'Chapter One',
        orderIndex: 0,
        driveFileId: 'drive-s-earlier',
        driveFileName: '01 - Chapter One.m4a',
        createdAt: 1000,
        updatedAt: 1000,
      }),
    );

    await mergeBooksLocally('book-shift-p', 'book-shift-s', {
      chapterOrder: 'chronological',
      hasLinkedDrive: true,
      now: 3000,
    });

    const merged = await listProjectRecordings('book-shift-p');
    expect(merged.map((r) => r.id)).toEqual(['rec-s-earlier', 'rec-p-later']);
    // Shifted Primary chapter keeps its old Drive filename (`01 - Chapter Two.m4a`)
    // so pushProjectToDrive detects `driveFileName !== '02 - Chapter Two.m4a'` and renames it!
    expect(merged[1].orderIndex).toBe(1);
    expect(merged[1].driveFileName).toBe('01 - Chapter Two.m4a');

    // deleteProject cascade-deletes associated drafts & draftChunks
    const draft: ActiveDraft = {
      id: 'draft-to-delete',
      projectId: 'book-shift-p',
      sampleRate: 48000,
      channels: 1,
      totalFrames: 48000,
      chunkCount: 1,
      peaks: [0.3],
      updatedAt: 3100,
    };
    await saveDraftMeta(draft);
    await saveDraftChunk('draft-to-delete', 0, new Float32Array([0.1, 0.2, 0.3]));
    expect(await listDrafts()).toHaveLength(1);

    await deleteProject('book-shift-p');
    expect(await listDrafts()).toHaveLength(0);
  });
});
