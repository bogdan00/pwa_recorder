import type { SyncStatus } from '../types/models';

/**
 * Compile-time `never` exhaustiveness guard that stays crash-safe at runtime
 * if a sparse/legacy IndexedDB record omits or carries an unknown status.
 */
function assertNeverSyncStatus(_status: never, fallback: boolean): boolean {
  return fallback;
}

/**
 * Exhaustive classification of whether a chapter recording still needs syncing
 * to Google Drive. Includes stranded `'uploading'` records when idle so mobile
 * mid-upload suspensions never falsely appear as synced, and tolerates sparse
 * legacy records with `undefined` status as `'local_only'`.
 */
export function isRecordingPendingSync(
  status: SyncStatus | undefined,
  isSyncing: boolean,
): boolean {
  const resolved: SyncStatus = status ?? 'local_only';
  switch (resolved) {
    case 'local_only':
    case 'pending_upload':
    case 'error':
      return true;
    case 'uploading':
      return !isSyncing;
    case 'synced':
    case 'cloud_only':
      return false;
    default:
      return assertNeverSyncStatus(resolved, true);
  }
}

/**
 * Exhaustive classification of whether a book project itself still has pending
 * sync state (including stranded `'uploading'` projects when idle, and sparse
 * legacy records omitting `syncStatus`).
 */
export function isProjectPendingSync(
  status: SyncStatus | undefined,
  isSyncing: boolean,
): boolean {
  const resolved: SyncStatus = status ?? 'local_only';
  switch (resolved) {
    case 'local_only':
    case 'pending_upload':
    case 'error':
      return true;
    case 'uploading':
      return !isSyncing;
    case 'synced':
    case 'cloud_only':
      return false;
    default:
      return assertNeverSyncStatus(resolved, true);
  }
}

/**
 * Exhaustive check for showing the manual "Retry sync" action on a chapter card.
 */
export function canRetryRecordingSync(
  status: SyncStatus | undefined,
  isSyncing: boolean,
): boolean {
  return isRecordingPendingSync(status, isSyncing);
}

/**
 * Exhaustive check for whether the Drive sync engine should attempt upload /
 * adoption for a recording in this status.
 */
export function isUploadableSyncStatus(status: SyncStatus | undefined): boolean {
  const resolved: SyncStatus = status ?? 'local_only';
  switch (resolved) {
    case 'local_only':
    case 'pending_upload':
    case 'uploading':
    case 'error':
      return true;
    case 'synced':
    case 'cloud_only':
      return false;
    default:
      return assertNeverSyncStatus(resolved, true);
  }
}
