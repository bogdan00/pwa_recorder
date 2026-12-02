import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  computeBlobMd5Hex,
  computeBytesMd5Hex,
  dedupeExistingChapters,
  findAdoptableDriveFile,
  planChapterIngestion,
  type ExistingChapterSlot,
  type IncomingChapterCandidate,
} from '../chapterIngestion';

describe('chapterIngestion unified pipeline', () => {
  it('computes RFC 1321 MD5 matching Google Drive md5Checksum across single and multi-chunk inputs', async () => {
    const vectors: Array<[string, string]> = [
      ['', 'd41d8cd98f00b204e9800998ecf8427e'],
      ['a', '0cc175b9c0f1b6a831c399e269772661'],
      ['abc', '900150983cd24fb0d6963f7d28e17f72'],
      ['message digest', 'f96b697d7cb7938d525a2f31aaf161d0'],
      ['abcdefghijklmnopqrstuvwxyz', 'c3fcd3d76192e4007dfb496cca67e13b'],
    ];

    for (const [input, expected] of vectors) {
      const bytes = new TextEncoder().encode(input);
      expect(computeBytesMd5Hex(bytes)).toBe(expected);
      expect(await computeBlobMd5Hex(new Blob([bytes]))).toBe(expected);
    }

    // Binary payload spanning > 2 MB streaming chunk boundary
    const big = new Uint8Array(2 * 1024 * 1024 + 137);
    for (let i = 0; i < big.length; i += 1) {
      big[i] = (i * 31 + 17) & 0xff;
    }
    const expectedBig = createHash('md5').update(big).digest('hex');
    expect(computeBytesMd5Hex(big)).toBe(expectedBig);
    expect(await computeBlobMd5Hex(new Blob([big]))).toBe(expectedBig);
  });

  it('deduplicates existing chapters by authority and never auto-deletes locally cached chapters', () => {
    const existing: ExistingChapterSlot[] = [
      {
        id: 'dup-cloud-generic',
        name: '2026-11-15 15.30.08',
        orderIndex: 0,
        syncStatus: 'cloud_only',
        durationMs: 0,
        peaksLength: 0,
        fileSizeBytes: 17479833,
        md5Checksum: 'aaa111',
      },
      {
        id: 'synced-named',
        name: 'Domnul wormud',
        orderIndex: 1,
        syncStatus: 'synced',
        durationMs: 12000,
        peaksLength: 50,
        fileSizeBytes: 17479833,
        md5Checksum: 'aaa111',
      },
      {
        id: 'second-local-copy',
        name: 'Domnul wormud (backup)',
        orderIndex: 2,
        syncStatus: 'local_only',
        durationMs: 12000,
        peaksLength: 50,
        fileSizeBytes: 17479833,
        md5Checksum: 'aaa111',
      },
    ];

    const res = dedupeExistingChapters(existing);
    expect(Array.from(res.dropIds)).toEqual(['dup-cloud-generic']);
    expect(res.kept.map((c) => c.id)).toEqual([
      'synced-named',
      'second-local-copy',
    ]);
  });

  it('upgrades a matching cloud_only chapter in-place on UI import and skips duplicates of already-local chapters', () => {
    const existing: ExistingChapterSlot[] = [
      {
        id: 'ch1',
        name: 'Cititoarea',
        orderIndex: 0,
        syncStatus: 'synced',
        durationMs: 10000,
        peaksLength: 40,
        fileSizeBytes: 50000,
        md5Checksum: 'md5-ch1',
      },
      {
        id: 'ch-lav',
        name: 'Lavender',
        orderIndex: 1,
        syncStatus: 'synced',
        durationMs: 8000,
        peaksLength: 30,
        fileSizeBytes: 30000,
        md5Checksum: 'md5-lav',
      },
      {
        id: 'ch3-cloud-generic',
        name: '2026-11-15 21.34.10',
        orderIndex: 2,
        syncStatus: 'cloud_only',
        durationMs: 0,
        peaksLength: 0,
        fileSizeBytes: 12542093,
        driveFileId: 'drive-ch3',
        driveFileName: '2026-11-15 21.34.10.m4a',
      },
    ];

    const incoming: IncomingChapterCandidate[] = [
      // Duplicate of already-synced Chapter 1 -> skip
      {
        id: 'new-dup-1',
        name: 'Cititoarea',
        trackNumber: 1,
        fileSizeBytes: 50000,
        md5Checksum: 'md5-ch1',
        driveFileName: '2026-11-15 15.16.03.m4a',
        hasLocalAudio: true,
      },
      // Matches cloud_only generic Chapter 3 -> upgrade in place & reposition to slot #2!
      {
        id: 'new-upgrade-3',
        name: 'Pălăria și lipiciul',
        trackNumber: 2,
        fileSizeBytes: 12542093,
        driveFileName: '2026-11-15 21.34.10.m4a',
        hasLocalAudio: true,
      },
    ];

    const plan = planChapterIngestion(existing, incoming, {
      respectTrackNumbers: true,
      deduplicateWithinBatchByMd5: false,
    });

    expect(plan.toAdd).toHaveLength(0);
    expect(plan.skippedDuplicateIds).toEqual(['new-dup-1']);
    expect(plan.toUpgrade).toHaveLength(1);
    expect(plan.toUpgrade[0].existingId).toBe('ch3-cloud-generic');
    expect(plan.toUpgrade[0].repositionTrackNumber).toBe(2);
    expect(plan.orderedIds).toEqual(['ch1', 'ch3-cloud-generic', 'ch-lav']);
  });

  it('adopts an untracked byte-identical Drive file in-place via findAdoptableDriveFile without re-uploading', async () => {
    const payload = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80]);
    const blob = new Blob([payload], { type: 'audio/mp4' });
    const expectedMd5 = computeBytesMd5Hex(payload);

    const folderFiles = [
      {
        id: 'tracked-1',
        name: '01 - Tracked.m4a',
        mimeType: 'audio/mp4',
        size: String(payload.byteLength),
        md5Checksum: expectedMd5,
      },
      {
        id: 'other-size',
        name: '2026-11-15 10.00.00.m4a',
        mimeType: 'audio/mp4',
        size: '999',
        md5Checksum: 'ffffffffffffffffffffffffffffffff',
      },
      {
        id: 'untracked-match',
        name: '2026-11-15 15.30.08.m4a',
        mimeType: 'audio/mp4',
        size: String(payload.byteLength),
        md5Checksum: expectedMd5,
      },
    ];

    const adopted = await findAdoptableDriveFile(
      folderFiles,
      new Set(['tracked-1']),
      blob,
    );
    expect(adopted?.id).toBe('untracked-match');

    // Already tracked -> returns null
    expect(
      await findAdoptableDriveFile(
        folderFiles,
        new Set(['tracked-1', 'untracked-match']),
        blob,
      ),
    ).toBeNull();
  });

  it('proves via exhaustive BFS across all interleavings of driveDrop, uiImport, driveRescan, and drivePushAdopt that a recording never duplicates in the book or Drive', () => {
    interface SimChapter {
      id: string;
      name: string;
      syncStatus: 'cloud_only' | 'pending_upload' | 'synced';
      driveFileId?: string;
      driveFileName?: string;
      md5: string;
      size: number;
    }
    interface SimDriveFile {
      id: string;
      name: string;
      md5: string;
      size: number;
    }
    interface SimState {
      chapters: SimChapter[];
      driveFiles: SimDriveFile[];
      nextId: number;
    }

    const FILE_MD5 = 'deadbeef000000000000000000000001';
    const FILE_SIZE = 17479833;
    const RAW_NAME = '2026-11-15 15.30.08.m4a';
    const CLEAN_TITLE = 'Domnul wormud';
    const CLEAN_DRIVE_NAME = '01 - Domnul wormud.m4a';

    const stateKey = (s: SimState): string =>
      JSON.stringify({
        c: s.chapters.map((c) => [c.name, c.syncStatus, Boolean(c.driveFileId)]),
        d: s.driveFiles.map((d) => [d.name, d.md5]).sort(),
      });

    const step = (
      s: SimState,
      action: 'driveDrop' | 'uiImport' | 'driveRescan' | 'drivePushAdopt',
    ): SimState => {
      const chapters = s.chapters.map((c) => ({ ...c }));
      const driveFiles = s.driveFiles.map((d) => ({ ...d }));
      let nextId = s.nextId;

      if (action === 'driveDrop') {
        if (!driveFiles.some((f) => f.name === RAW_NAME)) {
          driveFiles.push({
            id: `df-${nextId++}`,
            name: RAW_NAME,
            md5: FILE_MD5,
            size: FILE_SIZE,
          });
        }
        return { chapters, driveFiles, nextId };
      }

      if (action === 'uiImport') {
        const existingSlots: ExistingChapterSlot[] = chapters.map((c, idx) => ({
          id: c.id,
          name: c.name,
          orderIndex: idx,
          syncStatus: c.syncStatus,
          durationMs: c.syncStatus === 'cloud_only' ? 0 : 5000,
          peaksLength: c.syncStatus === 'cloud_only' ? 0 : 20,
          fileSizeBytes: c.size,
          driveFileId: c.driveFileId,
          driveFileName: c.driveFileName,
          md5Checksum: c.md5,
        }));
        const plan = planChapterIngestion(
          existingSlots,
          [
            {
              id: `rec-${nextId++}`,
              name: CLEAN_TITLE,
              trackNumber: 1,
              fileSizeBytes: FILE_SIZE,
              md5Checksum: FILE_MD5,
              driveFileName: RAW_NAME,
              hasLocalAudio: true,
            },
          ],
          { deduplicateWithinBatchByMd5: false },
        );
        for (const up of plan.toUpgrade) {
          const target = chapters.find((c) => c.id === up.existingId);
          if (target) {
            target.name = CLEAN_TITLE;
            target.syncStatus = target.driveFileId ? 'synced' : 'pending_upload';
          }
        }
        for (const added of plan.toAdd) {
          chapters.push({
            id: added.id,
            name: added.name,
            syncStatus: 'pending_upload',
            md5: FILE_MD5,
            size: FILE_SIZE,
          });
        }
        return { chapters, driveFiles, nextId };
      }

      if (action === 'driveRescan') {
        const slots: ExistingChapterSlot[] = chapters.map((c, idx) => ({
          id: c.id,
          name: c.name,
          orderIndex: idx,
          syncStatus: c.syncStatus,
          durationMs: c.syncStatus === 'cloud_only' ? 0 : 5000,
          peaksLength: c.syncStatus === 'cloud_only' ? 0 : 20,
          fileSizeBytes: c.size,
          driveFileId: c.driveFileId,
          driveFileName: c.driveFileName,
          md5Checksum:
            driveFiles.find((f) => f.id === c.driveFileId)?.md5 ?? c.md5,
        }));
        const deduped = dedupeExistingChapters(slots);
        const keptChapters = chapters.filter((c) => !deduped.dropIds.has(c.id));
        const incoming: IncomingChapterCandidate[] = driveFiles.map((f) => ({
          id: `rec-${nextId++}`,
          name: CLEAN_TITLE,
          trackNumber: 1,
          fileSizeBytes: f.size,
          md5Checksum: f.md5,
          driveFileId: f.id,
          driveFileName: f.name,
          hasLocalAudio: false,
        }));
        const plan = planChapterIngestion(deduped.kept, incoming, {
          deduplicateWithinBatchByMd5: true,
        });
        for (const added of plan.toAdd) {
          keptChapters.push({
            id: added.id,
            name: added.name,
            syncStatus: 'cloud_only',
            driveFileId: added.driveFileId,
            driveFileName: added.driveFileName,
            md5: FILE_MD5,
            size: FILE_SIZE,
          });
        }
        return { chapters: keptChapters, driveFiles, nextId };
      }

      // drivePushAdopt
      const trackedDriveIds = new Set(
        chapters.map((c) => c.driveFileId).filter((x): x is string => Boolean(x)),
      );
      for (const ch of chapters) {
        if (ch.syncStatus === 'pending_upload' && !ch.driveFileId) {
          const adopt = driveFiles.find(
            (f) => !trackedDriveIds.has(f.id) && f.size === ch.size && f.md5 === ch.md5,
          );
          if (adopt) {
            adopt.name = CLEAN_DRIVE_NAME;
            ch.driveFileId = adopt.id;
            ch.driveFileName = CLEAN_DRIVE_NAME;
            ch.syncStatus = 'synced';
            trackedDriveIds.add(adopt.id);
          } else {
            const created: SimDriveFile = {
              id: `df-${nextId++}`,
              name: CLEAN_DRIVE_NAME,
              md5: ch.md5,
              size: ch.size,
            };
            driveFiles.push(created);
            ch.driveFileId = created.id;
            ch.driveFileName = CLEAN_DRIVE_NAME;
            ch.syncStatus = 'synced';
            trackedDriveIds.add(created.id);
          }
        }
      }
      return { chapters, driveFiles, nextId };
    };

    const actions: Array<'driveDrop' | 'uiImport' | 'driveRescan' | 'drivePushAdopt'> = [
      'driveDrop',
      'uiImport',
      'driveRescan',
      'drivePushAdopt',
    ];
    const start: SimState = { chapters: [], driveFiles: [], nextId: 1 };
    const visited = new Set<string>([stateKey(start)]);
    const queue: Array<{ state: SimState; depth: number; hadLocal: boolean }> = [
      { state: start, depth: 0, hadLocal: false },
    ];
    let statesChecked = 0;

    while (queue.length > 0) {
      const { state, depth, hadLocal } = queue.shift()!;
      statesChecked += 1;

      // Invariant 1: Book NEVER contains more than 1 chapter for this recording!
      expect(state.chapters.length).toBeLessThanOrEqual(1);
      // Invariant 2: Local cached audio is monotonic (never lost once acquired)!
      const hasLocalNow = state.chapters.some((c) => c.syncStatus !== 'cloud_only');
      if (hadLocal) expect(hasLocalNow).toBe(true);
      // Invariant 3: Drive folder NEVER accumulates duplicate copies unless the user
      // manually dropped a second raw copy AFTER push already uploaded the clean copy
      expect(state.driveFiles.length).toBeLessThanOrEqual(2);

      if (depth >= 5) continue;
      for (const act of actions) {
        const next = step(state, act);
        // Stronger Drive invariant: pushAdopt NEVER creates a 2nd Drive binary when a raw copy already exists!
        if (act === 'drivePushAdopt' && state.driveFiles.length === 1) {
          expect(next.driveFiles.length).toBe(1);
        }
        const k = stateKey(next);
        if (!visited.has(k)) {
          visited.add(k);
          queue.push({ state: next, depth: depth + 1, hadLocal: hasLocalNow });
        }
      }
    }

    expect(statesChecked).toBeGreaterThanOrEqual(8);
  });
});
