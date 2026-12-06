import type {
  AppSettings,
  AudioExtension,
  BookMergeRedirect,
  BookProject,
  DriveAccessProposal,
  DriveCollaboratorPermission,
  DriveLibraryManifestFile,
  DriveProjectMetadataFile,
  ImportedBookSource,
  Recording,
  ShareAccessRole,
} from '../types/models';
import {
  deleteProjectCover,
  deleteRecording,
  getProject,
  getProjectCover,
  getRecording,
  getRecordingBlob,
  listBookMergeRedirects,
  listProjectRecordings,
  listProjects,
  putBookMergeRedirects,
  putProject,
  putProjectCover,
  putRecording,
  putRecordingBlob,
} from '../storage/db';
import {
  applyBookMergeRedirectsLocally,
  mergeRedirectMaps,
  redirectListToMap,
  resolveCanonicalProjectId,
} from '../storage/bookMerge';
import { blobToArrayBuffer } from '../utils/blob';
import {
  buildChapterDriveFileName,
  createId,
  sanitizeFileName,
} from '../utils/format';
import { recordSyncDebugEvent } from './debugLog';
import {
  DriveApiError,
  DriveClient,
  type DriveFileSummary,
} from './driveClient';
import { googleAuth } from './googleAuth';
import {
  deriveChapterNameFromFileName,
  detectImportedAudioFormat,
  inspectImportedAudioFile,
} from '../audio/audioImporter';
import {
  createCachedRangeByteSliceSource,
  extractAudioMetadataFromBlob,
  extractAudioMetadataFromSource,
  isGenericRecorderTitle,
  resolveImportedChapterMetadata,
  type ResolvedImportedChapterMeta,
  type TrackedChapterSlot,
} from '../audio/audioMetadata';
import {
  dedupeExistingChapters,
  findAdoptableDriveFile,
  planChapterIngestion,
  type ExistingChapterSlot,
  type IncomingChapterCandidate,
} from '../audio/chapterIngestion';
import { preparePlayableAudioBlob } from '../player/playbackBlob';

export interface SyncProgressUpdate {
  phase: 'connecting' | 'pushing' | 'pulling' | 'done';
  message: string;
  current?: number;
  total?: number;
}

export type SyncDataChangedCallback = (projectId?: string) => void | Promise<void>;

export interface PulledBookSnapshot {
  folder: DriveFileSummary;
  folderFiles: DriveFileSummary[];
  remoteMeta?: DriveProjectMetadataFile;
  metaFileId?: string;
  coverFile?: DriveFileSummary;
}

export interface SyncResult {
  rootFolderId: string;
  rootAccessRole: ShareAccessRole;
  pushedProjects: number;
  pushedRecordings: number;
  pulledProjects: number;
  errors: string[];
}

const PROJECT_METADATA_FILENAME = 'project.json';
const LIBRARY_MANIFEST_FILENAME = 'library.json';
const COVER_FILENAME = 'cover.jpg';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const PULL_BOOK_CONCURRENCY = 5;

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const idx = cursor;
        cursor += 1;
        results[idx] = await worker(items[idx], idx);
      }
    }),
  );

  return results;
}

export function resolveAccessRole(
  summary: DriveFileSummary | null | undefined,
  fallback: ShareAccessRole = 'owner',
): ShareAccessRole {
  if (!summary) return fallback;
  if (summary.ownedByMe === true) return 'owner';
  if (summary.capabilities) {
    const canWrite =
      summary.capabilities.canEdit === true ||
      summary.capabilities.canAddChildren === true;
    return canWrite ? 'writer' : 'reader';
  }
  if (summary.shared && summary.ownedByMe === false) {
    return fallback === 'reader' ? 'reader' : 'writer';
  }
  return fallback;
}

async function ensureRootFolder(
  client: DriveClient,
  settings: AppSettings,
): Promise<{ id: string; role: ShareAccessRole; name: string }> {
  if (settings.driveRootFolderId) {
    const existing = await client.verifyFileExists(settings.driveRootFolderId);
    if (existing) {
      return {
        id: existing.id,
        role: resolveAccessRole(
          existing,
          settings.driveAccessRole ??
            (settings.driveLibraryMode === 'shared' ? 'writer' : 'owner'),
        ),
        name: existing.name || settings.driveSharedFolderName || settings.driveRootFolderName,
      };
    }
    if (settings.driveLibraryMode === 'shared') {
      throw new DriveApiError(
        404,
        'Could not access the linked shared folder. Re-select it via Google Picker or check that it is shared with your account.',
      );
    }
  }
  const folderName = sanitizeFileName(
    settings.driveRootFolderName,
    'StoryTape Audiobooks',
  );
  const folder = await client.findOrCreateFolder(folderName);
  return {
    id: folder.id,
    role: resolveAccessRole(folder, 'owner'),
    name: folder.name || folderName,
  };
}

/**
 * Resolves a book's verified Google Drive folder (enforcing ADR-05 Invariant #6):
 * never binds an unlinked book to a same-named Drive folder whose `project.json`
 * belongs to a different `project.id`.
 */
async function resolveVerifiedBookFolder(
  client: DriveClient,
  project: BookProject,
  rootFolderId: string,
  options: {
    createIfMissing: boolean;
    renameIfDiverged?: boolean;
    checkExistingDriveFolderId?: boolean;
  },
): Promise<{
  folder: DriveFileSummary | null;
  existingMetaFileId?: string;
  createdNew?: boolean;
}> {
  const safeFolderName = sanitizeFileName(project.title, 'Untitled Book');

  if (options.checkExistingDriveFolderId !== false && project.driveFolderId) {
    const existing = await client.verifyFileExists(project.driveFolderId);
    if (existing) {
      if (options.renameIfDiverged) {
        const role = resolveAccessRole(existing, project.accessRole ?? 'owner');
        if (role !== 'reader' && existing.name !== safeFolderName) {
          await client.renameFile(existing.id, safeFolderName).catch(() => {});
        }
      }
      return { folder: existing };
    }
  }

  const candidate = await client.findFolderByName(safeFolderName, rootFolderId);
  if (candidate) {
    const candidateChildren = await client.listFolderChildren(candidate.id);
    const candidateMetaFile = candidateChildren.find(
      (f) => f.name === PROJECT_METADATA_FILENAME,
    );
    if (candidateMetaFile) {
      try {
        const candidateMeta =
          await client.downloadJsonFile<DriveProjectMetadataFile>(
            candidateMetaFile.id,
          );
        if (candidateMeta?.id === project.id) {
          return {
            folder: candidate,
            existingMetaFileId: candidateMetaFile.id,
          };
        }
      } catch {
        // Unreadable manifest — do not hijack this folder
      }
    } else if (candidateChildren.length === 0) {
      return { folder: candidate };
    }
  }

  if (!options.createIfMissing) {
    return { folder: null, createdNew: false };
  }
  const folder = await client.createFolder(safeFolderName, rootFolderId);
  return { folder, createdNew: true };
}

async function ensureProjectFolder(
  client: DriveClient,
  project: BookProject,
  rootFolderId: string,
  prefetchedFolder?: DriveFileSummary | null,
): Promise<{ folder: DriveFileSummary; createdNew: boolean }> {
  const safeFolderName = sanitizeFileName(project.title, 'Untitled Book');
  if (
    prefetchedFolder &&
    project.driveFolderId &&
    prefetchedFolder.id === project.driveFolderId
  ) {
    const role = resolveAccessRole(prefetchedFolder, project.accessRole ?? 'owner');
    if (role !== 'reader' && prefetchedFolder.name !== safeFolderName) {
      await client.renameFile(prefetchedFolder.id, safeFolderName).catch(() => {});
    }
    return { folder: prefetchedFolder, createdNew: false };
  }
  const { folder, createdNew } = await resolveVerifiedBookFolder(
    client,
    project,
    rootFolderId,
    {
      createIfMissing: true,
      renameIfDiverged: true,
      checkExistingDriveFolderId: true,
    },
  );
  return { folder: folder!, createdNew: Boolean(createdNew) };
}

export function mergeDeletedIds(a?: string[], b?: string[]): string[] {
  const set = new Set<string>([...(a ?? []), ...(b ?? [])]);
  return Array.from(set).sort();
}

function bookMetadataTieBreakKey(meta: {
  title: string;
  author?: string;
  narrator?: string;
  dedicatedTo?: string;
  description?: string;
  language?: string;
  tags?: string[];
  coverColor?: string;
}): string {
  return JSON.stringify([
    meta.title || '',
    meta.author || '',
    meta.narrator || '',
    meta.dedicatedTo || '',
    meta.description || '',
    meta.language || '',
    Array.isArray(meta.tags) ? meta.tags : [],
    meta.coverColor || '#9E4736',
  ]);
}

function recordingMetadataTieBreakKey(rec: {
  name: string;
  notes?: string;
  orderIndex: number;
  recordedBy?: string;
}): string {
  return JSON.stringify([
    rec.name || '',
    rec.notes || '',
    rec.orderIndex,
    rec.recordedBy || '',
  ]);
}

/**
 * Total-order Last-Write-Wins (LWW) comparator for book metadata.
 * Breaks equal-timestamp ties deterministically via lexicographical content order
 * so concurrent edits form a strict Join-Semilattice (Idempotent, Commutative, Associative).
 */
export function shouldPreferRemoteBookMeta(
  local: Pick<
    BookProject,
    'updatedAt' | 'title' | 'author' | 'narrator' | 'dedicatedTo' | 'description' | 'language' | 'tags' | 'coverColor'
  >,
  remote: Pick<
    DriveProjectMetadataFile,
    'updatedAt' | 'title' | 'author' | 'narrator' | 'dedicatedTo' | 'description' | 'language' | 'tags' | 'coverColor'
  >,
): boolean {
  if (remote.updatedAt !== local.updatedAt) {
    return remote.updatedAt > local.updatedAt;
  }
  return bookMetadataTieBreakKey(remote) > bookMetadataTieBreakKey(local);
}

/**
 * Total-order Last-Write-Wins (LWW) comparator for chapter recording metadata.
 * Breaks equal-timestamp ties deterministically so concurrent edits converge identically
 * regardless of sync interleaving order.
 */
export function shouldPreferRemoteRecordingMeta(
  local: Pick<Recording, 'updatedAt' | 'name' | 'notes' | 'orderIndex' | 'recordedBy'>,
  remote: Pick<Recording, 'updatedAt' | 'name' | 'notes' | 'orderIndex' | 'recordedBy'>,
): boolean {
  if (remote.updatedAt !== local.updatedAt) {
    return remote.updatedAt > local.updatedAt;
  }
  return recordingMetadataTieBreakKey(remote) > recordingMetadataTieBreakKey(local);
}

function buildMetadataPayload(
  project: BookProject,
  recordings: Recording[],
): DriveProjectMetadataFile {
  return {
    schemaVersion: 1,
    id: project.id,
    title: project.title,
    author: project.author,
    narrator: project.narrator,
    dedicatedTo: project.dedicatedTo,
    description: project.description,
    language: project.language,
    tags: project.tags,
    coverColor: project.coverColor,
    coverFileName: project.hasCover ? COVER_FILENAME : undefined,
    coverMimeType: project.coverMimeType,
    coverUpdatedAt: project.coverUpdatedAt,
    importedFrom: project.importedFrom,
    deletedRecordingIds: project.deletedRecordingIds?.length
      ? project.deletedRecordingIds
      : undefined,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    recordings: recordings.map((rec) => ({
      id: rec.id,
      sourceRecordingId: rec.sourceRecordingId,
      name: rec.name,
      notes: rec.notes,
      recordedBy: rec.recordedBy,
      orderIndex: rec.orderIndex,
      durationMs: rec.durationMs,
      mimeType: rec.mimeType,
      extension: rec.extension,
      sampleRate: rec.sampleRate,
      bitrateKbps: rec.bitrateKbps,
      bitDepth: rec.bitDepth,
      channels: rec.channels,
      deviceLabel: rec.deviceLabel,
      fileSizeBytes: rec.fileSizeBytes,
      peaks: rec.peaks,
      driveFileId: rec.driveFileId,
      driveFileName:
        rec.driveFileName ||
        buildChapterDriveFileName(rec.orderIndex, rec.name, rec.extension),
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
    })),
  };
}

/**
 * Pure check for whether a single local chapter needs Drive binary upload,
 * adoption, server-side copy, or filename rename (ADR-05 Invariant #9).
 */
export function recordingNeedsDriveSync(
  rec: Pick<
    Recording,
    | 'name'
    | 'orderIndex'
    | 'extension'
    | 'syncStatus'
    | 'driveFileId'
    | 'driveFileName'
    | 'pendingDriveCopyFromFileId'
  >,
): boolean {
  const desiredName = buildChapterDriveFileName(
    rec.orderIndex,
    rec.name,
    rec.extension,
  );
  return Boolean(
    rec.pendingDriveCopyFromFileId ||
      rec.syncStatus === 'local_only' ||
      rec.syncStatus === 'pending_upload' ||
      rec.syncStatus === 'uploading' ||
      rec.syncStatus === 'error' ||
      !rec.driveFileId ||
      rec.driveFileName !== desiredName,
  );
}

/**
 * Pure check for whether a book's cover binary (`cover.jpg`) actually needs
 * uploading to Google Drive (prevents re-uploading unchanged covers on every sync).
 */
export function projectCoverNeedsUpload(
  project: Pick<BookProject, 'hasCover' | 'driveCoverFileId' | 'coverUpdatedAt'>,
  remoteMeta:
    | Pick<DriveProjectMetadataFile, 'coverFileName' | 'coverUpdatedAt'>
    | null
    | undefined,
  remoteCoverFile: Pick<DriveFileSummary, 'id'> | null | undefined,
): boolean {
  if (!project.hasCover) return false;
  if (!remoteCoverFile) return true;
  if (
    !project.driveCoverFileId ||
    project.driveCoverFileId !== remoteCoverFile.id
  ) {
    return true;
  }
  const localCoverTs = project.coverUpdatedAt ?? 0;
  const remoteCoverTs = remoteMeta?.coverUpdatedAt ?? 0;
  return localCoverTs > remoteCoverTs;
}

/**
 * Pure check for whether a removed local cover still has a stale remote file to trash.
 */
export function projectCoverNeedsTrash(
  project: Pick<BookProject, 'hasCover' | 'driveCoverFileId'>,
  folderFiles: readonly Pick<DriveFileSummary, 'id' | 'name' | 'mimeType'>[],
): boolean {
  if (project.hasCover) return false;
  if (project.driveCoverFileId) return true;
  return folderFiles.some(
    (f) =>
      f.mimeType !== FOLDER_MIME &&
      RESCAN_COVER_NAMES.has(f.name.trim().toLowerCase()),
  );
}

function normalizeManifestForComparison(meta: DriveProjectMetadataFile): string {
  const normalizedDeleted = mergeDeletedIds(meta.deletedRecordingIds, undefined);
  const normalizedImported = meta.importedFrom
    ? {
        folderId: meta.importedFrom.folderId,
        sourceTitle: meta.importedFrom.sourceTitle ?? null,
        sourceProjectId: meta.importedFrom.sourceProjectId ?? null,
        importedByEmail: meta.importedFrom.importedByEmail ?? null,
        importedAt: meta.importedFrom.importedAt,
        lastMirrorSyncAt: meta.importedFrom.lastMirrorSyncAt ?? null,
        sourceUnavailable: Boolean(meta.importedFrom.sourceUnavailable),
      }
    : null;

  return JSON.stringify({
    id: meta.id,
    title: meta.title,
    author: meta.author || '',
    narrator: meta.narrator || '',
    dedicatedTo: meta.dedicatedTo || '',
    description: meta.description || '',
    language: meta.language || '',
    tags: Array.isArray(meta.tags) ? meta.tags : [],
    coverColor: meta.coverColor || '#9E4736',
    coverFileName: meta.coverFileName ?? null,
    coverMimeType: meta.coverFileName ? meta.coverMimeType || 'image/jpeg' : null,
    coverUpdatedAt: meta.coverUpdatedAt ?? null,
    importedFrom: normalizedImported,
    deletedRecordingIds: normalizedDeleted,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    recordings: (meta.recordings ?? []).map((r) => ({
      id: r.id,
      sourceRecordingId: r.sourceRecordingId ?? null,
      name: r.name,
      notes: r.notes || '',
      recordedBy: r.recordedBy ?? null,
      orderIndex: r.orderIndex,
      durationMs: r.durationMs,
      mimeType: r.mimeType,
      extension: r.extension,
      sampleRate: r.sampleRate || 44100,
      bitrateKbps: r.bitrateKbps ?? null,
      bitDepth: r.bitDepth ?? null,
      channels: r.channels || 1,
      deviceLabel: r.deviceLabel ?? null,
      fileSizeBytes: r.fileSizeBytes || 0,
      peaks: Array.isArray(r.peaks) ? r.peaks : [],
      driveFileId: r.driveFileId ?? null,
      driveFileName:
        r.driveFileName ||
        buildChapterDriveFileName(r.orderIndex, r.name, r.extension),
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    })),
  });
}

/**
 * Pure semantic equality check between the local `project.json` payload and the
 * remote manifest pulled from Google Drive (prevents redundant manifest rewrites).
 */
export function projectManifestMatchesRemote(
  localManifest: DriveProjectMetadataFile,
  remoteMeta: DriveProjectMetadataFile | null | undefined,
): boolean {
  if (!remoteMeta) return false;
  return (
    normalizeManifestForComparison(localManifest) ===
    normalizeManifestForComparison(remoteMeta)
  );
}

/**
 * Pure predicate deciding whether a book actually needs a Drive push pass after
 * pulling its remote state (enables zero-write elision for clean books in ADR-05 #9).
 */
export function bookNeedsDrivePush(
  project: BookProject,
  recordings: readonly Recording[],
  pulled?: PulledBookSnapshot,
): boolean {
  if (project.accessRole === 'reader') return false;
  if (!project.driveFolderId || !project.driveMetadataFileId) return true;
  if (project.syncStatus !== 'synced') return true;
  if (!pulled || !pulled.remoteMeta || !pulled.metaFileId) return true;
  const safeFolderName = sanitizeFileName(project.title, 'Untitled Book');
  if (pulled.folder.name && pulled.folder.name !== safeFolderName) return true;
  if (projectCoverNeedsUpload(project, pulled.remoteMeta, pulled.coverFile)) {
    return true;
  }
  if (projectCoverNeedsTrash(project, pulled.folderFiles)) return true;
  if (recordings.some(recordingNeedsDriveSync)) return true;
  const localManifest = buildMetadataPayload(project, Array.from(recordings));
  return !projectManifestMatchesRemote(localManifest, pulled.remoteMeta);
}

/**
 * Pulls and merges a single book folder from Google Drive into local IndexedDB.
 * Uses chapter-level union merge by `recording.id` + deletion tombstones so two
 * co-narrators recording chapters concurrently never overwrite each other!
 */
export async function pullSingleBookFolderFromDrive(
  client: DriveClient,
  folder: DriveFileSummary,
  options?: {
    isShared?: boolean;
    defaultRole?: ShareAccessRole;
    mergedRedirects?: Readonly<Record<string, BookMergeRedirect>>;
    prefetchedFiles?: DriveFileSummary[];
    onDataChanged?: SyncDataChangedCallback;
  },
): Promise<{
  projectId: string | null;
  updated: boolean;
  addedChapters?: number;
  folderFiles?: DriveFileSummary[];
  remoteMeta?: DriveProjectMetadataFile;
  metaFileId?: string;
  coverFile?: DriveFileSummary;
}> {
  const files = options?.prefetchedFiles ?? (await client.listFolderChildren(folder.id));
  const metaFile = files.find((f) => f.name === PROJECT_METADATA_FILENAME);
  if (!metaFile) {
    recordSyncDebugEvent('sync', 'pull_book_skipped_no_manifest', {
      folderId: folder.id,
      folderName: folder.name,
      childCount: files.length,
    });
    return { projectId: null, updated: false, addedChapters: 0, folderFiles: files };
  }

  let remoteMeta: DriveProjectMetadataFile;
  try {
    remoteMeta = await client.downloadJsonFile<DriveProjectMetadataFile>(
      metaFile.id,
    );
  } catch (err) {
    recordSyncDebugEvent('sync', 'pull_book_manifest_download_error', {
      folderId: folder.id,
      metaFileId: metaFile.id,
      error: err instanceof Error ? err.message : String(err),
    });
    return { projectId: null, updated: false, addedChapters: 0, folderFiles: files };
  }

  if (!remoteMeta?.id || !remoteMeta?.title) {
    recordSyncDebugEvent('sync', 'pull_book_manifest_invalid', {
      folderId: folder.id,
      metaFileId: metaFile.id,
    });
    return { projectId: null, updated: false, addedChapters: 0, folderFiles: files };
  }

  if (
    options?.mergedRedirects &&
    resolveCanonicalProjectId(remoteMeta.id, options.mergedRedirects) !==
      remoteMeta.id
  ) {
    recordSyncDebugEvent('sync', 'pull_book_skipped_merged_redirect', {
      folderId: folder.id,
      projectId: remoteMeta.id,
      intoProjectId: resolveCanonicalProjectId(
        remoteMeta.id,
        options.mergedRedirects,
      ),
    });
    return { projectId: null, updated: false, addedChapters: 0, folderFiles: files };
  }

  const existingLocal = await getProject(remoteMeta.id);
  const coverFile =
    files.find(
      (f) => f.name === (remoteMeta.coverFileName || COVER_FILENAME),
    ) ??
    files.find(
      (f) =>
        f.mimeType !== FOLDER_MIME &&
        RESCAN_COVER_NAMES.has(f.name.trim().toLowerCase()),
    );

  const detectedRole = resolveAccessRole(
    folder,
    options?.defaultRole ?? existingLocal?.accessRole ?? 'owner',
  );
  const isShared = Boolean(
    options?.isShared || folder.shared || folder.ownedByMe === false || existingLocal?.isShared,
  );
  const mergedDeletedIds = mergeDeletedIds(
    existingLocal?.deletedRecordingIds,
    remoteMeta.deletedRecordingIds,
  );
  const deletedSet = new Set(mergedDeletedIds);

  const shouldTakeRemoteBookMeta =
    !existingLocal || shouldPreferRemoteBookMeta(existingLocal, remoteMeta);

  const remoteCoverTs = remoteMeta.coverUpdatedAt ?? 0;
  const localCoverTs = existingLocal?.coverUpdatedAt ?? 0;
  const remoteHasCover = Boolean(
    coverFile && (remoteMeta.coverFileName || remoteCoverTs === 0),
  );
  const localExplicitlyRemovedCover = Boolean(
    existingLocal && !existingLocal.hasCover && localCoverTs > 0,
  );

  let hasCover = existingLocal?.hasCover ?? remoteHasCover;
  let coverMimeType = existingLocal?.coverMimeType ?? remoteMeta.coverMimeType;
  let coverUpdatedAt = existingLocal?.coverUpdatedAt ?? remoteMeta.coverUpdatedAt;
  let driveCoverFileId = coverFile?.id ?? existingLocal?.driveCoverFileId;
  let coverReconciled = false;

  if (remoteHasCover && coverFile) {
    // Download remote cover ONLY if remote is strictly newer, or if local has never
    // explicitly removed the cover (preventing cover-removal resurrection on pull!).
    const remoteWinsCover =
      !existingLocal ||
      remoteCoverTs > localCoverTs ||
      (remoteCoverTs === localCoverTs &&
        !localExplicitlyRemovedCover &&
        (!existingLocal.hasCover ||
          coverFile.id > (existingLocal.driveCoverFileId ?? '')));

    if (remoteWinsCover) {
      try {
        const coverBlob = await client.downloadFileBlob(coverFile.id);
        await putProjectCover(remoteMeta.id, coverBlob);
        hasCover = true;
        coverMimeType =
          remoteMeta.coverMimeType || coverFile.mimeType || coverBlob.type || 'image/jpeg';
        coverUpdatedAt = remoteMeta.coverUpdatedAt;
        driveCoverFileId = coverFile.id;
        coverReconciled = true;
      } catch {
        hasCover = existingLocal?.hasCover ?? false;
      }
    }
  } else if (
    !remoteHasCover &&
    existingLocal?.hasCover &&
    remoteCoverTs > localCoverTs
  ) {
    // Remote explicitly removed the cover with a newer LWW timestamp
    await deleteProjectCover(remoteMeta.id);
    hasCover = false;
    coverMimeType = undefined;
    coverUpdatedAt = remoteCoverTs;
    driveCoverFileId = undefined;
    coverReconciled = true;
  }

  let didUpdate = coverReconciled;
  const localHasPendingChanges = Boolean(
    existingLocal &&
      (existingLocal.syncStatus === 'pending_upload' ||
        existingLocal.syncStatus === 'uploading' ||
        existingLocal.syncStatus === 'local_only'),
  );
  if (shouldTakeRemoteBookMeta) {
    const mergedProject: BookProject = {
      ...(existingLocal ?? {}),
      id: remoteMeta.id,
      title: remoteMeta.title,
      author: remoteMeta.author || '',
      narrator: remoteMeta.narrator || '',
      dedicatedTo: remoteMeta.dedicatedTo || '',
      description: remoteMeta.description || '',
      language: remoteMeta.language || '',
      tags: Array.isArray(remoteMeta.tags) ? remoteMeta.tags : [],
      coverColor: remoteMeta.coverColor || '#9E4736',
      hasCover,
      coverMimeType,
      coverUpdatedAt,
      driveFolderId: folder.id,
      driveMetadataFileId: metaFile.id,
      driveCoverFileId,
      isShared,
      accessRole: detectedRole,
      importedFrom: remoteMeta.importedFrom,
      deletedRecordingIds: mergedDeletedIds.length ? mergedDeletedIds : undefined,
      syncStatus:
        localHasPendingChanges && detectedRole !== 'reader'
          ? 'pending_upload'
          : 'synced',
      createdAt: remoteMeta.createdAt || existingLocal?.createdAt || Date.now(),
      updatedAt: remoteMeta.updatedAt || Date.now(),
    };
    await putProject(mergedProject);
    didUpdate = true;
  } else if (existingLocal) {
    // Keep local newer metadata, while persisting reconciled cover state, Drive IDs,
    // sharing role, and merged tombstones.
    await putProject({
      ...existingLocal,
      hasCover,
      coverMimeType,
      coverUpdatedAt,
      driveFolderId: folder.id,
      driveMetadataFileId: metaFile.id,
      driveCoverFileId,
      isShared,
      accessRole: detectedRole,
      deletedRecordingIds: mergedDeletedIds.length ? mergedDeletedIds : undefined,
    });
  }

  // Reconcile recordings: union merge by ID + apply tombstones
  const localRecs = await listProjectRecordings(remoteMeta.id);
  const localRecById = new Map(localRecs.map((r) => [r.id, r]));
  let addedChapters = 0;

  // Remove any local recordings deleted remotely
  for (const localRec of localRecs) {
    if (deletedSet.has(localRec.id)) {
      await deleteRecording(localRec.id);
      didUpdate = true;
    }
  }

  for (const remoteRec of remoteMeta.recordings ?? []) {
    if (deletedSet.has(remoteRec.id)) continue;

    const localRec = localRecById.get(remoteRec.id);
    if (!localRec) {
      const audioFile =
        files.find((f) => f.id === remoteRec.driveFileId) ||
        files.find((f) => f.name === remoteRec.driveFileName);

      const imported: Recording = {
        id: remoteRec.id,
        projectId: remoteMeta.id,
        sourceRecordingId: remoteRec.sourceRecordingId,
        name: remoteRec.name,
        notes: remoteRec.notes || '',
        recordedBy: remoteRec.recordedBy,
        orderIndex: remoteRec.orderIndex,
        durationMs: remoteRec.durationMs,
        mimeType: remoteRec.mimeType,
        extension: remoteRec.extension,
        sampleRate: remoteRec.sampleRate || 44100,
        bitrateKbps: remoteRec.bitrateKbps,
        bitDepth: remoteRec.bitDepth,
        channels: remoteRec.channels || 1,
        deviceLabel: remoteRec.deviceLabel,
        fileSizeBytes: remoteRec.fileSizeBytes || 0,
        peaks: Array.isArray(remoteRec.peaks) ? remoteRec.peaks : [],
        driveFileId: audioFile?.id || remoteRec.driveFileId,
        driveFileName: remoteRec.driveFileName,
        syncStatus: 'cloud_only',
        createdAt: remoteRec.createdAt || Date.now(),
        updatedAt: remoteRec.updatedAt || Date.now(),
      };
      await putRecording(imported);
      addedChapters += 1;
      didUpdate = true;
    } else if (shouldPreferRemoteRecordingMeta(localRec, remoteRec)) {
      await putRecording({
        ...localRec,
        sourceRecordingId: remoteRec.sourceRecordingId ?? localRec.sourceRecordingId,
        name: remoteRec.name,
        notes: remoteRec.notes || '',
        recordedBy: remoteRec.recordedBy ?? localRec.recordedBy,
        orderIndex: remoteRec.orderIndex,
        driveFileId: remoteRec.driveFileId || localRec.driveFileId,
        driveFileName: remoteRec.driveFileName || localRec.driveFileName,
        updatedAt: remoteRec.updatedAt,
      });
      didUpdate = true;
    } else if (
      (!localRec.driveFileId && remoteRec.driveFileId) ||
      (!localRec.sourceRecordingId && remoteRec.sourceRecordingId)
    ) {
      await putRecording({
        ...localRec,
        driveFileId: localRec.driveFileId || remoteRec.driveFileId,
        sourceRecordingId: localRec.sourceRecordingId || remoteRec.sourceRecordingId,
      });
    }
  }

  if (didUpdate) {
    await options?.onDataChanged?.(remoteMeta.id);
  }

  return {
    projectId: remoteMeta.id,
    updated: didUpdate,
    addedChapters,
    folderFiles: files,
    remoteMeta,
    metaFileId: metaFile.id,
    coverFile,
  };
}

export async function pushProjectToDrive(
  client: DriveClient,
  projectId: string,
  rootFolderId: string,
  onProgress?: (update: SyncProgressUpdate) => void,
  options?: {
    onDataChanged?: SyncDataChangedCallback;
    prefetchedFolder?: DriveFileSummary | null;
    prefetchedFolderFiles?: DriveFileSummary[];
  },
): Promise<{
  pushedRecordings: number;
  skippedReadOnly?: boolean;
  pulledUpdates?: boolean;
  pulledChapters?: number;
}> {
  const project = await getProject(projectId);
  if (!project) return { pushedRecordings: 0 };

  // Never attempt writes on a read-only Listener book
  if (project.accessRole === 'reader') {
    return { pushedRecordings: 0, skippedReadOnly: true };
  }

  onProgress?.({
    phase: 'pushing',
    message: `Syncing "${project.title}"…`,
  });

  const { folder: folderSummary, createdNew } = await ensureProjectFolder(
    client,
    project,
    rootFolderId,
    options?.prefetchedFolder,
  );
  const folderId = folderSummary.id;

  const latestRole = resolveAccessRole(
    folderSummary,
    project.accessRole ?? 'owner',
  );
  if (latestRole === 'reader') {
    await putProject({
      ...project,
      driveFolderId: folderId,
      accessRole: 'reader',
      isShared: true,
      syncStatus: 'synced',
    });
    await options?.onDataChanged?.(projectId);
    return { pushedRecordings: 0, skippedReadOnly: true };
  }

  // Pull & merge remote metadata first if this folder already exists on Drive,
  // preventing concurrent multi-narrator overwrites!
  let folderFiles: DriveFileSummary[] = [];
  let remoteMeta: DriveProjectMetadataFile | undefined;
  let remoteMetaFileId: string | undefined;
  let remoteCoverFile: DriveFileSummary | undefined;
  let pulledUpdates = false;
  let pulledChapters = 0;

  if (!createdNew) {
    const pullRes = await pullSingleBookFolderFromDrive(client, folderSummary, {
      isShared: project.isShared,
      defaultRole: latestRole,
      prefetchedFiles:
        options?.prefetchedFolder?.id === folderId
          ? options.prefetchedFolderFiles
          : undefined,
      onDataChanged: options?.onDataChanged,
    });
    folderFiles = pullRes.folderFiles ?? [];
    remoteMeta = pullRes.remoteMeta;
    remoteMetaFileId = pullRes.metaFileId;
    remoteCoverFile = pullRes.coverFile;
    pulledUpdates = pullRes.updated;
    pulledChapters = pullRes.addedChapters ?? 0;
  }

  const freshProject = (await getProject(projectId)) ?? project;
  const recordings = await listProjectRecordings(freshProject.id);

  const needsCoverUpload = projectCoverNeedsUpload(
    freshProject,
    remoteMeta,
    remoteCoverFile,
  );
  const needsCoverTrash = projectCoverNeedsTrash(freshProject, folderFiles);
  const hasRecordingWork = recordings.some(recordingNeedsDriveSync);
  const initialManifest = buildMetadataPayload(freshProject, recordings);
  const needsManifestWrite =
    !remoteMetaFileId ||
    needsCoverUpload ||
    needsCoverTrash ||
    hasRecordingWork ||
    !projectManifestMatchesRemote(initialManifest, remoteMeta);

  // Zero-write no-op elision (ADR-05 Invariant #9): if local and remote are
  // already converged, heal any stale local syncStatus without touching Drive.
  if (!needsManifestWrite) {
    const nextMetaId = remoteMetaFileId ?? freshProject.driveMetadataFileId;
    if (
      freshProject.syncStatus !== 'synced' ||
      freshProject.syncError ||
      freshProject.driveFolderId !== folderId ||
      freshProject.driveMetadataFileId !== nextMetaId
    ) {
      await putProject({
        ...freshProject,
        driveFolderId: folderId,
        driveMetadataFileId: nextMetaId,
        syncStatus: 'synced',
        syncError: undefined,
      });
      await options?.onDataChanged?.(freshProject.id);
    }
    return { pushedRecordings: 0, pulledUpdates, pulledChapters };
  }

  let updatedProject: BookProject = {
    ...freshProject,
    driveFolderId: folderId,
    driveMetadataFileId: remoteMetaFileId ?? freshProject.driveMetadataFileId,
    syncStatus: 'uploading',
    syncError: undefined,
  };
  await putProject(updatedProject);

  try {
    // 1. Upload/update cover image ONLY if missing or newer locally, or trash stale remote cover if removed
    if (needsCoverUpload) {
      const coverBlob = await getProjectCover(updatedProject.id);
      if (coverBlob) {
        const coverSummary = await client.uploadBinaryResumable(
          COVER_FILENAME,
          updatedProject.coverMimeType || 'image/jpeg',
          folderId,
          coverBlob,
          undefined,
          remoteCoverFile?.id ?? updatedProject.driveCoverFileId,
        );
        updatedProject = {
          ...updatedProject,
          driveCoverFileId: coverSummary.id,
        };
      }
    } else if (needsCoverTrash) {
      const remoteCoverIds = new Set<string>();
      if (updatedProject.driveCoverFileId) {
        remoteCoverIds.add(updatedProject.driveCoverFileId);
      }
      for (const f of folderFiles) {
        if (
          f.mimeType !== FOLDER_MIME &&
          RESCAN_COVER_NAMES.has(f.name.trim().toLowerCase())
        ) {
          remoteCoverIds.add(f.id);
        }
      }
      for (const coverId of remoteCoverIds) {
        await client.trashFile(coverId).catch(() => {});
      }
      if (updatedProject.driveCoverFileId) {
        updatedProject = {
          ...updatedProject,
          driveCoverFileId: undefined,
        };
      }
    }

    // 2. Upload any local/pending/interrupted recordings (or adopt byte-identical untracked Drive files,
    //    or server-side copy chapters merged from another book) & keep Drive filenames neat
    const trackedDriveIds = new Set<string>(
      recordings.map((r) => r.driveFileId).filter((id): id is string => Boolean(id)),
    );
    const adoptableCandidates = folderFiles.filter(
      (f) =>
        f.mimeType !== FOLDER_MIME &&
        f.name !== PROJECT_METADATA_FILENAME &&
        (!updatedProject.driveCoverFileId || f.id !== updatedProject.driveCoverFileId) &&
        !RESCAN_COVER_NAMES.has(f.name.trim().toLowerCase()),
    );
    const updatedRecordings: Recording[] = [];
    let pushedRecordings = 0;

    for (let i = 0; i < recordings.length; i += 1) {
      let rec = recordings[i];
      const desiredName = buildChapterDriveFileName(
        rec.orderIndex,
        rec.name,
        rec.extension,
      );

      if (rec.pendingDriveCopyFromFileId) {
        const localBlob = await getRecordingBlob(rec.id);
        onProgress?.({
          phase: 'pushing',
          message: `Moving "${rec.name}" to merged book…`,
          current: i + 1,
          total: recordings.length,
        });

        let copiedSummary: DriveFileSummary | null = null;
        try {
          copiedSummary = await copyDriveFileWithFallback(
            client,
            rec.pendingDriveCopyFromFileId,
            desiredName,
            rec.mimeType,
            folderId,
          );
        } catch (err) {
          if (err instanceof DriveApiError && err.status === 401) {
            throw err;
          }
          if (localBlob) {
            copiedSummary = await client.uploadBinaryResumable(
              desiredName,
              rec.mimeType,
              folderId,
              localBlob,
            );
          } else {
            const msg = err instanceof Error ? err.message : 'Copy failed';
            rec = { ...rec, syncStatus: 'error', syncError: msg };
            await putRecording(rec);
            throw err;
          }
        }

        if (copiedSummary) {
          trackedDriveIds.add(copiedSummary.id);
          rec = {
            ...rec,
            driveFileId: copiedSummary.id,
            driveFileName: desiredName,
            pendingDriveCopyFromFileId: undefined,
            syncStatus: localBlob ? 'synced' : 'cloud_only',
            syncError: undefined,
          };
          await putRecording(rec);
          pushedRecordings += 1;
          await options?.onDataChanged?.(updatedProject.id);
        }
      } else if (
        rec.syncStatus === 'local_only' ||
        rec.syncStatus === 'pending_upload' ||
        rec.syncStatus === 'uploading' ||
        rec.syncStatus === 'error' ||
        !rec.driveFileId
      ) {
        const blob = await getRecordingBlob(rec.id);
        if (blob) {
          // Unified ingestion invariant: if an untracked byte-identical file already
          // sits in this Drive folder (e.g., user dropped raw file in Drive OR a
          // previous upload finished right before mobile suspension), adopt & rename
          // it in-place instead of uploading a duplicate binary!
          const adoptedFile = !rec.driveFileId
            ? await findAdoptableDriveFile(
                adoptableCandidates,
                trackedDriveIds,
                blob,
              )
            : null;

          if (adoptedFile) {
            if (adoptedFile.name !== desiredName) {
              await client.renameFile(adoptedFile.id, desiredName).catch(() => {});
            }
            trackedDriveIds.add(adoptedFile.id);
            rec = {
              ...rec,
              driveFileId: adoptedFile.id,
              driveFileName: desiredName,
              syncStatus: 'synced',
              syncError: undefined,
            };
            await putRecording(rec);
            recordSyncDebugEvent('sync', 'adopted_existing_drive_file', {
              projectId: updatedProject.id,
              recordingId: rec.id,
              driveFileId: adoptedFile.id,
              originalName: adoptedFile.name,
              renamedTo: desiredName,
            });
            await options?.onDataChanged?.(updatedProject.id);
          } else {
            onProgress?.({
              phase: 'pushing',
              message: `Uploading "${rec.name}"…`,
              current: i + 1,
              total: recordings.length,
            });

            await putRecording({ ...rec, syncStatus: 'uploading', syncError: undefined });

            try {
              const prepared = await preparePlayableAudioBlob(blob, rec);
              const uploadBlob = prepared.blob;
              if (prepared.repaired) {
                await putRecordingBlob(rec.id, uploadBlob).catch(() => {});
              }
              const uploaded = await client.uploadBinaryResumable(
                desiredName,
                uploadBlob.type || rec.mimeType,
                folderId,
                uploadBlob,
                undefined,
                rec.driveFileId,
              );
              trackedDriveIds.add(uploaded.id);
              rec = {
                ...rec,
                driveFileId: uploaded.id,
                driveFileName: desiredName,
                fileSizeBytes: uploadBlob.size || rec.fileSizeBytes,
                syncStatus: 'synced',
                syncError: undefined,
              };
              await putRecording(rec);
              pushedRecordings += 1;
              await options?.onDataChanged?.(updatedProject.id);
            } catch (err) {
              const msg = err instanceof Error ? err.message : 'Upload failed';
              rec = { ...rec, syncStatus: 'error', syncError: msg };
              await putRecording(rec);
              throw err;
            }
          }
        }
      } else if (rec.driveFileId && rec.driveFileName !== desiredName) {
        // Chapter was renamed or reordered — keep Drive filename neat
        await client.renameFile(rec.driveFileId, desiredName).catch(() => {});
        rec = { ...rec, driveFileName: desiredName };
        await putRecording(rec);
      }

      updatedRecordings.push(rec);
    }

    // 3. Upload/update merged project.json manifest inside the book folder
    const manifest = buildMetadataPayload(updatedProject, updatedRecordings);
    const metaSummary = await client.uploadJsonFile(
      PROJECT_METADATA_FILENAME,
      folderId,
      manifest,
      updatedProject.driveMetadataFileId,
    );

    updatedProject = {
      ...updatedProject,
      driveMetadataFileId: metaSummary.id,
      syncStatus: 'synced',
      syncError: undefined,
    };
    await putProject(updatedProject);
    await options?.onDataChanged?.(updatedProject.id);

    return { pushedRecordings, pulledUpdates, pulledChapters };
  } catch (err) {
    // Never leave a project stranded in `syncStatus: 'uploading'` when push fails
    // (ADR-05 Invariant #10).
    const msg = err instanceof Error ? err.message : String(err);
    await putProject({
      ...updatedProject,
      syncStatus: 'error',
      syncError: msg,
    }).catch(() => {});
    throw err;
  }
}

function parseRemoteLibraryManifest(
  raw: DriveLibraryManifestFile | null | undefined,
): Record<string, BookMergeRedirect> {
  if (!raw || typeof raw !== 'object' || !raw.mergedProjects) return {};
  const map: Record<string, BookMergeRedirect> = {};
  for (const [secondaryId, entry] of Object.entries(raw.mergedProjects)) {
    if (!entry || typeof entry !== 'object') continue;
    if (!entry.intoProjectId || entry.intoProjectId === secondaryId) continue;
    map[secondaryId] = {
      secondaryProjectId: secondaryId,
      intoProjectId: entry.intoProjectId,
      mergedAt: Number(entry.mergedAt) || 0,
      ...(entry.secondaryDriveFolderId
        ? { secondaryDriveFolderId: entry.secondaryDriveFolderId }
        : {}),
    };
  }
  return map;
}

function redirectMapsEqual(
  a: Readonly<Record<string, BookMergeRedirect>>,
  b: Readonly<Record<string, BookMergeRedirect>>,
): boolean {
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i];
    if (k !== keysB[i]) return false;
    const va = a[k];
    const vb = b[k];
    if (
      va.intoProjectId !== vb.intoProjectId ||
      va.mergedAt !== vb.mergedAt ||
      (va.secondaryDriveFolderId ?? '') !== (vb.secondaryDriveFolderId ?? '')
    ) {
      return false;
    }
  }
  return true;
}

interface PulledLibraryManifestState {
  redirects: Record<string, BookMergeRedirect>;
  remoteFileId?: string;
  needsUpload: boolean;
}

async function pullAndJoinLibraryManifest(
  client: DriveClient,
  rootChildren: readonly DriveFileSummary[],
): Promise<PulledLibraryManifestState> {
  const localRedirects = redirectListToMap(await listBookMergeRedirects());
  const manifestFile = rootChildren.find(
    (f) => f.name === LIBRARY_MANIFEST_FILENAME && f.mimeType !== FOLDER_MIME,
  );
  let remoteRedirects: Record<string, BookMergeRedirect> = {};

  if (manifestFile) {
    try {
      const raw = await client.downloadJsonFile<DriveLibraryManifestFile>(
        manifestFile.id,
      );
      remoteRedirects = parseRemoteLibraryManifest(raw);
    } catch (err) {
      if (err instanceof DriveApiError && err.status === 401) throw err;
      recordSyncDebugEvent('sync', 'pull_library_manifest_error', {
        fileId: manifestFile.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const joined = mergeRedirectMaps(localRedirects, remoteRedirects);
  const joinedList = Object.values(joined);
  if (joinedList.length > 0 && !redirectMapsEqual(localRedirects, joined)) {
    await putBookMergeRedirects(joinedList);
  }

  const needsUpload =
    joinedList.length > 0 &&
    (!manifestFile || !redirectMapsEqual(remoteRedirects, joined));

  return {
    redirects: joined,
    remoteFileId: manifestFile?.id,
    needsUpload,
  };
}

async function finalizeBookMergesOnDrive(
  client: DriveClient,
  rootFolderId: string,
  rootRole: ShareAccessRole,
  manifestState: PulledLibraryManifestState,
): Promise<void> {
  if (rootRole === 'reader') return;

  // Refresh redirects in case local absorption updated any entries
  const latestLocal = redirectListToMap(await listBookMergeRedirects());
  const finalRedirects = mergeRedirectMaps(manifestState.redirects, latestLocal);
  const entries = Object.values(finalRedirects);
  if (entries.length === 0) return;

  if (
    manifestState.needsUpload ||
    !redirectMapsEqual(manifestState.redirects, finalRedirects)
  ) {
    const mergedProjectsPayload: DriveLibraryManifestFile['mergedProjects'] = {};
    for (const entry of entries) {
      mergedProjectsPayload[entry.secondaryProjectId] = {
        intoProjectId: entry.intoProjectId,
        mergedAt: entry.mergedAt,
        ...(entry.secondaryDriveFolderId
          ? { secondaryDriveFolderId: entry.secondaryDriveFolderId }
          : {}),
      };
    }
    const payload: DriveLibraryManifestFile = {
      schemaVersion: 1,
      updatedAt: Date.now(),
      mergedProjects: mergedProjectsPayload,
    };
    await client.uploadJsonFile(
      LIBRARY_MANIFEST_FILENAME,
      rootFolderId,
      payload,
      manifestState.remoteFileId,
    );
  }

  // Safely trash absorbed secondary Drive folders ONLY after the canonical primary
  // book is synced with zero pending chapter copies and has a distinct Drive folder ID.
  for (const entry of entries) {
    if (!entry.secondaryDriveFolderId) continue;
    const canonicalId = resolveCanonicalProjectId(
      entry.secondaryProjectId,
      finalRedirects,
    );
    const primary = await getProject(canonicalId);
    if (
      !primary ||
      primary.accessRole === 'reader' ||
      primary.syncStatus !== 'synced' ||
      !primary.driveFolderId
    ) {
      continue;
    }
    if (entry.secondaryDriveFolderId === primary.driveFolderId) {
      // Never trash Primary's own folder if a historical same-name collision merged their folders!
      continue;
    }
    const primaryRecs = await listProjectRecordings(primary.id);
    if (primaryRecs.some((r) => Boolean(r.pendingDriveCopyFromFileId))) {
      continue;
    }
    await client.trashFile(entry.secondaryDriveFolderId).catch(() => {});
  }
}

export async function pullRemoteProjectsFromDrive(
  client: DriveClient,
  rootFolderId: string,
  onProgress?: (update: SyncProgressUpdate) => void,
  options?: {
    isSharedLibrary?: boolean;
    rootRole?: ShareAccessRole;
    sharedBookFolders?: AppSettings['sharedBookFolders'];
    onDataChanged?: SyncDataChangedCallback;
  },
): Promise<{
  pulledProjects: number;
  libraryManifest: PulledLibraryManifestState;
  pulledByProjectId: Map<string, PulledBookSnapshot>;
}> {
  onProgress?.({
    phase: 'pulling',
    message: 'Checking Google Drive for updates & shared books…',
  });

  const children = await client.listFolderChildren(rootFolderId);
  const libraryManifest = await pullAndJoinLibraryManifest(client, children);
  const bookFolders = children.filter((c) => c.mimeType === FOLDER_MIME);
  recordSyncDebugEvent('sync', 'pull_root_children', {
    rootFolderId,
    isSharedLibrary: Boolean(options?.isSharedLibrary),
    rootRole: options?.rootRole,
    totalChildren: children.length,
    folderCount: bookFolders.length,
    linkedSharedBookCount: options?.sharedBookFolders?.length ?? 0,
    mergeRedirectCount: Object.keys(libraryManifest.redirects).length,
  });
  const seenFolderIds = new Set<string>(bookFolders.map((f) => f.id));
  const pulledByProjectId = new Map<string, PulledBookSnapshot>();
  let pulledProjects = 0;

  // Bounded-parallel book pull (ADR-05 Invariant #9): pulls up to 5 books
  // concurrently instead of sequentially 1-by-1, emitting live UI updates as each finishes.
  await runWithConcurrency(bookFolders, PULL_BOOK_CONCURRENCY, async (folder) => {
    const res = await pullSingleBookFolderFromDrive(client, folder, {
      isShared: options?.isSharedLibrary || folder.shared || folder.ownedByMe === false,
      defaultRole: options?.rootRole,
      mergedRedirects: libraryManifest.redirects,
      onDataChanged: options?.onDataChanged,
    });
    if (res.projectId) {
      pulledByProjectId.set(res.projectId, {
        folder,
        folderFiles: res.folderFiles ?? [],
        remoteMeta: res.remoteMeta,
        metaFileId: res.metaFileId,
        coverFile: res.coverFile,
      });
    }
    if (res.updated) pulledProjects += 1;
  });

  // Also pull any individually linked Shared Books (added via book invite links)
  const unvisitedLinks = (options?.sharedBookFolders ?? []).filter((link) => {
    if (seenFolderIds.has(link.folderId)) return false;
    seenFolderIds.add(link.folderId);
    return true;
  });

  await runWithConcurrency(unvisitedLinks, PULL_BOOK_CONCURRENCY, async (link) => {
    try {
      const folder = await client.verifyFileExists(link.folderId);
      if (!folder || folder.mimeType !== FOLDER_MIME) {
        recordSyncDebugEvent('sync', 'pull_linked_book_missing', {
          folderId: link.folderId,
          title: link.title,
        });
        return;
      }
      const res = await pullSingleBookFolderFromDrive(client, folder, {
        isShared: true,
        defaultRole: link.role,
        mergedRedirects: libraryManifest.redirects,
        onDataChanged: options?.onDataChanged,
      });
      if (res.projectId) {
        pulledByProjectId.set(res.projectId, {
          folder,
          folderFiles: res.folderFiles ?? [],
          remoteMeta: res.remoteMeta,
          metaFileId: res.metaFileId,
          coverFile: res.coverFile,
        });
      }
      if (res.updated) pulledProjects += 1;
    } catch (err) {
      if (err instanceof DriveApiError && err.status === 401) throw err;
      recordSyncDebugEvent('sync', 'pull_linked_book_error', {
        folderId: link.folderId,
        title: link.title,
        error: err instanceof Error ? err.message : String(err),
      });
      // Skip inaccessible individual shared book without breaking overall sync
    }
  });

  return { pulledProjects, libraryManifest, pulledByProjectId };
}

function isSameUserEmail(a?: string | null, b?: string | null): boolean {
  return Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());
}

/**
 * Copies a file inside Google Drive server-side (`files.copy`) to avoid wasting
 * mobile upload bandwidth, falling back to download + resumable upload if server-side
 * copy is rejected (e.g., copy restriction on an upstream file).
 */
async function copyDriveFileWithFallback(
  client: DriveClient,
  sourceFileId: string,
  name: string,
  mimeType: string,
  destParentId: string,
): Promise<DriveFileSummary> {
  try {
    return await client.copyFile(sourceFileId, name, destParentId);
  } catch (err) {
    if (err instanceof DriveApiError && err.status === 401) {
      throw err;
    }
    const blob = await client.downloadFileBlob(sourceFileId);
    return client.uploadBinaryResumable(
      name,
      mimeType || blob.type || 'application/octet-stream',
      destParentId,
      blob,
    );
  }
}

export interface MirrorImportResult {
  updated: boolean;
  copiedChapters: number;
  removedChapters: number;
  sourceUnavailable?: boolean;
}

/**
 * Pull-mirrors upstream changes from `project.importedFrom.folderId` into this
 * library's own copied book folder (`project.driveFolderId`).
 *
 * Invariants (ADR-06):
 * - NEVER writes to `importedFrom.folderId`.
 * - Non-importer family members (`importedByEmail` mismatch) silently skip upstream checks.
 * - If upstream returns 403/404, marks `sourceUnavailable: true` locally and preserves
 *   the copied book and all chapters 100% intact.
 */
export async function mirrorImportedBookFromSource(
  client: DriveClient,
  project: BookProject,
  options?: {
    currentUserEmail?: string | null;
    onProgress?: (update: SyncProgressUpdate) => void;
  },
): Promise<MirrorImportResult> {
  const source = project.importedFrom;
  if (!source?.folderId || !project.driveFolderId || project.accessRole === 'reader') {
    return { updated: false, copiedChapters: 0, removedChapters: 0 };
  }

  // Non-importer family members simply consume the real copied files inside the shared library
  if (
    source.importedByEmail &&
    options?.currentUserEmail &&
    !isSameUserEmail(source.importedByEmail, options.currentUserEmail)
  ) {
    return { updated: false, copiedChapters: 0, removedChapters: 0 };
  }

  const markSourceUnavailable = async (): Promise<MirrorImportResult> => {
    if (!source.sourceUnavailable) {
      await putProject({
        ...project,
        importedFrom: {
          ...source,
          sourceUnavailable: true,
        },
      });
    }
    return {
      updated: false,
      copiedChapters: 0,
      removedChapters: 0,
      sourceUnavailable: true,
    };
  };

  let sourceFolder: DriveFileSummary | null;
  try {
    sourceFolder = await client.verifyFileExists(source.folderId);
  } catch (err) {
    if (err instanceof DriveApiError && err.status === 401) throw err;
    if (err instanceof DriveApiError && (err.status === 403 || err.status === 404)) {
      return markSourceUnavailable();
    }
    throw err;
  }
  if (!sourceFolder) {
    return markSourceUnavailable();
  }

  let sourceFiles: DriveFileSummary[];
  let sourceMeta: DriveProjectMetadataFile;
  try {
    sourceFiles = await client.listFolderChildren(sourceFolder.id);
    const metaFile = sourceFiles.find((f) => f.name === PROJECT_METADATA_FILENAME);
    if (!metaFile) return markSourceUnavailable();
    sourceMeta = await client.downloadJsonFile<DriveProjectMetadataFile>(metaFile.id);
  } catch (err) {
    if (err instanceof DriveApiError && err.status === 401) throw err;
    if (err instanceof DriveApiError && (err.status === 403 || err.status === 404)) {
      return markSourceUnavailable();
    }
    return markSourceUnavailable();
  }

  if (!sourceMeta?.id || !sourceMeta?.title) {
    return markSourceUnavailable();
  }

  // Pull our own destination folder first so we never clobber concurrent family state (e.g., detach)
  const destFolder = await client.verifyFileExists(project.driveFolderId);
  if (destFolder) {
    await pullSingleBookFolderFromDrive(client, destFolder, {
      isShared: project.isShared,
      defaultRole: project.accessRole,
    });
  }

  const freshProject = (await getProject(project.id)) ?? project;
  if (!freshProject.importedFrom?.folderId || !freshProject.driveFolderId) {
    return { updated: false, copiedChapters: 0, removedChapters: 0 };
  }

  const destFolderId = freshProject.driveFolderId;
  let didChange = false;
  let nextProject: BookProject = { ...freshProject };

  // 1. Mirror updated book metadata if upstream is newer
  if (sourceMeta.updatedAt > freshProject.updatedAt) {
    const safeNewTitle = sanitizeFileName(sourceMeta.title, 'Imported Book');
    if (sourceMeta.title !== freshProject.title) {
      await client.renameFile(destFolderId, safeNewTitle).catch(() => {});
    }
    nextProject = {
      ...nextProject,
      title: sourceMeta.title,
      author: sourceMeta.author || '',
      narrator: sourceMeta.narrator || '',
      dedicatedTo: sourceMeta.dedicatedTo || '',
      description: sourceMeta.description || '',
      language: sourceMeta.language || '',
      tags: Array.isArray(sourceMeta.tags) ? sourceMeta.tags : [],
      coverColor: sourceMeta.coverColor || '#9E4736',
    };
    didChange = true;
  }

  // 2. Mirror cover image if added or updated upstream
  const sourceCoverFile = sourceFiles.find(
    (f) => f.name === (sourceMeta.coverFileName || COVER_FILENAME),
  );
  if (sourceCoverFile) {
    const remoteCoverTs = sourceMeta.coverUpdatedAt ?? 0;
    const localCoverTs = freshProject.coverUpdatedAt ?? 0;
    if (!freshProject.hasCover || remoteCoverTs > localCoverTs) {
      try {
        const copiedCover = await copyDriveFileWithFallback(
          client,
          sourceCoverFile.id,
          COVER_FILENAME,
          sourceMeta.coverMimeType || 'image/jpeg',
          destFolderId,
        );
        try {
          const coverBlob = await client.downloadFileBlob(sourceCoverFile.id);
          await putProjectCover(freshProject.id, coverBlob);
        } catch {
          // Local cover cache is best-effort; Drive copy succeeded
        }
        nextProject = {
          ...nextProject,
          hasCover: true,
          coverMimeType: sourceMeta.coverMimeType || 'image/jpeg',
          coverUpdatedAt: sourceMeta.coverUpdatedAt ?? Date.now(),
          driveCoverFileId: copiedCover.id,
        };
        didChange = true;
      } catch (err) {
        if (err instanceof DriveApiError && err.status === 401) throw err;
      }
    }
  }

  // 3. Reconcile chapters by sourceRecordingId (delta copy + metadata updates + upstream tombstones)
  const localRecs = await listProjectRecordings(freshProject.id);
  const localBySourceId = new Map<string, Recording>();
  for (const r of localRecs) {
    if (r.sourceRecordingId) {
      localBySourceId.set(r.sourceRecordingId, r);
    }
  }

  const sourceDeletedSet = new Set(sourceMeta.deletedRecordingIds ?? []);
  let mergedDeletedIds = freshProject.deletedRecordingIds ?? [];
  let removedChapters = 0;

  for (const localRec of localRecs) {
    if (localRec.sourceRecordingId && sourceDeletedSet.has(localRec.sourceRecordingId)) {
      await deleteRecording(localRec.id);
      if (localRec.driveFileId) {
        await client.trashFile(localRec.driveFileId).catch(() => {});
      }
      mergedDeletedIds = mergeDeletedIds(mergedDeletedIds, [localRec.id]);
      localBySourceId.delete(localRec.sourceRecordingId);
      removedChapters += 1;
      didChange = true;
    }
  }

  const activeSourceRecs = (sourceMeta.recordings ?? [])
    .filter((r) => !sourceDeletedSet.has(r.id))
    .slice()
    .sort((a, b) => a.orderIndex - b.orderIndex);

  let copiedChapters = 0;
  for (let i = 0; i < activeSourceRecs.length; i += 1) {
    const srcRec = activeSourceRecs[i];
    const existingLocalRec = localBySourceId.get(srcRec.id);
    const desiredName = buildChapterDriveFileName(
      srcRec.orderIndex,
      srcRec.name,
      srcRec.extension,
    );

    if (!existingLocalRec) {
      const srcAudioFile =
        sourceFiles.find((f) => f.id === srcRec.driveFileId) ||
        sourceFiles.find((f) => f.name === srcRec.driveFileName);
      if (!srcAudioFile) continue;

      options?.onProgress?.({
        phase: 'pulling',
        message: `Mirroring "${srcRec.name}"…`,
        current: i + 1,
        total: activeSourceRecs.length,
      });

      const copiedAudio = await copyDriveFileWithFallback(
        client,
        srcAudioFile.id,
        desiredName,
        srcRec.mimeType,
        destFolderId,
      );

      const copiedRec: Recording = {
        id: createId('rec'),
        projectId: freshProject.id,
        sourceRecordingId: srcRec.id,
        name: srcRec.name,
        notes: srcRec.notes || '',
        recordedBy: srcRec.recordedBy,
        orderIndex: srcRec.orderIndex,
        durationMs: srcRec.durationMs,
        mimeType: srcRec.mimeType,
        extension: srcRec.extension,
        sampleRate: srcRec.sampleRate || 44100,
        bitrateKbps: srcRec.bitrateKbps,
        bitDepth: srcRec.bitDepth,
        channels: srcRec.channels || 1,
        deviceLabel: srcRec.deviceLabel,
        fileSizeBytes: srcRec.fileSizeBytes || 0,
        peaks: Array.isArray(srcRec.peaks) ? srcRec.peaks : [],
        driveFileId: copiedAudio.id,
        driveFileName: desiredName,
        syncStatus: 'cloud_only',
        createdAt: srcRec.createdAt || Date.now(),
        updatedAt: srcRec.updatedAt || Date.now(),
      };
      await putRecording(copiedRec);
      copiedChapters += 1;
      didChange = true;
    } else if (shouldPreferRemoteRecordingMeta(existingLocalRec, srcRec)) {
      if (existingLocalRec.driveFileId && existingLocalRec.driveFileName !== desiredName) {
        await client.renameFile(existingLocalRec.driveFileId, desiredName).catch(() => {});
      }
      await putRecording({
        ...existingLocalRec,
        name: srcRec.name,
        notes: srcRec.notes || '',
        recordedBy: srcRec.recordedBy ?? existingLocalRec.recordedBy,
        orderIndex: srcRec.orderIndex,
        driveFileName: desiredName,
        updatedAt: srcRec.updatedAt,
      });
      didChange = true;
    }
  }

  const now = Date.now();
  const nextImportedFrom: ImportedBookSource = {
    ...freshProject.importedFrom,
    sourceTitle: sourceMeta.title,
    sourceProjectId: sourceMeta.id,
    lastMirrorSyncAt: now,
    sourceUnavailable: false,
  };

  if (didChange || freshProject.importedFrom.sourceUnavailable) {
    const finalRecs = await listProjectRecordings(freshProject.id);
    const updatedProject: BookProject = {
      ...nextProject,
      importedFrom: nextImportedFrom,
      deletedRecordingIds: mergedDeletedIds.length ? mergedDeletedIds : undefined,
      syncStatus: 'synced',
      syncError: undefined,
      updatedAt: didChange
        ? Math.max(freshProject.updatedAt + 1, sourceMeta.updatedAt, now)
        : freshProject.updatedAt,
    };

    const manifest = buildMetadataPayload(updatedProject, finalRecs);
    const metaSummary = await client.uploadJsonFile(
      PROJECT_METADATA_FILENAME,
      destFolderId,
      manifest,
      updatedProject.driveMetadataFileId,
    );

    await putProject({
      ...updatedProject,
      driveMetadataFileId: metaSummary.id,
    });
  } else {
    await putProject({
      ...freshProject,
      importedFrom: nextImportedFrom,
    });
  }

  return {
    updated: didChange,
    copiedChapters,
    removedChapters,
    sourceUnavailable: false,
  };
}

export interface ImportBookResult {
  rootFolderId: string;
  projectId: string;
  title: string;
  copiedChapters: number;
  alreadyExisted: boolean;
}

/**
 * Imports a shared book from another user's Drive folder as a real copied subfolder
 * inside the signed-in user's own Drive library root, recording `importedFrom` so
 * family library co-narrators automatically receive the book and future chapter updates
 * mirror cleanly whenever the importer syncs.
 */
export async function importSharedBookIntoLibrary(
  sourceFolderId: string,
  settings: AppSettings,
  options?: {
    currentUserEmail?: string | null;
    onProgress?: (update: SyncProgressUpdate) => void;
    clientOverride?: DriveClient;
  },
): Promise<ImportBookResult> {
  return withAuthorizedClient(options?.clientOverride, async (client) => {
    const onProgress = options?.onProgress;
    onProgress?.({
      phase: 'connecting',
      message: 'Checking shared book…',
    });

    const root = await ensureRootFolder(client, settings);
    if (root.role === 'reader') {
      throw new Error(
        'Your active library is read-only. Switch to a writable library to import a copy.',
      );
    }

    const sourceFolder = await client.verifyFileExists(sourceFolderId);
    if (!sourceFolder) {
      throw new DriveApiError(
        404,
        'StoryTape does not have permission to view this folder yet.',
      );
    }

    const sourceFiles = await client.listFolderChildren(sourceFolder.id);
    const metaFile = sourceFiles.find((f) => f.name === PROJECT_METADATA_FILENAME);
    if (!metaFile) {
      throw new Error('This Google Drive folder does not contain a StoryTape book.');
    }

    let sourceMeta: DriveProjectMetadataFile;
    try {
      sourceMeta = await client.downloadJsonFile<DriveProjectMetadataFile>(metaFile.id);
    } catch {
      throw new Error('Could not read book metadata from the shared folder.');
    }
    if (!sourceMeta?.id || !sourceMeta?.title) {
      throw new Error('The shared book metadata is incomplete.');
    }

    const currentUserEmail =
      options?.currentUserEmail !== undefined
        ? options.currentUserEmail
        : googleAuth.getState().userEmail;

    // Pull existing root library first so deduplication sees books already imported on another device
    await pullRemoteProjectsFromDrive(client, root.id, undefined, {
      isSharedLibrary: settings.driveLibraryMode === 'shared',
      rootRole: root.role,
    });

    const existingProjects = await listProjects();
    const sameDriveBook = existingProjects.find(
      (p) => p.driveFolderId === sourceFolder.id,
    );
    if (sameDriveBook) {
      return {
        rootFolderId: root.id,
        projectId: sameDriveBook.id,
        title: sameDriveBook.title,
        copiedChapters: 0,
        alreadyExisted: true,
      };
    }

    const existingImport = existingProjects.find(
      (p) => p.importedFrom?.folderId === sourceFolder.id,
    );
    if (existingImport) {
      const mirrorRes = await mirrorImportedBookFromSource(client, existingImport, {
        currentUserEmail,
        onProgress,
      });
      return {
        rootFolderId: root.id,
        projectId: existingImport.id,
        title: existingImport.title,
        copiedChapters: mirrorRes.copiedChapters,
        alreadyExisted: true,
      };
    }

    onProgress?.({
      phase: 'pushing',
      message: `Importing "${sourceMeta.title}" into your library…`,
    });

    const safeFolderName = sanitizeFileName(sourceMeta.title, 'Imported Book');
    const destFolder = await client.createFolder(safeFolderName, root.id);
    const newProjectId = createId('book');
    const now = Date.now();

    // 1. Copy cover image if present
    let hasCover = false;
    let coverMimeType: string | undefined;
    let coverUpdatedAt: number | undefined;
    let driveCoverFileId: string | undefined;

    const sourceCoverFile = sourceFiles.find(
      (f) => f.name === (sourceMeta.coverFileName || COVER_FILENAME),
    );
    if (sourceCoverFile) {
      try {
        const copiedCover = await copyDriveFileWithFallback(
          client,
          sourceCoverFile.id,
          COVER_FILENAME,
          sourceMeta.coverMimeType || 'image/jpeg',
          destFolder.id,
        );
        driveCoverFileId = copiedCover.id;
        hasCover = true;
        coverMimeType = sourceMeta.coverMimeType || 'image/jpeg';
        coverUpdatedAt = sourceMeta.coverUpdatedAt ?? now;
        try {
          const coverBlob = await client.downloadFileBlob(sourceCoverFile.id);
          await putProjectCover(newProjectId, coverBlob);
        } catch {
          // Best-effort local cover cache
        }
      } catch (err) {
        if (err instanceof DriveApiError && err.status === 401) throw err;
      }
    }

    // 2. Copy all non-deleted audio chapters server-side into destination book folder
    const sourceDeletedSet = new Set(sourceMeta.deletedRecordingIds ?? []);
    const activeSourceRecs = (sourceMeta.recordings ?? [])
      .filter((r) => !sourceDeletedSet.has(r.id))
      .slice()
      .sort((a, b) => a.orderIndex - b.orderIndex);

    const copiedRecordings: Recording[] = [];
    for (let i = 0; i < activeSourceRecs.length; i += 1) {
      const srcRec = activeSourceRecs[i];
      const srcAudioFile =
        sourceFiles.find((f) => f.id === srcRec.driveFileId) ||
        sourceFiles.find((f) => f.name === srcRec.driveFileName);
      if (!srcAudioFile) continue;

      const desiredName = buildChapterDriveFileName(
        srcRec.orderIndex,
        srcRec.name,
        srcRec.extension,
      );

      onProgress?.({
        phase: 'pushing',
        message: `Copying "${srcRec.name}"…`,
        current: i + 1,
        total: activeSourceRecs.length,
      });

      const copiedAudio = await copyDriveFileWithFallback(
        client,
        srcAudioFile.id,
        desiredName,
        srcRec.mimeType,
        destFolder.id,
      );

      const rec: Recording = {
        id: createId('rec'),
        projectId: newProjectId,
        sourceRecordingId: srcRec.id,
        name: srcRec.name,
        notes: srcRec.notes || '',
        recordedBy: srcRec.recordedBy,
        orderIndex: srcRec.orderIndex,
        durationMs: srcRec.durationMs,
        mimeType: srcRec.mimeType,
        extension: srcRec.extension,
        sampleRate: srcRec.sampleRate || 44100,
        bitrateKbps: srcRec.bitrateKbps,
        bitDepth: srcRec.bitDepth,
        channels: srcRec.channels || 1,
        deviceLabel: srcRec.deviceLabel,
        fileSizeBytes: srcRec.fileSizeBytes || 0,
        peaks: Array.isArray(srcRec.peaks) ? srcRec.peaks : [],
        driveFileId: copiedAudio.id,
        driveFileName: desiredName,
        syncStatus: 'cloud_only',
        createdAt: srcRec.createdAt || now,
        updatedAt: srcRec.updatedAt || now,
      };
      copiedRecordings.push(rec);
    }

    const importedFrom: ImportedBookSource = {
      folderId: sourceFolder.id,
      sourceTitle: sourceMeta.title,
      sourceProjectId: sourceMeta.id,
      importedByEmail: currentUserEmail ?? undefined,
      importedAt: now,
      lastMirrorSyncAt: now,
      sourceUnavailable: false,
    };

    let newProject: BookProject = {
      id: newProjectId,
      title: sourceMeta.title,
      author: sourceMeta.author || '',
      narrator: sourceMeta.narrator || '',
      dedicatedTo: sourceMeta.dedicatedTo || '',
      description: sourceMeta.description || '',
      language: sourceMeta.language || '',
      tags: Array.isArray(sourceMeta.tags) ? sourceMeta.tags : [],
      coverColor: sourceMeta.coverColor || '#9E4736',
      hasCover,
      coverMimeType,
      coverUpdatedAt,
      driveFolderId: destFolder.id,
      driveCoverFileId,
      isShared: settings.driveLibraryMode === 'shared',
      accessRole: root.role,
      importedFrom,
      syncStatus: 'synced',
      createdAt: now,
      updatedAt: Math.max(now, sourceMeta.updatedAt || now),
    };

    const manifest = buildMetadataPayload(newProject, copiedRecordings);
    const metaSummary = await client.uploadJsonFile(
      PROJECT_METADATA_FILENAME,
      destFolder.id,
      manifest,
    );

    newProject = {
      ...newProject,
      driveMetadataFileId: metaSummary.id,
    };

    await putProject(newProject);
    for (const rec of copiedRecordings) {
      await putRecording(rec);
    }

    onProgress?.({
      phase: 'done',
      message: `Imported "${newProject.title}" into your library.`,
    });

    return {
      rootFolderId: root.id,
      projectId: newProject.id,
      title: newProject.title,
      copiedChapters: copiedRecordings.length,
      alreadyExisted: false,
    };
  });
}

export function isUnsharedPersonalBook(project: BookProject): boolean {
  return project.accessRole !== 'reader' && project.isShared !== true;
}

export interface ShareLocalBooksResult {
  sharedProjects: number;
  sharedRecordings: number;
  errors: string[];
}

/**
 * Explicitly copies/uploads selected unshared personal books into the active
 * writable shared library folder so all family collaborators see them immediately,
 * while leaving any prior personal Drive backup folders untouched.
 */
export async function shareLocalBooksIntoSharedLibrary(
  projectIds: string[],
  settings: AppSettings,
  options?: {
    onProgress?: (update: SyncProgressUpdate) => void;
    clientOverride?: DriveClient;
  },
): Promise<ShareLocalBooksResult> {
  return withAuthorizedClient(options?.clientOverride, async (client) => {
    const onProgress = options?.onProgress;
    const errors: string[] = [];
    let sharedProjects = 0;
    let sharedRecordings = 0;

    if (settings.driveLibraryMode !== 'shared' || !settings.driveRootFolderId) {
      throw new Error('Connect to a shared library before sharing personal books into it.');
    }

    onProgress?.({
      phase: 'connecting',
      message: 'Checking shared library folder…',
    });

    const root = await ensureRootFolder(client, settings);
    if (root.role === 'reader') {
      throw new Error('This shared library is read-only (Listener access).');
    }

    for (const projectId of projectIds) {
      const project = await getProject(projectId);
      if (!project || project.accessRole === 'reader') continue;

      try {
        // If the book's Drive folder is already directly inside the shared root,
        // just mark it shared and run normal push sync.
        if (project.driveFolderId) {
          const existingFolder = await client.verifyFileExists(project.driveFolderId);
          if (existingFolder?.parents?.includes(root.id)) {
            await putProject({
              ...project,
              isShared: true,
              accessRole: root.role,
            });
            const pushed = await pushProjectToDrive(
              client,
              project.id,
              root.id,
              onProgress,
            );
            sharedProjects += 1;
            sharedRecordings += pushed.pushedRecordings;
            continue;
          }
        }

        onProgress?.({
          phase: 'pushing',
          message: `Sharing "${project.title}"…`,
        });

        const resolvedDest = await resolveVerifiedBookFolder(
          client,
          project,
          root.id,
          {
            createIfMissing: true,
            checkExistingDriveFolderId: false,
          },
        );
        const destFolder = resolvedDest.folder!;

        // 1. Copy or upload cover image into the shared book subfolder
        let nextDriveCoverFileId: string | undefined;
        if (project.hasCover) {
          if (project.driveCoverFileId) {
            try {
              const copiedCover = await copyDriveFileWithFallback(
                client,
                project.driveCoverFileId,
                COVER_FILENAME,
                project.coverMimeType || 'image/jpeg',
                destFolder.id,
              );
              nextDriveCoverFileId = copiedCover.id;
            } catch (err) {
              if (err instanceof DriveApiError && err.status === 401) throw err;
            }
          }
          if (!nextDriveCoverFileId) {
            const coverBlob = await getProjectCover(project.id);
            if (coverBlob) {
              const uploadedCover = await client.uploadBinaryResumable(
                COVER_FILENAME,
                project.coverMimeType || 'image/jpeg',
                destFolder.id,
                coverBlob,
              );
              nextDriveCoverFileId = uploadedCover.id;
            }
          }
        }

        // 2. Copy server-side (or upload from IndexedDB) each chapter audio file
        const recordings = await listProjectRecordings(project.id);
        const updatedRecordings: Recording[] = [];
        let bookSharedRecs = 0;

        for (let i = 0; i < recordings.length; i += 1) {
          const rec = recordings[i];
          const desiredName = buildChapterDriveFileName(
            rec.orderIndex,
            rec.name,
            rec.extension,
          );

          onProgress?.({
            phase: 'pushing',
            message: `Sharing "${rec.name}"…`,
            current: i + 1,
            total: recordings.length,
          });

          let newFile: DriveFileSummary | null = null;
          const copySourceFileId =
            rec.pendingDriveCopyFromFileId ||
            (rec.driveFileId &&
            (rec.syncStatus === 'synced' || rec.syncStatus === 'cloud_only')
              ? rec.driveFileId
              : undefined);
          if (copySourceFileId) {
            try {
              newFile = await copyDriveFileWithFallback(
                client,
                copySourceFileId,
                desiredName,
                rec.mimeType,
                destFolder.id,
              );
            } catch (err) {
              if (err instanceof DriveApiError && err.status === 401) throw err;
            }
          }

          const localBlob = await getRecordingBlob(rec.id);
          if (!newFile && localBlob) {
            const prepared = await preparePlayableAudioBlob(localBlob, rec);
            const uploadBlob = prepared.blob;
            if (prepared.repaired) {
              await putRecordingBlob(rec.id, uploadBlob).catch(() => {});
            }
            newFile = await client.uploadBinaryResumable(
              desiredName,
              uploadBlob.type || rec.mimeType,
              destFolder.id,
              uploadBlob,
            );
          }

          if (newFile) {
            const updatedRec: Recording = {
              ...rec,
              driveFileId: newFile.id,
              driveFileName: desiredName,
              pendingDriveCopyFromFileId: undefined,
              syncStatus: localBlob ? 'synced' : 'cloud_only',
              syncError: undefined,
            };
            await putRecording(updatedRec);
            updatedRecordings.push(updatedRec);
            bookSharedRecs += 1;
          } else {
            updatedRecordings.push(rec);
          }
        }

        // 3. Write/update project.json manifest inside the shared subfolder
        const now = Date.now();
        let updatedProject: BookProject = {
          ...project,
          driveFolderId: destFolder.id,
          driveCoverFileId: nextDriveCoverFileId,
          isShared: true,
          accessRole: root.role,
          syncStatus: 'synced',
          syncError: undefined,
          updatedAt: Math.max(project.updatedAt, now),
        };

        const manifest = buildMetadataPayload(updatedProject, updatedRecordings);
        const metaSummary = await client.uploadJsonFile(
          PROJECT_METADATA_FILENAME,
          destFolder.id,
          manifest,
          resolvedDest.existingMetaFileId,
        );

        updatedProject = {
          ...updatedProject,
          driveMetadataFileId: metaSummary.id,
        };
        await putProject(updatedProject);

        sharedProjects += 1;
        sharedRecordings += bookSharedRecs;
        recordSyncDebugEvent('share', 'share_local_book_success', {
          projectId: updatedProject.id,
          title: updatedProject.title,
          destFolderId: destFolder.id,
          sharedChapters: bookSharedRecs,
        });
      } catch (err) {
        if (err instanceof DriveApiError && err.status === 401) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${project.title}: ${msg}`);
        recordSyncDebugEvent('share', 'share_local_book_error', {
          projectId: project.id,
          title: project.title,
          error: msg,
        });
      }
    }

    onProgress?.({
      phase: 'done',
      message:
        sharedProjects > 0
          ? `Shared ${sharedProjects} ${sharedProjects === 1 ? 'book' : 'books'} into your shared library.`
          : 'No personal books were shared.',
    });

    return {
      sharedProjects,
      sharedRecordings,
      errors,
    };
  });
}

export function trashDriveFolder(
  folderId: string,
  clientOverride?: DriveClient,
): Promise<void> {
  return withAuthorizedClient(clientOverride, (client) =>
    client.trashFile(folderId),
  );
}

export async function syncAllWithDrive(
  settings: AppSettings,
  onProgress?: (update: SyncProgressUpdate) => void,
  clientOverride?: DriveClient,
  onDataChanged?: SyncDataChangedCallback,
): Promise<SyncResult> {
  return withAuthorizedClient(clientOverride, async (client) => {
    const errors: string[] = [];

    onProgress?.({
      phase: 'connecting',
      message: 'Connecting to Google Drive…',
    });

    const root = await ensureRootFolder(client, settings);
    const isSharedLibrary = settings.driveLibraryMode === 'shared';

    // 1. PULL & MERGE FIRST so collaborator changes, new chapters & merge redirects are always preserved!
    const pullRes = await pullRemoteProjectsFromDrive(
      client,
      root.id,
      onProgress,
      {
        isSharedLibrary,
        rootRole: root.role,
        sharedBookFolders: settings.sharedBookFolders,
        onDataChanged,
      },
    );
    let pulledProjects = pullRes.pulledProjects;
    const { libraryManifest, pulledByProjectId } = pullRes;

    // 1.2. APPLY BOOK MERGE REDIRECTS locally (re-parenting any offline chapters/drafts from
    // absorbed duplicates onto their canonical primary book before pushing!)
    if (Object.keys(libraryManifest.redirects).length > 0) {
      const absorbed = await applyBookMergeRedirectsLocally(
        libraryManifest.redirects,
        { hasLinkedDrive: true },
      );
      if (absorbed.absorbedProjectIds.length > 0) {
        pulledProjects += absorbed.absorbedProjectIds.length;
        await onDataChanged?.();
      }
    }

    // 1.5. MIRROR UPSTREAM UPDATES for imported books (non-importer family members skip silently)
    const currentUserEmail = googleAuth.getState().userEmail;
    const projectsAfterPull = await listProjects();
    for (const project of projectsAfterPull) {
      if (
        !project.importedFrom?.folderId ||
        !project.driveFolderId ||
        project.accessRole === 'reader'
      ) {
        continue;
      }
      try {
        const mirrorRes = await mirrorImportedBookFromSource(client, project, {
          currentUserEmail,
          onProgress,
        });
        if (mirrorRes.updated) {
          pulledProjects += 1;
          await onDataChanged?.(project.id);
        }
      } catch (err) {
        if (err instanceof DriveApiError && err.status === 401) {
          throw err;
        }
        // Never break overall library sync if an external source book is temporarily unreachable
      }
    }

    // 2. PUSH local writable projects that actually have changes (skipping read-only Listener books,
    // unshared personal books while connected to a shared library, already-synced mirrored imports,
    // absorbed books, and clean books already converged with the Step 1 pull!)
    const localProjects = await listProjects();
    let pushedProjects = 0;
    let pushedRecordings = 0;

    for (const project of localProjects) {
      if (project.accessRole === 'reader') continue;
      if (root.role === 'reader' && !project.driveFolderId) continue;
      if (isSharedLibrary && isUnsharedPersonalBook(project)) continue;
      if (project.importedFrom && project.syncStatus === 'synced') continue;
      if (
        resolveCanonicalProjectId(project.id, libraryManifest.redirects) !==
        project.id
      ) {
        continue;
      }

      const pulledSnapshot = pulledByProjectId.get(project.id);
      if (pulledSnapshot) {
        const localRecs = await listProjectRecordings(project.id);
        if (!bookNeedsDrivePush(project, localRecs, pulledSnapshot)) {
          continue;
        }
      }

      try {
        const res = await pushProjectToDrive(
          client,
          project.id,
          root.id,
          onProgress,
          {
            onDataChanged,
            prefetchedFolder: pulledSnapshot?.folder,
            prefetchedFolderFiles: pulledSnapshot?.folderFiles,
          },
        );
        if (!res.skippedReadOnly) {
          pushedProjects += 1;
          pushedRecordings += res.pushedRecordings;
        }
      } catch (err) {
        if (err instanceof DriveApiError && err.status === 401) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${project.title}: ${msg}`);
        await putProject({
          ...project,
          syncStatus: 'error',
          syncError: msg,
        });
        await onDataChanged?.(project.id);
      }
    }

    // 3. Publish merged library.json redirects & safely trash absorbed secondary folders
    if (root.role !== 'reader') {
      try {
        await finalizeBookMergesOnDrive(
          client,
          root.id,
          root.role,
          libraryManifest,
        );
      } catch (err) {
        if (err instanceof DriveApiError && err.status === 401) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`Library manifest: ${msg}`);
      }
    }

    onProgress?.({ phase: 'done', message: 'Google Drive is up to date.' });

    return {
      rootFolderId: root.id,
      rootAccessRole: root.role,
      pushedProjects,
      pushedRecordings,
      pulledProjects,
      errors,
    };
  });
}

/**
 * Syncs a freshly merged primary book to Google Drive:
 * 1. Copies any Drive-hosted secondary chapters server-side into Primary's folder and updates project.json.
 * 2. Joins & uploads the root library.json merge redirect manifest so collaborator devices converge without resurrection.
 * 3. Safely trashes the absorbed secondary book's Drive folder (when distinct from Primary's folder).
 */
export async function syncMergedBookWithDrive(
  primaryProjectId: string,
  settings: AppSettings,
  onProgress?: (update: SyncProgressUpdate) => void,
  clientOverride?: DriveClient,
  onDataChanged?: SyncDataChangedCallback,
): Promise<{ rootFolderId: string; pushedRecordings: number }> {
  return withAuthorizedClient(clientOverride, async (client) => {
    const root = await ensureRootFolder(client, settings);
    if (root.role === 'reader') {
      return { rootFolderId: root.id, pushedRecordings: 0 };
    }

    const rootChildren = await client.listFolderChildren(root.id);
    const libraryManifest = await pullAndJoinLibraryManifest(client, rootChildren);
    await applyBookMergeRedirectsLocally(libraryManifest.redirects, {
      hasLinkedDrive: true,
    });
    const canonicalProjectId = resolveCanonicalProjectId(
      primaryProjectId,
      libraryManifest.redirects,
    );

    const { pushedRecordings } = await pushProjectToDrive(
      client,
      canonicalProjectId,
      root.id,
      onProgress,
      { onDataChanged },
    );

    await finalizeBookMergesOnDrive(client, root.id, root.role, libraryManifest);

    onProgress?.({ phase: 'done', message: 'Merged book synced to Google Drive.' });
    return { rootFolderId: root.id, pushedRecordings };
  });
}

export async function syncSingleProjectWithDrive(
  projectId: string,
  settings: AppSettings,
  onProgress?: (update: SyncProgressUpdate) => void,
  clientOverride?: DriveClient,
  onDataChanged?: SyncDataChangedCallback,
): Promise<{
  rootFolderId: string;
  pushedRecordings: number;
  pulledUpdates?: boolean;
  pulledChapters?: number;
  resolvedProjectId?: string;
  mirroredChapters?: number;
  sourceUnavailable?: boolean;
}> {
  return withAuthorizedClient(clientOverride, async (client) => {
    let targetProjectId = projectId;
    let project = await getProject(targetProjectId);

    // Parallelize root folder + library.json redirect check WITH target book folder
    // verification & listing when both folder IDs are already known (cuts RTTs in half!).
    const canSpeculativelyPrefetchBook = Boolean(
      project?.driveFolderId &&
        settings.driveRootFolderId &&
        project.accessRole !== 'reader' &&
        !project.importedFrom,
    );

    const bookPrefetchPromise: Promise<{
      folder: DriveFileSummary | null;
      files?: DriveFileSummary[];
    } | null> = canSpeculativelyPrefetchBook
      ? (async () => {
          const folderId = project!.driveFolderId!;
          const [folder, files] = await Promise.all([
            client.verifyFileExists(folderId),
            client.listFolderChildren(folderId).catch((err) => {
              if (err instanceof DriveApiError && err.status === 401) throw err;
              return undefined;
            }),
          ]);
          return { folder, files };
        })()
      : Promise.resolve(null);

    const rootAndRedirectsPromise = (async () => {
      const root = await ensureRootFolder(client, settings);
      let rootChildren: DriveFileSummary[] | null = null;
      let libraryManifest: PulledLibraryManifestState | null = null;
      try {
        rootChildren = await client.listFolderChildren(root.id);
        libraryManifest = await pullAndJoinLibraryManifest(client, rootChildren);
      } catch (err) {
        if (err instanceof DriveApiError && err.status === 401) throw err;
        // Fall back to local redirects if root listing isn't reachable
      }
      return { root, rootChildren, libraryManifest };
    })();

    const [{ root, rootChildren, libraryManifest }, prefetchedBook] =
      await Promise.all([rootAndRedirectsPromise, bookPrefetchPromise]);

    // Enforce library.json book-merge redirects even on single-book Sync so a stale
    // device never resurrects an absorbed book's trashed Drive folder (ADR-05 #7).
    if (libraryManifest && rootChildren) {
      const canonicalId = resolveCanonicalProjectId(
        targetProjectId,
        libraryManifest.redirects,
      );
      if (canonicalId !== targetProjectId) {
        if (!(await getProject(canonicalId))) {
          const subfolders = rootChildren.filter(
            (f) => f.mimeType === FOLDER_MIME,
          );
          for (const sub of subfolders) {
            const pulled = await pullSingleBookFolderFromDrive(client, sub, {
              isShared: settings.driveLibraryMode === 'shared',
              defaultRole: root.role,
              mergedRedirects: libraryManifest.redirects,
              onDataChanged,
            });
            if (pulled.projectId === canonicalId) break;
          }
        }
        await applyBookMergeRedirectsLocally(libraryManifest.redirects, {
          hasLinkedDrive: true,
        });
        targetProjectId = canonicalId;
        project = await getProject(targetProjectId);
        await onDataChanged?.(targetProjectId);
      }
    } else {
      const localRedirects = redirectListToMap(await listBookMergeRedirects());
      const canonicalId = resolveCanonicalProjectId(
        targetProjectId,
        localRedirects,
      );
      if (canonicalId !== targetProjectId) {
        await applyBookMergeRedirectsLocally(localRedirects, {
          hasLinkedDrive: true,
        });
        targetProjectId = canonicalId;
        project = await getProject(targetProjectId);
        await onDataChanged?.(targetProjectId);
      }
    }

    if (project?.accessRole === 'reader' && project.driveFolderId) {
      const folder = await client.verifyFileExists(project.driveFolderId);
      let pulledUpdates = false;
      let pulledChapters = 0;
      if (folder) {
        const pullRes = await pullSingleBookFolderFromDrive(client, folder, {
          isShared: true,
          defaultRole: 'reader',
          onDataChanged,
        });
        pulledUpdates = pullRes.updated;
        pulledChapters = pullRes.addedChapters ?? 0;
      }
      onProgress?.({ phase: 'done', message: 'Refreshed shared book from Drive.' });
      return {
        rootFolderId: root.id,
        pushedRecordings: 0,
        pulledUpdates,
        pulledChapters,
        resolvedProjectId: targetProjectId,
      };
    }

    if (project?.importedFrom?.folderId && project.driveFolderId) {
      const mirrorRes = await mirrorImportedBookFromSource(client, project, {
        currentUserEmail: googleAuth.getState().userEmail,
        onProgress,
      });
      if (mirrorRes.updated) {
        await onDataChanged?.(project.id);
      }
      onProgress?.({
        phase: 'done',
        message: mirrorRes.sourceUnavailable
          ? 'Original source is unavailable; your local copy is safe.'
          : mirrorRes.copiedChapters > 0
            ? `Mirrored ${mirrorRes.copiedChapters} new chapter${mirrorRes.copiedChapters === 1 ? '' : 's'}.`
            : 'Imported book is up to date.',
      });
      return {
        rootFolderId: root.id,
        pushedRecordings: 0,
        pulledUpdates: mirrorRes.updated,
        pulledChapters: mirrorRes.copiedChapters,
        resolvedProjectId: targetProjectId,
        mirroredChapters: mirrorRes.copiedChapters,
        sourceUnavailable: mirrorRes.sourceUnavailable,
      };
    }

    if (
      settings.driveLibraryMode === 'shared' &&
      project &&
      isUnsharedPersonalBook(project) &&
      !project.driveFolderId
    ) {
      onProgress?.({
        phase: 'done',
        message: 'Personal book kept private (not shared to family library).',
      });
      return {
        rootFolderId: root.id,
        pushedRecordings: 0,
        resolvedProjectId: targetProjectId,
      };
    }

    const usePrefetched =
      prefetchedBook?.folder &&
      project?.driveFolderId === prefetchedBook.folder.id
        ? prefetchedBook
        : null;

    const { pushedRecordings, pulledUpdates, pulledChapters } =
      await pushProjectToDrive(client, targetProjectId, root.id, onProgress, {
        onDataChanged,
        prefetchedFolder: usePrefetched?.folder,
        prefetchedFolderFiles: usePrefetched?.files,
      });
    onProgress?.({ phase: 'done', message: 'Synced to Google Drive.' });
    return {
      rootFolderId: root.id,
      pushedRecordings,
      pulledUpdates,
      pulledChapters,
      resolvedProjectId: targetProjectId,
    };
  });
}

/**
 * Ensures the library root folder exists on Drive so it can be shared immediately.
 */
export async function ensureShareableLibraryFolder(
  settings: AppSettings,
  clientOverride?: DriveClient,
): Promise<{ folderId: string; folderName: string; accessRole: ShareAccessRole }> {
  return withAuthorizedClient(clientOverride, async (client) => {
    const root = await ensureRootFolder(client, settings);
    return {
      folderId: root.id,
      folderName: root.name,
      accessRole: root.role,
    };
  });
}

/**
 * Ensures a specific book has been synced to a Drive folder so it can be shared immediately.
 */
export async function ensureShareableBookFolder(
  projectId: string,
  settings: AppSettings,
  clientOverride?: DriveClient,
): Promise<{ rootFolderId: string; folderId: string; title: string }> {
  return withAuthorizedClient(clientOverride, async (client) => {
    const existing = await getProject(projectId);
    if (!existing) throw new Error('Book not found.');
    if (existing.driveFolderId) {
      const verified = await client.verifyFileExists(existing.driveFolderId);
      if (verified) {
        return {
          rootFolderId: settings.driveRootFolderId || '',
          folderId: verified.id,
          title: existing.title,
        };
      }
    }
    const root = await ensureRootFolder(client, settings);
    await pushProjectToDrive(client, projectId, root.id);
    const updated = await getProject(projectId);
    if (!updated?.driveFolderId) {
      throw new Error('Could not create Google Drive folder for this book.');
    }
    return {
      rootFolderId: root.id,
      folderId: updated.driveFolderId,
      title: updated.title,
    };
  });
}

/**
 * Verifies access to a shared Drive folder when a collaborator joins via link or Picker.
 * Auto-detects whether the folder is a single book (contains project.json) or a full library.
 */
export async function inspectSharedDriveFolder(
  folderId: string,
  clientOverride?: DriveClient,
): Promise<{
  folderId: string;
  name: string;
  scope: 'library' | 'book';
  accessRole: ShareAccessRole;
}> {
  return withAuthorizedClient(clientOverride, async (client) => {
    const summary = await client.verifyFileExists(folderId);
    if (!summary) {
      throw new DriveApiError(
        404,
        'StoryTape does not have permission to view this folder yet.',
      );
    }
    const children = await client.listFolderChildren(summary.id);
    const hasBookManifest = children.some(
      (c) => c.name === PROJECT_METADATA_FILENAME,
    );
    return {
      folderId: summary.id,
      name: summary.name || 'Shared Audiobooks',
      scope: hasBookManifest ? 'book' : 'library',
      accessRole: resolveAccessRole(summary, 'writer'),
    };
  });
}

export interface RescanBookDriveResult {
  rootFolderId: string;
  folderFound: boolean;
  addedChapters: number;
  removedOrphans: number;
  removedDuplicates?: number;
  updatedMetadata?: number;
  updatedCover: boolean;
  skippedReadOnly?: boolean;
}

const RESCAN_COVER_NAMES = new Set([
  'cover.jpg',
  'cover.jpeg',
  'cover.png',
  'cover.webp',
]);

async function probeDriveAudioMetadata(
  client: DriveClient,
  fileId: string,
  fileSize: number,
  fileName: string,
  derivedTitle: string,
  extension: AudioExtension,
  fallbackIndex: number,
): Promise<ResolvedImportedChapterMeta> {
  const embedded =
    fileSize > 0
      ? await extractAudioMetadataFromSource(
          createCachedRangeByteSliceSource(fileSize, (start, endInclusive) =>
            client.downloadFileRange(fileId, start, endInclusive),
          ),
          extension,
        )
      : {};
  return resolveImportedChapterMetadata(
    fileName,
    derivedTitle,
    embedded,
    fallbackIndex,
  );
}

/**
 * Rescans a book's Google Drive directory for audio files dropped directly into Drive
 * (outside StoryTape) using the unified `chapterIngestion` pipeline: reads embedded
 * container metadata via lightweight HTTP `Range` byte slices, deduplicates against
 * already-tracked chapters (by `md5Checksum` and resolved title + byte size),
 * self-heals existing `cloud_only` generic/duplicate entries, inserts tracked
 * chapters at their natural 1-based slot, cleans up orphaned `cloud_only` chapters
 * whose Drive files were deleted, optionally picks up a cover image, and updates
 * `project.json` so all devices stay in sync without re-uploading any discovered
 * audio files.
 */
export async function rescanBookDriveFolder(
  projectId: string,
  settings: AppSettings,
  onProgress?: (update: SyncProgressUpdate) => void,
  clientOverride?: DriveClient,
): Promise<RescanBookDriveResult> {
  const project = await getProject(projectId);
  if (!project) throw new Error('Book not found.');

  if (project.accessRole === 'reader' || project.importedFrom) {
    return {
      rootFolderId: settings.driveRootFolderId || '',
      folderFound: Boolean(project.driveFolderId),
      addedChapters: 0,
      removedOrphans: 0,
      updatedCover: false,
      skippedReadOnly: true,
    };
  }

  return withAuthorizedClient(clientOverride, async (client) => {
    const root = await ensureRootFolder(client, settings);

    const { folder: folderSummary } = await resolveVerifiedBookFolder(
      client,
      project,
      root.id,
      {
        createIfMissing: false,
        checkExistingDriveFolderId: true,
      },
    );

    if (!folderSummary) {
      onProgress?.({
        phase: 'done',
        message: 'No Google Drive folder found for this book yet.',
      });
      return {
        rootFolderId: root.id,
        folderFound: false,
        addedChapters: 0,
        removedOrphans: 0,
        updatedCover: false,
      };
    }

    const latestRole = resolveAccessRole(
      folderSummary,
      project.accessRole ?? 'owner',
    );
    if (latestRole === 'reader') {
      await putProject({
        ...project,
        driveFolderId: folderSummary.id,
        accessRole: 'reader',
        isShared: true,
        syncStatus: 'synced',
      });
      return {
        rootFolderId: root.id,
        folderFound: true,
        addedChapters: 0,
        removedOrphans: 0,
        updatedCover: false,
        skippedReadOnly: true,
      };
    }

    onProgress?.({
      phase: 'pulling',
      message: `Scanning "${project.title}" in Google Drive…`,
    });

    // Pull & merge existing project.json first (ADR-05 pull-before-push invariant)
    const hadCoverBeforePull = project.hasCover;
    await pullSingleBookFolderFromDrive(client, folderSummary, {
      isShared: project.isShared,
      defaultRole: latestRole,
    });

    const files = await client.listFolderChildren(folderSummary.id);
    const freshProject = (await getProject(projectId)) ?? project;
    const localRecs = await listProjectRecordings(projectId);

    const now = Date.now();
    let updatedCover = !hadCoverBeforePull && freshProject.hasCover;
    let hasCover = freshProject.hasCover;
    let coverMimeType = freshProject.coverMimeType;
    let coverUpdatedAt = freshProject.coverUpdatedAt;
    let driveCoverFileId = freshProject.driveCoverFileId;

    if (!hasCover) {
      const coverCandidate = files.find(
        (f) =>
          f.mimeType !== FOLDER_MIME &&
          RESCAN_COVER_NAMES.has(f.name.trim().toLowerCase()),
      );
      if (coverCandidate) {
        try {
          const coverBlob = await client.downloadFileBlob(coverCandidate.id);
          await putProjectCover(freshProject.id, coverBlob);
          hasCover = true;
          driveCoverFileId = coverCandidate.id;
          coverMimeType =
            coverCandidate.mimeType || coverBlob.type || 'image/jpeg';
          coverUpdatedAt = now;
          updatedCover = true;
        } catch {
          // Non-fatal cover download error
        }
      }
    }

    const fileById = new Map(files.map((f) => [f.id, f]));
    const fileByNameLower = new Map(
      files.map((f) => [f.name.toLowerCase(), f]),
    );
    const findDriveFileForRec = (rec: Recording): DriveFileSummary | undefined =>
      (rec.driveFileId ? fileById.get(rec.driveFileId) : undefined) ??
      (rec.driveFileName
        ? fileByNameLower.get(rec.driveFileName.toLowerCase())
        : undefined);

    const deletedIdsSet = new Set(freshProject.deletedRecordingIds ?? []);

    // Step 1: Drop orphaned cloud_only recordings whose files were deleted from Drive
    const presentRecs: Recording[] = [];
    let removedOrphans = 0;

    for (const rec of localRecs) {
      const matchedFile = findDriveFileForRec(rec);
      if (rec.syncStatus === 'cloud_only' && !matchedFile) {
        await deleteRecording(rec.id);
        deletedIdsSet.add(rec.id);
        removedOrphans += 1;
      } else {
        presentRecs.push(rec);
      }
    }

    const toExistingSlot = (
      rec: Recording,
      resolvedName?: string,
    ): ExistingChapterSlot & { rec: Recording } => {
      const driveFile = findDriveFileForRec(rec);
      return {
        rec,
        id: rec.id,
        name: rec.name,
        orderIndex: rec.orderIndex,
        syncStatus: rec.syncStatus,
        durationMs: rec.durationMs,
        peaksLength: rec.peaks.length,
        fileSizeBytes: rec.fileSizeBytes || Number(driveFile?.size) || 0,
        driveFileId: rec.driveFileId ?? driveFile?.id,
        driveFileName: rec.driveFileName ?? driveFile?.name,
        md5Checksum: driveFile?.md5Checksum,
        resolvedName,
      };
    };

    // Step 2 (Pass A): Fast pre-dedupe via unified dedupeExistingChapters (avoids Range
    // reads on exact MD5 cloud_only duplicates), then probe generic-named chapters and
    // run final dedupe so title+size duplicates are caught even without md5Checksum.
    const preDedupe = dedupeExistingChapters(
      presentRecs.map((r) => toExistingSlot(r)),
    );
    const resolvedExistingMeta = new Map<string, ResolvedImportedChapterMeta>();

    for (const slot of preDedupe.kept) {
      const rec = slot.rec;
      const driveFile = findDriveFileForRec(rec);
      const shouldProbeExisting =
        isGenericRecorderTitle(rec.name) &&
        (rec.syncStatus === 'cloud_only' ||
          !/^\d{2,}\s*-\s*/.test(rec.driveFileName || ''));
      if (!shouldProbeExisting) continue;

      const fileName = rec.driveFileName || `${rec.name}.${rec.extension}`;
      const derivedTitle = deriveChapterNameFromFileName(
        fileName,
        rec.orderIndex,
      );
      let resolved: ResolvedImportedChapterMeta | undefined;
      if (rec.syncStatus !== 'cloud_only') {
        const localBlob = await getRecordingBlob(rec.id);
        if (localBlob) {
          const embedded = await extractAudioMetadataFromBlob(
            localBlob,
            rec.extension,
          );
          resolved = resolveImportedChapterMetadata(
            fileName,
            derivedTitle,
            embedded,
            rec.orderIndex,
          );
        }
      } else if (driveFile && slot.fileSizeBytes > 0) {
        resolved = await probeDriveAudioMetadata(
          client,
          driveFile.id,
          slot.fileSizeBytes,
          driveFile.name,
          derivedTitle,
          rec.extension,
          rec.orderIndex,
        );
      }

      if (
        resolved &&
        (resolved.titleSource === 'embedded_description' ||
          resolved.titleSource === 'embedded_title') &&
        !isGenericRecorderTitle(resolved.suggestedName)
      ) {
        resolvedExistingMeta.set(rec.id, resolved);
      }
    }

    const postDedupe = dedupeExistingChapters(
      presentRecs.map((r) =>
        toExistingSlot(r, resolvedExistingMeta.get(r.id)?.suggestedName),
      ),
    );

    let removedDuplicates = 0;
    for (const dupId of postDedupe.dropIds) {
      await deleteRecording(dupId);
      deletedIdsSet.add(dupId);
      removedDuplicates += 1;
    }

    const survivingSlots: ExistingChapterSlot[] = [];
    const recById = new Map<string, Recording>();
    const dirtyIds = new Set<string>();
    const repositionSlots: TrackedChapterSlot[] = [];
    let updatedMetadata = 0;

    for (const slot of postDedupe.kept) {
      const rec = slot.rec;
      const resolved = resolvedExistingMeta.get(rec.id);
      let nextRec = rec;
      if (resolved) {
        nextRec = {
          ...rec,
          name: resolved.suggestedName,
          notes: rec.notes || resolved.suggestedNotes,
          recordedBy: rec.recordedBy || resolved.suggestedNarrator,
          updatedAt: Math.max(rec.updatedAt, now),
        };
        dirtyIds.add(nextRec.id);
        updatedMetadata += 1;
        if (
          typeof resolved.trackNumber === 'number' &&
          resolved.trackNumber >= 1
        ) {
          repositionSlots.push({
            id: nextRec.id,
            trackNumber: resolved.trackNumber,
          });
        }
      }
      recById.set(nextRec.id, nextRec);
      survivingSlots.push({
        ...slot,
        name: nextRec.name,
        resolvedName: resolved?.suggestedName,
      });
    }

    // Step 3 (Pass B): Discover untracked audio files in Drive, probe embedded metadata
    // via Range requests, and run the unified `planChapterIngestion` planner.
    const trackedIds = new Set(
      survivingSlots.map((r) => r.driveFileId).filter(Boolean),
    );
    const trackedNamesLower = new Set(
      survivingSlots
        .map((r) => (r.driveFileName || '').toLowerCase())
        .filter(Boolean),
    );

    const newAudioCandidates = files
      .filter((f) => {
        if (f.mimeType === FOLDER_MIME) return false;
        if (f.name === PROJECT_METADATA_FILENAME) return false;
        if (driveCoverFileId && f.id === driveCoverFileId) return false;
        if (trackedIds.has(f.id)) return false;
        if (trackedNamesLower.has(f.name.toLowerCase())) return false;
        const md5 = f.md5Checksum?.trim().toLowerCase() || '';
        if (md5 && postDedupe.trackedMd5s.has(md5)) return false;
        return detectImportedAudioFormat(f.name, f.mimeType) !== null;
      })
      .sort((a, b) =>
        a.name.localeCompare(b.name, undefined, {
          numeric: true,
          sensitivity: 'base',
        }),
      );

    const narratorAttribution =
      settings.defaultNarrator.trim() ||
      googleAuth.getState().userName?.trim() ||
      undefined;

    interface DriveIncomingCandidate extends IncomingChapterCandidate {
      file: DriveFileSummary;
      resolved: ResolvedImportedChapterMeta;
      mimeType: string;
      extension: AudioExtension;
    }

    const incomingCandidates: DriveIncomingCandidate[] = [];
    const seenBatchMd5s = new Set<string>(postDedupe.trackedMd5s);

    for (let idx = 0; idx < newAudioCandidates.length; idx += 1) {
      const file = newAudioCandidates[idx];
      const detected = detectImportedAudioFormat(file.name, file.mimeType);
      if (!detected) continue;

      const md5 = file.md5Checksum?.trim().toLowerCase() || '';
      if (md5 && seenBatchMd5s.has(md5)) continue;
      if (md5) seenBatchMd5s.add(md5);

      const fileSize = Number(file.size) || 0;
      const fallbackOrderIndex = survivingSlots.length + incomingCandidates.length;
      const derivedName = deriveChapterNameFromFileName(
        file.name,
        fallbackOrderIndex,
      );

      if (newAudioCandidates.length > 1) {
        onProgress?.({
          phase: 'pulling',
          message: `Inspecting audio metadata (${idx + 1}/${newAudioCandidates.length})…`,
          current: idx + 1,
          total: newAudioCandidates.length,
        });
      }

      const resolved = await probeDriveAudioMetadata(
        client,
        file.id,
        fileSize,
        file.name,
        derivedName,
        detected.extension,
        fallbackOrderIndex,
      );

      incomingCandidates.push({
        id: createId('rec'),
        name: resolved.suggestedName,
        trackNumber: resolved.trackNumber,
        fileSizeBytes: fileSize,
        md5Checksum: file.md5Checksum,
        driveFileId: file.id,
        driveFileName: file.name,
        hasLocalAudio: false,
        file,
        resolved,
        mimeType: detected.mimeType,
        extension: detected.extension,
      });
    }

    const plan = planChapterIngestion(survivingSlots, incomingCandidates, {
      respectTrackNumbers: true,
      deduplicateWithinBatchByMd5: true,
      existingRepositionSlots: repositionSlots,
    });

    let addedChapters = 0;
    for (const cand of plan.toAdd) {
      const parsedMod = cand.file.modifiedTime
        ? Date.parse(cand.file.modifiedTime)
        : NaN;
      const itemTs = now + addedChapters;
      const rec: Recording = {
        id: cand.id,
        projectId: freshProject.id,
        name: cand.resolved.suggestedName,
        notes: cand.resolved.suggestedNotes,
        recordedBy: cand.resolved.suggestedNarrator || narratorAttribution,
        orderIndex: survivingSlots.length + addedChapters,
        durationMs: 0,
        mimeType: cand.mimeType,
        extension: cand.extension,
        sampleRate: 0,
        channels: 1,
        deviceLabel: 'Google Drive',
        fileSizeBytes: cand.fileSizeBytes,
        peaks: [],
        driveFileId: cand.file.id,
        driveFileName: cand.file.name,
        syncStatus: 'cloud_only',
        createdAt: Number.isFinite(parsedMod) ? parsedMod : itemTs,
        updatedAt: itemTs,
      };
      recById.set(rec.id, rec);
      dirtyIds.add(rec.id);
      addedChapters += 1;
    }

    // Step 4: Persist final chapter order computed by the unified planner
    const finalRecs: Recording[] = [];
    for (let i = 0; i < plan.orderedIds.length; i += 1) {
      const existing = recById.get(plan.orderedIds[i]);
      if (!existing) continue;
      const orderChanged = existing.orderIndex !== i;
      const nextRec: Recording = orderChanged
        ? {
            ...existing,
            orderIndex: i,
            updatedAt: Math.max(existing.updatedAt, now + i),
          }
        : existing;
      if (orderChanged || dirtyIds.has(nextRec.id)) {
        await putRecording(nextRec);
      }
      finalRecs.push(nextRec);
    }

    const existingMetaFile = files.find(
      (f) => f.name === PROJECT_METADATA_FILENAME,
    );
    const metaFileId =
      existingMetaFile?.id ?? freshProject.driveMetadataFileId;
    const hasChanges =
      addedChapters > 0 ||
      removedOrphans > 0 ||
      removedDuplicates > 0 ||
      updatedMetadata > 0 ||
      updatedCover;
    const needsManifestWrite = hasChanges || !metaFileId;

    const nextDeletedIds = Array.from(deletedIdsSet);
    const hasPendingLocalUploads = finalRecs.some(
      (r) =>
        r.syncStatus === 'local_only' ||
        r.syncStatus === 'pending_upload' ||
        r.syncStatus === 'error',
    );

    let updatedProject: BookProject = {
      ...freshProject,
      driveFolderId: folderSummary.id,
      driveMetadataFileId: metaFileId,
      driveCoverFileId,
      hasCover,
      coverMimeType,
      coverUpdatedAt,
      accessRole: latestRole,
      deletedRecordingIds: nextDeletedIds.length ? nextDeletedIds : undefined,
      syncStatus: hasPendingLocalUploads ? 'pending_upload' : 'synced',
      syncError: undefined,
      updatedAt: hasChanges
        ? Math.max(freshProject.updatedAt, now + finalRecs.length)
        : freshProject.updatedAt,
    };

    if (needsManifestWrite) {
      const manifest = buildMetadataPayload(updatedProject, finalRecs);
      const uploadedMeta = await client.uploadJsonFile(
        PROJECT_METADATA_FILENAME,
        folderSummary.id,
        manifest,
        metaFileId,
      );
      updatedProject = {
        ...updatedProject,
        driveMetadataFileId: uploadedMeta.id,
      };
    }

    await putProject(updatedProject);

    recordSyncDebugEvent('sync', 'rescan_book_folder_complete', {
      projectId: updatedProject.id,
      folderId: folderSummary.id,
      scannedFiles: files.length,
      addedChapters,
      removedOrphans,
      removedDuplicates,
      updatedMetadata,
      updatedCover,
    });

    onProgress?.({
      phase: 'done',
      message:
        addedChapters > 0
          ? `Found ${addedChapters} new chapter${addedChapters === 1 ? '' : 's'} in Drive.`
          : updatedMetadata > 0 || removedDuplicates > 0
            ? 'Updated chapter metadata from Google Drive.'
            : 'Google Drive folder is up to date.',
    });

    return {
      rootFolderId: root.id,
      folderFound: true,
      addedChapters,
      removedOrphans,
      ...(removedDuplicates > 0 ? { removedDuplicates } : {}),
      ...(updatedMetadata > 0 ? { updatedMetadata } : {}),
      updatedCover,
    };
  });
}

export async function downloadCloudRecording(
  recordingId: string,
  clientOverride?: DriveClient,
): Promise<Blob> {
  const rec = await getRecording(recordingId);
  if (!rec) throw new Error('Recording not found.');
  const localBlob = await getRecordingBlob(recordingId);
  if (localBlob) return localBlob;

  if (!rec.driveFileId) {
    throw new Error('This recording is not linked to a Google Drive file.');
  }

  return withAuthorizedClient(clientOverride, async (client) => {
    const rawBlob = await client.downloadFileBlob(rec.driveFileId!);
    const prepared = await preparePlayableAudioBlob(rawBlob, rec);
    const blob = prepared.blob;
    await putRecordingBlob(recordingId, blob);

    let hydrated: Partial<Recording> = {};
    let didHydrateMetadata = false;
    if (rec.durationMs <= 0 || (rec.sampleRate <= 0 && rec.peaks.length === 0)) {
      try {
        const bytes = await blobToArrayBuffer(blob);
        const inspectFile = new File(
          [bytes],
          rec.driveFileName || `${rec.name}.${rec.extension}`,
          { type: blob.type || rec.mimeType },
        );
        const analysis = await inspectImportedAudioFile(inspectFile);
        const canHydrateTitle =
          (analysis.titleSource === 'embedded_description' ||
            analysis.titleSource === 'embedded_title') &&
          isGenericRecorderTitle(rec.name) &&
          analysis.suggestedName.trim().length > 0;
        hydrated = {
          ...(canHydrateTitle ? { name: analysis.suggestedName } : {}),
          ...(!rec.notes && analysis.suggestedNotes
            ? { notes: analysis.suggestedNotes }
            : {}),
          ...(!rec.recordedBy && analysis.suggestedNarrator
            ? { recordedBy: analysis.suggestedNarrator }
            : {}),
          durationMs: analysis.durationMs,
          sampleRate: analysis.sampleRate || rec.sampleRate,
          channels: analysis.channels,
          bitrateKbps: analysis.bitrateKbps ?? rec.bitrateKbps,
          bitDepth: analysis.bitDepth ?? rec.bitDepth,
          fileSizeBytes: blob.size || rec.fileSizeBytes,
          peaks: analysis.peaks.length > 0 ? analysis.peaks : rec.peaks,
        };
        didHydrateMetadata = Boolean(
          canHydrateTitle ||
            analysis.durationMs > 0 ||
            analysis.peaks.length > 0,
        );
      } catch {
        // Metadata hydration is best-effort; never block cloud playback
      }
    }

    await putRecording({
      ...rec,
      ...hydrated,
      fileSizeBytes: hydrated.fileSizeBytes ?? (blob.size || rec.fileSizeBytes),
      syncStatus: 'synced',
      syncError: undefined,
      updatedAt: didHydrateMetadata
        ? Math.max(rec.updatedAt + 1, Date.now())
        : rec.updatedAt,
    });
    return blob;
  });
}

export function listDriveFolderPermissions(
  folderId: string,
  clientOverride?: DriveClient,
): Promise<DriveCollaboratorPermission[]> {
  return withAuthorizedClient(clientOverride, (client) =>
    client.listPermissions(folderId),
  );
}

export function shareDriveFolderWithEmail(
  folderId: string,
  email: string,
  role: 'writer' | 'reader',
  emailMessage?: string,
  clientOverride?: DriveClient,
): Promise<DriveCollaboratorPermission> {
  return withAuthorizedClient(clientOverride, (client) =>
    client.shareWithEmail(folderId, email, role, emailMessage),
  );
}

export function setDriveFolderAnyoneLinkAccess(
  folderId: string,
  enabled: boolean,
  role: 'reader' | 'writer' = 'reader',
  clientOverride?: DriveClient,
): Promise<DriveCollaboratorPermission | null> {
  return withAuthorizedClient(clientOverride, (client) =>
    client.setAnyoneLinkAccess(folderId, enabled, role),
  );
}

export function removeDriveFolderPermission(
  folderId: string,
  permissionId: string,
  clientOverride?: DriveClient,
): Promise<void> {
  return withAuthorizedClient(clientOverride, (client) =>
    client.removePermission(folderId, permissionId),
  );
}

export function listDriveFolderAccessProposals(
  folderId: string,
  clientOverride?: DriveClient,
): Promise<DriveAccessProposal[]> {
  return withAuthorizedClient(clientOverride, (client) =>
    client.listAccessProposals(folderId),
  );
}

export function resolveDriveFolderAccessProposal(
  folderId: string,
  proposalId: string,
  options: {
    action: 'ACCEPT' | 'DENY';
    role?: 'reader' | 'writer';
    sendNotification?: boolean;
  },
  clientOverride?: DriveClient,
): Promise<void> {
  return withAuthorizedClient(clientOverride, (client) =>
    client.resolveAccessProposal(folderId, proposalId, options),
  );
}

async function withAuthorizedClient<T>(
  clientOverride: DriveClient | undefined,
  run: (client: DriveClient) => Promise<T>,
): Promise<T> {
  if (clientOverride) {
    try {
      return await run(clientOverride);
    } catch (err) {
      if (err instanceof DriveApiError && err.status === 401) {
        googleAuth.markExpired();
      }
      throw err;
    }
  }

  const token = await googleAuth.ensureValidAccessToken();
  if (!token) {
    throw new Error('Please connect Google Drive in Settings first.');
  }

  try {
    return await run(new DriveClient(token));
  } catch (err) {
    if (err instanceof DriveApiError && err.status === 401) {
      if (googleAuth.canRefreshSilently()) {
        const refreshed = await googleAuth.refreshAccessTokenSilently({
          force: true,
        });
        if (refreshed) {
          try {
            return await run(new DriveClient(refreshed));
          } catch (retryErr) {
            if (retryErr instanceof DriveApiError && retryErr.status === 401) {
              googleAuth.markExpired();
            }
            throw retryErr;
          }
        }
      }
      googleAuth.markExpired();
    }
    throw err;
  }
}
