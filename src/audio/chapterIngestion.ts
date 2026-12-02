/**
 * Unified Chapter Ingestion, Deduplication & Drive-Adoption Pipeline (CUJ-12 / ADR-05).
 *
 * Single source of truth shared across:
 *   1. Local UI audio imports (`handleImportAudio` in `src/App.tsx`)
 *   2. Google Drive folder rescans (`rescanBookDriveFolder` in `src/drive/syncService.ts`)
 *   3. Google Drive pushes (`pushProjectToDrive` in `src/drive/syncService.ts`)
 *
 * Ensures that regardless of the order of UI imports, Drive drops, Rescans, and
 * Sync pushes, the same audio recording converges to at most one chapter in a book
 * and at most one binary file in the book's Google Drive folder.
 */

import type { SyncStatus } from '../types/models';
import { blobToArrayBuffer } from '../utils/blob';
import {
  buildInsertedChapterOrder,
  isGenericRecorderTitle,
  type TrackedChapterSlot,
} from './audioMetadata';

// ---------------------------------------------------------------------------
// 1. Streaming RFC 1321 MD5 (matches Google Drive API v3 `md5Checksum`)
// ---------------------------------------------------------------------------

const MD5_SHIFT_AMOUNTS = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
] as const;

const MD5_K = new Uint32Array(64);
for (let i = 0; i < 64; i += 1) {
  MD5_K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
}

class IncrementalMd5 {
  private a0 = 0x67452301;
  private b0 = 0xefcdab89;
  private c0 = 0x98badcfe;
  private d0 = 0x10325476;
  private readonly tail = new Uint8Array(64);
  private tailLen = 0;
  private totalBytes = 0;
  private readonly words = new Uint32Array(16);

  private processBlock(block: Uint8Array, offset: number): void {
    const M = this.words;
    for (let i = 0; i < 16; i += 1) {
      const o = offset + i * 4;
      M[i] =
        (block[o] |
          (block[o + 1] << 8) |
          (block[o + 2] << 16) |
          (block[o + 3] << 24)) >>>
        0;
    }

    let A = this.a0;
    let B = this.b0;
    let C = this.c0;
    let D = this.d0;

    for (let i = 0; i < 64; i += 1) {
      let F: number;
      let g: number;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) & 15;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) & 15;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) & 15;
      }

      const sum = (F + A + MD5_K[i] + M[g]) >>> 0;
      A = D;
      D = C;
      C = B;
      const s = MD5_SHIFT_AMOUNTS[i];
      const rot = ((sum << s) | (sum >>> (32 - s))) >>> 0;
      B = (B + rot) >>> 0;
    }

    this.a0 = (this.a0 + A) >>> 0;
    this.b0 = (this.b0 + B) >>> 0;
    this.c0 = (this.c0 + C) >>> 0;
    this.d0 = (this.d0 + D) >>> 0;
  }

  update(bytes: Uint8Array): void {
    if (bytes.length === 0) return;
    this.totalBytes += bytes.length;
    let offset = 0;

    if (this.tailLen > 0) {
      const need = 64 - this.tailLen;
      if (bytes.length < need) {
        this.tail.set(bytes, this.tailLen);
        this.tailLen += bytes.length;
        return;
      }
      this.tail.set(bytes.subarray(0, need), this.tailLen);
      this.processBlock(this.tail, 0);
      this.tailLen = 0;
      offset = need;
    }

    while (offset + 64 <= bytes.length) {
      this.processBlock(bytes, offset);
      offset += 64;
    }

    if (offset < bytes.length) {
      this.tail.set(bytes.subarray(offset), 0);
      this.tailLen = bytes.length - offset;
    }
  }

  digestHex(): string {
    const bitLenLo = ((this.totalBytes & 0x1fffffff) * 8) >>> 0;
    const bitLenHi = Math.floor(this.totalBytes / 0x20000000) >>> 0;

    // Pad with 0x80, zeros until length ≡ 56 (mod 64), then 64-bit little-endian bit length
    const padLen = this.tailLen < 56 ? 56 - this.tailLen : 120 - this.tailLen;
    const pad = new Uint8Array(padLen + 8);
    pad[0] = 0x80;
    const view = new DataView(pad.buffer);
    view.setUint32(padLen, bitLenLo, true);
    view.setUint32(padLen + 4, bitLenHi, true);

    const savedTotal = this.totalBytes;
    this.update(pad);
    this.totalBytes = savedTotal;

    const out = new Uint8Array(16);
    const outView = new DataView(out.buffer);
    outView.setUint32(0, this.a0, true);
    outView.setUint32(4, this.b0, true);
    outView.setUint32(8, this.c0, true);
    outView.setUint32(12, this.d0, true);

    let hex = '';
    for (let i = 0; i < 16; i += 1) {
      hex += out[i].toString(16).padStart(2, '0');
    }
    return hex;
  }
}

export function computeBytesMd5Hex(bytes: Uint8Array): string {
  const md5 = new IncrementalMd5();
  md5.update(bytes);
  return md5.digestHex();
}

const MD5_STREAM_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MB slices for O(1) RAM

/**
 * Computes lowercase 32-char hex MD5 matching Google Drive API v3 `md5Checksum`,
 * streaming the Blob in 2 MB slices to keep memory flat on mobile devices.
 */
export async function computeBlobMd5Hex(blob: Blob): Promise<string> {
  const md5 = new IncrementalMd5();
  for (let offset = 0; offset < blob.size; offset += MD5_STREAM_CHUNK_BYTES) {
    const end = Math.min(blob.size, offset + MD5_STREAM_CHUNK_BYTES);
    const buf = await blobToArrayBuffer(blob.slice(offset, end));
    md5.update(new Uint8Array(buf));
  }
  return md5.digestHex();
}

// ---------------------------------------------------------------------------
// 2. Canonical Chapter Identity, Title Normalization & Authority Ranking
// ---------------------------------------------------------------------------

export function normalizeChapterTitleForMatch(
  raw: string | undefined | null,
): string {
  if (!raw) return '';
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function makeChapterTitleSizeKey(
  title: string | undefined | null,
  fileSizeBytes: number,
): string | null {
  if (!Number.isFinite(fileSizeBytes) || fileSizeBytes <= 0) return null;
  const norm = normalizeChapterTitleForMatch(title);
  if (!norm) return null;
  return `${norm}::${Math.floor(fileSizeBytes)}`;
}

export interface ChapterAuthorityDescriptor {
  id: string;
  name: string;
  orderIndex: number;
  syncStatus: SyncStatus;
  durationMs: number;
  peaksLength: number;
}

/**
 * Deterministic authority comparator used whenever two chapter entries represent
 * the same audio content:
 *   1. Locally cached audio (`syncStatus !== 'cloud_only'`) beats `cloud_only`
 *   2. Non-generic chapter title beats auto-generated timestamp/default title
 *   3. Hydrated audio metadata (`durationMs > 0 || peaksLength > 0`) beats unhydrated
 *   4. Earlier `orderIndex` wins ties
 */
export function compareChapterAuthority(
  a: ChapterAuthorityDescriptor,
  b: ChapterAuthorityDescriptor,
): number {
  const aLocal = a.syncStatus !== 'cloud_only' ? 1 : 0;
  const bLocal = b.syncStatus !== 'cloud_only' ? 1 : 0;
  if (aLocal !== bLocal) return bLocal - aLocal;

  const aNamed = !isGenericRecorderTitle(a.name) ? 1 : 0;
  const bNamed = !isGenericRecorderTitle(b.name) ? 1 : 0;
  if (aNamed !== bNamed) return bNamed - aNamed;

  const aHydrated = a.durationMs > 0 || a.peaksLength > 0 ? 1 : 0;
  const bHydrated = b.durationMs > 0 || b.peaksLength > 0 ? 1 : 0;
  if (aHydrated !== bHydrated) return bHydrated - aHydrated;

  if (a.orderIndex !== b.orderIndex) return a.orderIndex - b.orderIndex;
  return a.id.localeCompare(b.id);
}

// ---------------------------------------------------------------------------
// 3. Unified Existing-Chapter Deduplication & Ingestion Planner
// ---------------------------------------------------------------------------

export interface ExistingChapterSlot extends ChapterAuthorityDescriptor {
  fileSizeBytes: number;
  driveFileId?: string;
  driveFileName?: string;
  md5Checksum?: string;
  /** Optional embedded-tag-resolved title when existing chapter still has a generic name. */
  resolvedName?: string;
}

export interface ExistingDedupeResult<T extends ExistingChapterSlot> {
  kept: T[];
  dropIds: Set<string>;
  trackedMd5s: Set<string>;
  trackedTitleSizes: Set<string>;
}

/**
 * Deduplicates an existing book's chapter list in authority order.
 * Safety invariant: ONLY `cloud_only` duplicates are ever placed in `dropIds`;
 * locally cached / pending recordings are never auto-deleted.
 */
export function dedupeExistingChapters<T extends ExistingChapterSlot>(
  existing: readonly T[],
): ExistingDedupeResult<T> {
  const ranked = existing.slice().sort(compareChapterAuthority);
  const trackedMd5s = new Set<string>();
  const trackedTitleSizes = new Set<string>();
  const dropIds = new Set<string>();

  for (const item of ranked) {
    const md5 = item.md5Checksum?.trim().toLowerCase() || '';
    const currentKey = !isGenericRecorderTitle(item.name)
      ? makeChapterTitleSizeKey(item.name, item.fileSizeBytes)
      : null;
    const resolvedKey =
      item.resolvedName && !isGenericRecorderTitle(item.resolvedName)
        ? makeChapterTitleSizeKey(item.resolvedName, item.fileSizeBytes)
        : null;

    const isDupByMd5 = Boolean(md5 && trackedMd5s.has(md5));
    const isDupByTitleSize = Boolean(
      (currentKey && trackedTitleSizes.has(currentKey)) ||
        (resolvedKey && trackedTitleSizes.has(resolvedKey)),
    );

    if (item.syncStatus === 'cloud_only' && (isDupByMd5 || isDupByTitleSize)) {
      dropIds.add(item.id);
      continue;
    }

    if (md5) trackedMd5s.add(md5);
    if (currentKey) trackedTitleSizes.add(currentKey);
    if (resolvedKey) trackedTitleSizes.add(resolvedKey);
  }

  return {
    kept: existing.filter((item) => !dropIds.has(item.id)),
    dropIds,
    trackedMd5s,
    trackedTitleSizes,
  };
}

export interface IncomingChapterCandidate {
  id: string;
  name: string;
  trackNumber?: number;
  fileSizeBytes: number;
  md5Checksum?: string;
  driveFileId?: string;
  driveFileName?: string;
  /** True when the incoming candidate carries local audio bytes (e.g. UI import). */
  hasLocalAudio: boolean;
}

export interface PlannedChapterUpgrade<T extends IncomingChapterCandidate> {
  existingId: string;
  candidate: T;
  repositionTrackNumber?: number;
}

export interface ChapterIngestionPlan<T extends IncomingChapterCandidate> {
  toAdd: T[];
  toUpgrade: Array<PlannedChapterUpgrade<T>>;
  skippedDuplicateIds: string[];
  orderedIds: string[];
}

export interface PlanChapterIngestionOptions {
  respectTrackNumbers?: boolean;
  /**
   * When true (Drive Rescan), deduplicate identical MD5 or (title, size) items
   * appearing within the same incoming batch. When false (explicit UI file picker),
   * still deduplicate against existing chapters and exact same (title, size) within
   * the batch, while allowing distinct user-named files in one batch.
   */
  deduplicateWithinBatchByMd5?: boolean;
  /** Existing chapters that should be repositioned to a newly resolved 1-based track slot. */
  existingRepositionSlots?: readonly TrackedChapterSlot[];
}

/**
 * Unified pure chapter ingestion planner shared by UI Audio Import and Drive Rescan.
 *
 * Guarantees:
 *   - Incoming files matching an existing `cloud_only` chapter (by `driveFileId`,
 *     `md5Checksum`, or `(normalizedTitle, fileSizeBytes)`) upgrade that chapter
 *     in-place when `hasLocalAudio` is true rather than creating a duplicate.
 *   - Incoming files matching an existing chapter of equal/higher authority are skipped.
 *   - Brand-new and repositioned tracked chapters are placed cleanly at their
 *     1-based `trackNumber` slot via `buildInsertedChapterOrder`.
 */
export function planChapterIngestion<T extends IncomingChapterCandidate>(
  existing: readonly ExistingChapterSlot[],
  incoming: readonly T[],
  options?: PlanChapterIngestionOptions,
): ChapterIngestionPlan<T> {
  const respectTrackNumbers = options?.respectTrackNumbers ?? true;
  const deduplicateWithinBatchByMd5 =
    options?.deduplicateWithinBatchByMd5 ?? true;

  const existingById = new Map<string, ExistingChapterSlot>();
  const existingByDriveId = new Map<string, ExistingChapterSlot>();
  const existingByDriveName = new Map<string, ExistingChapterSlot>();
  const existingByMd5 = new Map<string, ExistingChapterSlot>();
  const existingByTitleSize = new Map<string, ExistingChapterSlot>();

  // Index existing chapters in descending authority order so lookups always resolve
  // to the highest-authority copy.
  const rankedExisting = existing.slice().sort(compareChapterAuthority);
  for (const ex of rankedExisting) {
    existingById.set(ex.id, ex);
    if (ex.driveFileId && !existingByDriveId.has(ex.driveFileId)) {
      existingByDriveId.set(ex.driveFileId, ex);
    }
    const lowerDriveName = ex.driveFileName?.trim().toLowerCase();
    if (lowerDriveName && !existingByDriveName.has(lowerDriveName)) {
      existingByDriveName.set(lowerDriveName, ex);
    }
    const md5 = ex.md5Checksum?.trim().toLowerCase();
    if (md5 && !existingByMd5.has(md5)) {
      existingByMd5.set(md5, ex);
    }
    const curKey = !isGenericRecorderTitle(ex.name)
      ? makeChapterTitleSizeKey(ex.name, ex.fileSizeBytes)
      : null;
    if (curKey && !existingByTitleSize.has(curKey)) {
      existingByTitleSize.set(curKey, ex);
    }
    const resKey =
      ex.resolvedName && !isGenericRecorderTitle(ex.resolvedName)
        ? makeChapterTitleSizeKey(ex.resolvedName, ex.fileSizeBytes)
        : null;
    if (resKey && !existingByTitleSize.has(resKey)) {
      existingByTitleSize.set(resKey, ex);
    }
  }

  const batchMd5s = new Set<string>();
  const batchTitleSizes = new Set<string>();
  const upgradedExistingIds = new Set<string>();

  const toAdd: T[] = [];
  const toUpgrade: Array<PlannedChapterUpgrade<T>> = [];
  const skippedDuplicateIds: string[] = [];
  const repositionSlots: TrackedChapterSlot[] = [
    ...(options?.existingRepositionSlots ?? []),
  ];
  const incomingSlots: TrackedChapterSlot[] = [];

  for (const cand of incoming) {
    const md5 = cand.md5Checksum?.trim().toLowerCase() || '';
    const titleSizeKey = makeChapterTitleSizeKey(cand.name, cand.fileSizeBytes);
    const lowerDriveName = cand.driveFileName?.trim().toLowerCase() || '';

    const matchedExisting =
      (cand.driveFileId ? existingByDriveId.get(cand.driveFileId) : undefined) ??
      (lowerDriveName ? existingByDriveName.get(lowerDriveName) : undefined) ??
      (md5 ? existingByMd5.get(md5) : undefined) ??
      (titleSizeKey ? existingByTitleSize.get(titleSizeKey) : undefined);

    if (matchedExisting) {
      if (
        cand.hasLocalAudio &&
        matchedExisting.syncStatus === 'cloud_only' &&
        !upgradedExistingIds.has(matchedExisting.id)
      ) {
        upgradedExistingIds.add(matchedExisting.id);
        const shouldReposition =
          respectTrackNumbers &&
          typeof cand.trackNumber === 'number' &&
          cand.trackNumber >= 1 &&
          isGenericRecorderTitle(matchedExisting.name);
        toUpgrade.push({
          existingId: matchedExisting.id,
          candidate: cand,
          repositionTrackNumber: shouldReposition ? cand.trackNumber : undefined,
        });
        if (shouldReposition) {
          repositionSlots.push({
            id: matchedExisting.id,
            trackNumber: cand.trackNumber,
          });
        }
      } else {
        skippedDuplicateIds.push(cand.id);
      }
      continue;
    }

    if (
      (deduplicateWithinBatchByMd5 && md5 && batchMd5s.has(md5)) ||
      (titleSizeKey && batchTitleSizes.has(titleSizeKey))
    ) {
      skippedDuplicateIds.push(cand.id);
      continue;
    }

    if (md5) batchMd5s.add(md5);
    if (titleSizeKey) batchTitleSizes.add(titleSizeKey);
    toAdd.push(cand);
    incomingSlots.push({ id: cand.id, trackNumber: cand.trackNumber });
  }

  const repositionIdSet = new Set(repositionSlots.map((s) => s.id));
  const baseIds = existing
    .filter((ex) => !repositionIdSet.has(ex.id))
    .map((ex) => ex.id);
  const allSlots = [...repositionSlots, ...incomingSlots];
  const orderedIds =
    allSlots.length > 0
      ? buildInsertedChapterOrder(baseIds, allSlots, { respectTrackNumbers })
      : baseIds;

  return {
    toAdd,
    toUpgrade,
    skippedDuplicateIds,
    orderedIds,
  };
}

// ---------------------------------------------------------------------------
// 4. Size-Gated Drive File Adoption (prevents duplicate Drive uploads on Push)
// ---------------------------------------------------------------------------

export interface AdoptableDriveFileCandidate {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  md5Checksum?: string;
}

/**
 * Before uploading a local audio blob to Google Drive, checks if an untracked
 * file inside the same book folder already contains the exact same bytes
 * (size-gated MD5 match). If found, `pushProjectToDrive` adopts and renames the
 * existing Drive file in-place instead of uploading a duplicate binary!
 */
export async function findAdoptableDriveFile<
  T extends AdoptableDriveFileCandidate,
>(
  folderFiles: readonly T[],
  trackedDriveIds: ReadonlySet<string>,
  blob: Blob,
  excludedFileIds?: ReadonlySet<string>,
): Promise<T | null> {
  if (blob.size <= 0 || folderFiles.length === 0) return null;

  const sizeMatches = folderFiles.filter((f) => {
    if (trackedDriveIds.has(f.id)) return false;
    if (excludedFileIds?.has(f.id)) return false;
    if (!f.md5Checksum) return false;
    const fSize = Number(f.size);
    return Number.isFinite(fSize) && fSize === blob.size;
  });

  if (sizeMatches.length === 0) return null;

  const blobMd5 = await computeBlobMd5Hex(blob);
  return (
    sizeMatches.find(
      (f) => f.md5Checksum?.trim().toLowerCase() === blobMd5,
    ) ?? null
  );
}
