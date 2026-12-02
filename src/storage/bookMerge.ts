import type {
  ActiveDraft,
  BookMergeRedirect,
  BookProject,
  PlaybackProgress,
  Recording,
} from '../types/models';
import {
  getDb,
  getPlaybackProgress,
  getProject,
  listBookMergeRedirects,
  listDrafts,
  listProjectRecordings,
  listProjects,
} from './db';
import { buildChapterDriveFileName } from '../utils/format';
import { buildChapterYotoFingerprint } from '../yoto/yotoUploadService';

export type MergeChapterOrder = 'append' | 'chronological';

export interface MergeBooksOptions {
  chapterOrder?: MergeChapterOrder;
  coverSource?: 'primary' | 'secondary';
  yotoLinkSource?: 'primary' | 'secondary';
  hasLinkedDrive?: boolean;
  /** When true (sync-time redirect absorption), never resurrect chapters already tombstoned on Primary. */
  respectTargetTombstones?: boolean;
  now?: number;
}

export interface MergeBooksResult {
  primaryProject: BookProject;
  mergedChapterCount: number;
  movedDraftCount: number;
  redirect: BookMergeRedirect;
}

/**
 * Normalizes a book title for duplicate detection:
 * case-insensitive, diacritic-stripped, punctuation-stripped, and ignores leading articles ("the", "a", "an").
 */
export function normalizeBookTitle(title: string): string {
  const cleaned = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const withoutArticle = cleaned.replace(/^(the|a|an)\s+/, '').trim();
  return withoutArticle || cleaned;
}

/**
 * Returns the first existing book whose normalized title matches `title` (if non-empty).
 */
export function findDuplicateTitleMatch(
  title: string,
  projects: readonly BookProject[],
  excludeProjectId?: string,
): BookProject | null {
  const norm = normalizeBookTitle(title);
  if (norm.length < 2) return null;
  for (const project of projects) {
    if (excludeProjectId && project.id === excludeProjectId) continue;
    if (normalizeBookTitle(project.title) === norm) {
      return project;
    }
  }
  return null;
}

/**
 * Only writable, non-imported books can be merged.
 * Read-only Listener books and pull-mirrored Imported books are excluded.
 */
export function canMergeBook(project: BookProject): boolean {
  return project.accessRole !== 'reader' && !project.importedFrom;
}

/**
 * Picks the sensible default Primary (kept) vs Secondary (absorbed) book:
 * prefers the book with more chapters; tie-breaks on earlier `createdAt`, then lexicographical `id`.
 */
export function pickDefaultPrimaryBook(
  bookA: BookProject,
  chapterCountA: number,
  bookB: BookProject,
  chapterCountB: number,
): { primary: BookProject; secondary: BookProject } {
  if (chapterCountA !== chapterCountB) {
    return chapterCountA > chapterCountB
      ? { primary: bookA, secondary: bookB }
      : { primary: bookB, secondary: bookA };
  }
  if (bookA.createdAt !== bookB.createdAt) {
    return bookA.createdAt < bookB.createdAt
      ? { primary: bookA, secondary: bookB }
      : { primary: bookB, secondary: bookA };
  }
  return bookA.id <= bookB.id
    ? { primary: bookA, secondary: bookB }
    : { primary: bookB, secondary: bookA };
}

export interface SavedBookEditInput {
  id: string;
  title: string;
  author: string;
  description: string;
  coverColor: string;
  hasCover: boolean;
  coverMimeType?: string;
  coverUpdatedAt?: number;
  coverRemoved?: boolean;
  isSharedLibrary: boolean;
  hasLinkedDrive: boolean;
  now: number;
}

/**
 * Pure BookProject create/update builder used by `App.tsx` (`handleSaveBook`).
 * Always spreads `...existing` on edits so device-local and unedited fields
 * (such as `yotoCardId`, `yotoLastSyncedAt`, `narrator`, `dedicatedTo`, `language`,
 * `tags`, `driveFolderId`, `deletedRecordingIds`, and future schema fields)
 * can NEVER be silently dropped.
 */
export function buildSavedBookProject(
  existing: BookProject | null | undefined,
  input: SavedBookEditInput,
): BookProject {
  if (existing) {
    return {
      ...existing,
      id: existing.id,
      title: input.title,
      author: input.author,
      description: input.description,
      coverColor: input.coverColor,
      hasCover: input.hasCover,
      coverMimeType: input.coverMimeType,
      coverUpdatedAt: input.coverUpdatedAt,
      driveCoverFileId: input.coverRemoved
        ? undefined
        : existing.driveCoverFileId,
      syncStatus: input.hasLinkedDrive ? 'pending_upload' : 'local_only',
      updatedAt: input.now,
    };
  }
  return {
    id: input.id,
    title: input.title,
    author: input.author,
    narrator: '',
    dedicatedTo: '',
    description: input.description,
    language: '',
    tags: [],
    coverColor: input.coverColor,
    hasCover: input.hasCover,
    coverMimeType: input.coverMimeType,
    coverUpdatedAt: input.coverUpdatedAt,
    isShared: input.isSharedLibrary,
    accessRole: 'owner',
    syncStatus: input.hasLinkedDrive ? 'pending_upload' : 'local_only',
    createdAt: input.now,
    updatedAt: input.now,
  };
}

/**
 * Normalizes any cached Yoto transcode fingerprint onto the content-addressed format
 * (invariant to metadata timestamp bumps on reorder/rename/merge).
 */
export function rekeyYotoFingerprintOnTimestampChange(
  rec: Recording,
  _nextUpdatedAt: number,
): string | undefined {
  if (!rec.yotoTranscodedSha256 || !rec.yotoSourceFingerprint) {
    return rec.yotoSourceFingerprint;
  }
  if (rec.yotoSourceFingerprint.endsWith(':ln=1')) {
    return buildChapterYotoFingerprint(rec, true);
  }
  if (rec.yotoSourceFingerprint.endsWith(':ln=0')) {
    return buildChapterYotoFingerprint(rec, false);
  }
  return rec.yotoSourceFingerprint;
}

/**
 * Deterministic total-order LWW comparator for two merge redirects sharing the same `secondaryProjectId`.
 * Returns true iff `candidate` strictly beats `current`.
 */
export function shouldPreferRedirect(
  current: BookMergeRedirect,
  candidate: BookMergeRedirect,
): boolean {
  if (candidate.mergedAt !== current.mergedAt) {
    return candidate.mergedAt > current.mergedAt;
  }
  return candidate.intoProjectId > current.intoProjectId;
}

function mergeFolderId(
  a: string | undefined,
  b: string | undefined,
): string | undefined {
  if (!a && !b) return undefined;
  if (a && !b) return a;
  if (!a && b) return b;
  return a! <= b! ? a : b;
}

/**
 * Pure Join-Semilattice CRDT merge for two book-merge redirect maps.
 * Guarantees Idempotence, Commutativity, and Associativity (Strong Eventual Consistency).
 * Ignores invalid self-redirects (`secondaryProjectId === intoProjectId`).
 */
export function mergeRedirectMaps(
  mapA: Readonly<Record<string, BookMergeRedirect>>,
  mapB: Readonly<Record<string, BookMergeRedirect>>,
): Record<string, BookMergeRedirect> {
  const result: Record<string, BookMergeRedirect> = {};
  const keys = Array.from(
    new Set([...Object.keys(mapA), ...Object.keys(mapB)]),
  ).sort();

  for (const key of keys) {
    const rawA = mapA[key];
    const rawB = mapB[key];
    const validA =
      rawA && rawA.intoProjectId && rawA.intoProjectId !== key ? rawA : undefined;
    const validB =
      rawB && rawB.intoProjectId && rawB.intoProjectId !== key ? rawB : undefined;

    if (validA && validB) {
      const bBeatsA = shouldPreferRedirect(validA, validB);
      const winner = bBeatsA ? validB : validA;
      const folderId = mergeFolderId(
        validA.secondaryDriveFolderId,
        validB.secondaryDriveFolderId,
      );
      result[key] = {
        secondaryProjectId: key,
        intoProjectId: winner.intoProjectId,
        mergedAt: winner.mergedAt,
        ...(folderId ? { secondaryDriveFolderId: folderId } : {}),
      };
    } else if (validA) {
      result[key] = {
        secondaryProjectId: key,
        intoProjectId: validA.intoProjectId,
        mergedAt: validA.mergedAt,
        ...(validA.secondaryDriveFolderId
          ? { secondaryDriveFolderId: validA.secondaryDriveFolderId }
          : {}),
      };
    } else if (validB) {
      result[key] = {
        secondaryProjectId: key,
        intoProjectId: validB.intoProjectId,
        mergedAt: validB.mergedAt,
        ...(validB.secondaryDriveFolderId
          ? { secondaryDriveFolderId: validB.secondaryDriveFolderId }
          : {}),
      };
    }
  }

  return result;
}

/**
 * Resolves transitive redirects (`C -> B -> A` => `A`) with deterministic cycle breaking.
 * If concurrent offline merges ever create a cycle (`A -> B` and `B -> A`), every device
 * deterministically converges to the lexicographically smallest project ID in the cycle.
 */
export function resolveCanonicalProjectId(
  projectId: string,
  redirects: Readonly<Record<string, BookMergeRedirect>>,
): string {
  const path: string[] = [];
  const indexById = new Map<string, number>();
  let current = projectId;

  while (true) {
    const existingIdx = indexById.get(current);
    if (existingIdx !== undefined) {
      const cycle = path.slice(existingIdx);
      let canonical = cycle[0];
      for (let i = 1; i < cycle.length; i += 1) {
        if (cycle[i] < canonical) canonical = cycle[i];
      }
      return canonical;
    }
    indexById.set(current, path.length);
    path.push(current);

    const next = redirects[current]?.intoProjectId;
    if (!next || next === current) {
      return current;
    }
    current = next;
  }
}

export function redirectListToMap(
  list: readonly BookMergeRedirect[],
): Record<string, BookMergeRedirect> {
  const map: Record<string, BookMergeRedirect> = {};
  for (const item of list) {
    if (!item.secondaryProjectId || !item.intoProjectId) continue;
    if (item.secondaryProjectId === item.intoProjectId) continue;
    map[item.secondaryProjectId] = item;
  }
  return map;
}

/**
 * Pure chapter combiner used by both `MergeBooksSheet` preview and `mergeBooksLocally`.
 * Preserves each chapter's `id`, `recordedBy`, `notes`, `peaks`, local masters, and Yoto cache.
 */
export function combineMergedChapters(
  primaryId: string,
  primaryRecs: readonly Recording[],
  secondaryRecs: readonly Recording[],
  order: MergeChapterOrder,
  now: number,
  options?: {
    hasLinkedDrive?: boolean;
    primaryDriveFolderId?: string;
    secondaryDriveFolderId?: string;
  },
): Recording[] {
  const primarySorted = primaryRecs
    .slice()
    .sort((a, b) => a.orderIndex - b.orderIndex || a.createdAt - b.createdAt);
  const secondarySorted = secondaryRecs
    .slice()
    .sort((a, b) => a.orderIndex - b.orderIndex || a.createdAt - b.createdAt);

  // Deduplicate by recording ID (preferring newer updatedAt)
  const seen = new Map<string, Recording>();
  const orderedSource: Recording[] = [];

  const pushDeduped = (rec: Recording) => {
    const prev = seen.get(rec.id);
    if (!prev) {
      seen.set(rec.id, rec);
      orderedSource.push(rec);
    } else if (rec.updatedAt > prev.updatedAt) {
      const merged: Recording =
        prev.projectId === primaryId && rec.projectId !== primaryId
          ? {
              ...prev,
              name: rec.name,
              notes: rec.notes || prev.notes,
              recordedBy: rec.recordedBy ?? prev.recordedBy,
              updatedAt: rec.updatedAt,
            }
          : rec;
      seen.set(rec.id, merged);
      const idx = orderedSource.findIndex((r) => r.id === rec.id);
      if (idx >= 0) orderedSource[idx] = merged;
    }
  };

  if (order === 'chronological') {
    const all = [...primarySorted, ...secondarySorted].sort(
      (a, b) =>
        a.createdAt - b.createdAt ||
        a.orderIndex - b.orderIndex ||
        a.id.localeCompare(b.id),
    );
    for (const r of all) pushDeduped(r);
  } else {
    for (const r of primarySorted) pushDeduped(r);
    for (const r of secondarySorted) pushDeduped(r);
  }

  const sameDriveFolder = Boolean(
    options?.primaryDriveFolderId &&
      options?.secondaryDriveFolderId &&
      options.primaryDriveFolderId === options.secondaryDriveFolderId,
  );

  return orderedSource.map((rec, index) => {
    const movedFromSecondary = rec.projectId !== primaryId;
    const orderChanged = rec.orderIndex !== index;
    const needsTimestampBump = movedFromSecondary || orderChanged;
    const nextUpdatedAt = needsTimestampBump
      ? Math.max(rec.updatedAt + 1, now)
      : rec.updatedAt;

    const desiredDriveName = buildChapterDriveFileName(
      index,
      rec.name,
      rec.extension,
    );

    let pendingDriveCopyFromFileId = rec.pendingDriveCopyFromFileId;
    let nextSyncStatus = rec.syncStatus;

    if (movedFromSecondary) {
      if (rec.driveFileId && !sameDriveFolder) {
        // Keep driveFileId intact so cloud_only playback still works before sync,
        // while flagging Drive sync to server-side copy the file into Primary's folder.
        pendingDriveCopyFromFileId = rec.driveFileId;
        if (rec.syncStatus === 'synced') {
          nextSyncStatus = 'pending_upload';
        }
      } else if (!rec.driveFileId && options?.hasLinkedDrive) {
        nextSyncStatus = 'pending_upload';
      }
    }

    const nextYotoFingerprint = needsTimestampBump
      ? rekeyYotoFingerprintOnTimestampChange(rec, nextUpdatedAt)
      : rec.yotoSourceFingerprint;

    const nextDriveFileName =
      rec.driveFileId && !pendingDriveCopyFromFileId && rec.driveFileName
        ? rec.driveFileName
        : desiredDriveName;

    return {
      ...rec,
      projectId: primaryId,
      orderIndex: index,
      driveFileName: nextDriveFileName,
      pendingDriveCopyFromFileId,
      yotoSourceFingerprint: nextYotoFingerprint,
      syncStatus: nextSyncStatus,
      updatedAt: nextUpdatedAt,
    };
  });
}

function mergePlaybackProgressRecords(
  primaryId: string,
  primaryProg: PlaybackProgress | undefined,
  secondaryProg: PlaybackProgress | undefined,
): PlaybackProgress | undefined {
  if (!primaryProg && !secondaryProg) return undefined;
  if (primaryProg && !secondaryProg) return primaryProg;
  if (!primaryProg && secondaryProg) {
    return {
      ...secondaryProg,
      projectId: primaryId,
    };
  }
  const newer =
    secondaryProg!.updatedAt > primaryProg!.updatedAt ? secondaryProg! : primaryProg!;
  const completed = Array.from(
    new Set([
      ...(primaryProg!.completedRecordingIds ?? []),
      ...(secondaryProg!.completedRecordingIds ?? []),
    ]),
  );
  return {
    projectId: primaryId,
    recordingId: newer.recordingId,
    positionSec: newer.positionSec,
    durationSec: newer.durationSec,
    completedRecordingIds: completed,
    updatedAt: Math.max(primaryProg!.updatedAt, secondaryProg!.updatedAt),
  };
}

/**
 * Atomically merges `secondaryId` into `primaryId` inside IndexedDB:
 * - Re-parents chapters (preserving audio blobs, local masters, narrator attribution, and Yoto cache)
 * - Fills blank metadata, adopts chosen cover & Yoto playlist link
 * - Merges playback progress & re-parents any active recording draft
 * - Persists a durable `BookMergeRedirect` so offline merges sync cleanly without resurrecting Secondary
 */
export async function mergeBooksLocally(
  primaryId: string,
  secondaryId: string,
  options: MergeBooksOptions = {},
): Promise<MergeBooksResult> {
  if (primaryId === secondaryId) {
    throw new Error('Cannot merge a book with itself.');
  }

  const primary = await getProject(primaryId);
  const secondary = await getProject(secondaryId);
  if (!primary || !secondary) {
    throw new Error('Both books must exist to merge.');
  }
  if (!canMergeBook(primary) || !canMergeBook(secondary)) {
    throw new Error('Read-only or imported books cannot be merged.');
  }

  const now = options.now ?? Date.now();
  const chapterOrder: MergeChapterOrder = options.chapterOrder ?? 'append';

  const [
    primaryRecs,
    secondaryRecs,
    primaryProgress,
    secondaryProgress,
    allDrafts,
    existingRedirects,
  ] = await Promise.all([
    listProjectRecordings(primaryId),
    listProjectRecordings(secondaryId),
    getPlaybackProgress(primaryId),
    getPlaybackProgress(secondaryId),
    listDrafts(),
    listBookMergeRedirects(),
  ]);

  const db = await getDb();
  const secondaryCoverRaw = secondary.hasCover
    ? await db.get('projectCovers', secondaryId)
    : undefined;

  const useSecondaryCover =
    options.coverSource === 'secondary'
      ? Boolean(secondary.hasCover && secondaryCoverRaw)
      : !primary.hasCover && Boolean(secondary.hasCover && secondaryCoverRaw);

  const hasLinkedDrive =
    options.hasLinkedDrive ??
    Boolean(
      primary.driveFolderId ||
        secondary.driveFolderId ||
        primary.syncStatus === 'synced' ||
        primary.syncStatus === 'pending_upload',
    );

  const primaryDeletedSet = new Set(primary.deletedRecordingIds ?? []);
  const droppedTombstonedSecondaryRecs = options.respectTargetTombstones
    ? secondaryRecs.filter((r) => primaryDeletedSet.has(r.id))
    : [];
  const survivingSecondaryRecs = options.respectTargetTombstones
    ? secondaryRecs.filter((r) => !primaryDeletedSet.has(r.id))
    : secondaryRecs;

  const mergedRecs = combineMergedChapters(
    primaryId,
    primaryRecs,
    survivingSecondaryRecs,
    chapterOrder,
    now,
    {
      hasLinkedDrive,
      primaryDriveFolderId: primary.driveFolderId,
      secondaryDriveFolderId: secondary.driveFolderId,
    },
  );

  // Merge deletion tombstones, excluding any surviving chapter ID
  const survivingRecIds = new Set(mergedRecs.map((r) => r.id));
  const mergedDeletedIds = Array.from(
    new Set([
      ...(primary.deletedRecordingIds ?? []),
      ...(secondary.deletedRecordingIds ?? []),
    ]),
  )
    .filter((id) => !survivingRecIds.has(id))
    .sort();

  // Resolve Yoto link: keep explicit choice, else primary, else inherit secondary
  const chooseSecondaryYoto =
    options.yotoLinkSource === 'secondary'
      ? Boolean(secondary.yotoCardId)
      : !primary.yotoCardId && Boolean(secondary.yotoCardId);

  const nextYotoCardId = chooseSecondaryYoto
    ? secondary.yotoCardId
    : primary.yotoCardId;
  const nextYotoLastSyncedAt = chooseSecondaryYoto
    ? secondary.yotoLastSyncedAt
    : primary.yotoLastSyncedAt;

  const nextPrimary: BookProject = {
    ...primary,
    author: primary.author.trim() ? primary.author : secondary.author,
    description: primary.description.trim()
      ? primary.description
      : secondary.description,
    hasCover: useSecondaryCover ? true : primary.hasCover,
    coverMimeType: useSecondaryCover
      ? secondary.coverMimeType
      : primary.coverMimeType,
    coverUpdatedAt: useSecondaryCover ? now : primary.coverUpdatedAt,
    // Keep primary.driveCoverFileId intact so Drive updates cover.jpg in place
    // instead of creating a duplicate cover.jpg file inside Primary's folder.
    driveCoverFileId: primary.driveCoverFileId,
    isShared: Boolean(primary.isShared || secondary.isShared),
    deletedRecordingIds: mergedDeletedIds.length ? mergedDeletedIds : undefined,
    yotoCardId: nextYotoCardId,
    yotoLastSyncedAt: nextYotoLastSyncedAt,
    syncStatus: hasLinkedDrive ? 'pending_upload' : primary.syncStatus,
    syncError: undefined,
    updatedAt: Math.max(primary.updatedAt + 1, secondary.updatedAt + 1, now),
  };

  const mergedProgress = mergePlaybackProgressRecords(
    primaryId,
    primaryProgress,
    secondaryProgress,
  );

  const draftsToReparent: ActiveDraft[] = allDrafts
    .filter((d) => d.projectId === secondaryId)
    .map((d) => ({ ...d, projectId: primaryId, updatedAt: Math.max(d.updatedAt, now) }));

  const redirect: BookMergeRedirect = {
    secondaryProjectId: secondaryId,
    intoProjectId: primaryId,
    mergedAt: now,
    ...(secondary.driveFolderId
      ? { secondaryDriveFolderId: secondary.driveFolderId }
      : {}),
  };

  // Compress any existing redirects that pointed to `secondaryId` so they point directly to `primaryId`
  const updatedRedirects: BookMergeRedirect[] = existingRedirects
    .filter(
      (r) =>
        r.intoProjectId === secondaryId && r.secondaryProjectId !== primaryId,
    )
    .map((r) => ({
      ...r,
      intoProjectId: primaryId,
      mergedAt: Math.max(r.mergedAt, now),
    }));

  const tx = db.transaction(
    [
      'projects',
      'projectCovers',
      'recordings',
      'recordingBlobs',
      'recordingMasters',
      'playbackProgress',
      'drafts',
      'bookMerges',
    ],
    'readwrite',
  );

  await tx.objectStore('projects').put(nextPrimary);
  await tx.objectStore('projects').delete(secondaryId);

  if (useSecondaryCover && secondaryCoverRaw) {
    await tx.objectStore('projectCovers').put(secondaryCoverRaw, primaryId);
  }
  await tx.objectStore('projectCovers').delete(secondaryId);

  for (const rec of mergedRecs) {
    await tx.objectStore('recordings').put(rec);
  }
  for (const dropped of droppedTombstonedSecondaryRecs) {
    if (!survivingRecIds.has(dropped.id)) {
      await tx.objectStore('recordings').delete(dropped.id);
      await tx.objectStore('recordingBlobs').delete(dropped.id);
      await tx.objectStore('recordingMasters').delete(dropped.id);
    }
  }

  if (mergedProgress) {
    await tx.objectStore('playbackProgress').put(mergedProgress);
  }
  await tx.objectStore('playbackProgress').delete(secondaryId);

  for (const draft of draftsToReparent) {
    await tx.objectStore('drafts').put(draft);
  }

  await tx.objectStore('bookMerges').put(redirect);
  for (const compressed of updatedRedirects) {
    await tx.objectStore('bookMerges').put(compressed);
  }

  await tx.done;

  return {
    primaryProject: nextPrimary,
    mergedChapterCount: mergedRecs.length,
    movedDraftCount: draftsToReparent.length,
    redirect,
  };
}

/**
 * Applies a joined map of book merge redirects to local IndexedDB on a collaborator's device:
 * Whenever a local book `B` resolves to a different canonical book `A` that exists locally,
 * automatically re-parents any offline/unsynced chapters, drafts, playback progress, cover,
 * and Yoto link from `B` into `A` and deletes `B` so `B` can never resurrect on push.
 */
export async function applyBookMergeRedirectsLocally(
  redirects: Readonly<Record<string, BookMergeRedirect>>,
  options?: { hasLinkedDrive?: boolean; now?: number },
): Promise<{ absorbedProjectIds: string[]; reparentedChapterCount: number }> {
  if (Object.keys(redirects).length === 0) {
    return { absorbedProjectIds: [], reparentedChapterCount: 0 };
  }

  const allProjects = await listProjects();
  const projectById = new Map(allProjects.map((p) => [p.id, p]));
  const absorbedProjectIds: string[] = [];
  let reparentedChapterCount = 0;

  for (const project of allProjects) {
    const canonicalId = resolveCanonicalProjectId(project.id, redirects);
    if (canonicalId === project.id) continue;

    const target = projectById.get(canonicalId);
    if (!target) {
      // Canonical primary book isn't present locally yet; keep local secondary until primary is pulled
      continue;
    }

    const [secondaryRecs, primaryRecs, primaryProg, secondaryProg, drafts] =
      await Promise.all([
        listProjectRecordings(project.id),
        listProjectRecordings(canonicalId),
        getPlaybackProgress(canonicalId),
        getPlaybackProgress(project.id),
        listDrafts(),
      ]);
    const primaryIds = new Set(primaryRecs.map((r) => r.id));
    const targetDeletedSet = new Set(target.deletedRecordingIds ?? []);
    const newlyMoved = secondaryRecs.filter(
      (r) => !primaryIds.has(r.id) && !targetDeletedSet.has(r.id),
    ).length;
    const secondaryDrafts = drafts.filter((d) => d.projectId === project.id);

    // If read-only or nothing new to push to Drive, absorb cleanly without bumping Primary's syncStatus
    if (
      !canMergeBook(target) ||
      !canMergeBook(project) ||
      (newlyMoved === 0 && !(!target.hasCover && project.hasCover))
    ) {
      const db = await getDb();
      const mergedProg = mergePlaybackProgressRecords(
        canonicalId,
        primaryProg,
        secondaryProg,
      );
      const mergedDeletedIds = Array.from(
        new Set([
          ...(target.deletedRecordingIds ?? []),
          ...(project.deletedRecordingIds ?? []),
        ]),
      )
        .filter((id) => !primaryIds.has(id))
        .sort();
      const inheritYoto = !target.yotoCardId && Boolean(project.yotoCardId);
      const inheritAuthor = !target.author.trim() && Boolean(project.author.trim());
      const inheritDesc =
        !target.description.trim() && Boolean(project.description.trim());
      const tombstonesChanged =
        mergedDeletedIds.length !== (target.deletedRecordingIds?.length ?? 0);

      const tx = db.transaction(
        [
          'projects',
          'projectCovers',
          'recordings',
          'recordingBlobs',
          'recordingMasters',
          'playbackProgress',
          'drafts',
        ],
        'readwrite',
      );
      if (inheritYoto || inheritAuthor || inheritDesc || tombstonesChanged) {
        const updatedTarget: BookProject = {
          ...target,
          ...(inheritAuthor ? { author: project.author } : {}),
          ...(inheritDesc ? { description: project.description } : {}),
          ...(inheritYoto
            ? {
                yotoCardId: project.yotoCardId,
                yotoLastSyncedAt: project.yotoLastSyncedAt,
              }
            : {}),
          ...(mergedDeletedIds.length
            ? { deletedRecordingIds: mergedDeletedIds }
            : {}),
        };
        await tx.objectStore('projects').put(updatedTarget);
        projectById.set(canonicalId, updatedTarget);
      }
      await tx.objectStore('projects').delete(project.id);
      await tx.objectStore('projectCovers').delete(project.id);
      if (mergedProg) {
        await tx.objectStore('playbackProgress').put(mergedProg);
      }
      await tx.objectStore('playbackProgress').delete(project.id);
      for (const rec of secondaryRecs) {
        if (!primaryIds.has(rec.id)) {
          await tx.objectStore('recordings').delete(rec.id);
          await tx.objectStore('recordingBlobs').delete(rec.id);
          await tx.objectStore('recordingMasters').delete(rec.id);
        }
      }
      for (const draft of secondaryDrafts) {
        await tx.objectStore('drafts').put({ ...draft, projectId: canonicalId });
      }
      await tx.done;
      projectById.delete(project.id);
      absorbedProjectIds.push(project.id);
      continue;
    }

    const res = await mergeBooksLocally(canonicalId, project.id, {
      chapterOrder: 'append',
      hasLinkedDrive: options?.hasLinkedDrive ?? true,
      respectTargetTombstones: true,
      now: options?.now,
    });
    projectById.set(canonicalId, res.primaryProject);
    projectById.delete(project.id);
    absorbedProjectIds.push(project.id);
    reparentedChapterCount += newlyMoved;
  }

  return { absorbedProjectIds, reparentedChapterCount };
}
