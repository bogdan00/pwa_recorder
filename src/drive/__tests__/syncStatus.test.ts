import { describe, expect, it } from 'vitest';
import type { SyncStatus } from '../../types/models';
import {
  canRetryRecordingSync,
  isProjectPendingSync,
  isRecordingPendingSync,
  isUploadableSyncStatus,
} from '../syncStatus';

const ALL_STATUSES: readonly SyncStatus[] = [
  'local_only',
  'pending_upload',
  'uploading',
  'synced',
  'cloud_only',
  'error',
];

describe('exhaustive SyncStatus classification helpers', () => {
  it('classifies every SyncStatus variant deterministically when idle vs actively syncing', () => {
    const pendingWhenIdle = ALL_STATUSES.filter((s) =>
      isRecordingPendingSync(s, false),
    );
    const pendingWhenActive = ALL_STATUSES.filter((s) =>
      isRecordingPendingSync(s, true),
    );

    // Stranded 'uploading' MUST count as pending when idle (never falsely "Synced")
    expect(pendingWhenIdle).toEqual([
      'local_only',
      'pending_upload',
      'uploading',
      'error',
    ]);
    // While actively uploading, 'uploading' is in-progress rather than stuck/retryable
    expect(pendingWhenActive).toEqual(['local_only', 'pending_upload', 'error']);

    for (const status of ALL_STATUSES) {
      expect(isProjectPendingSync(status, false)).toBe(
        isRecordingPendingSync(status, false),
      );
      expect(isProjectPendingSync(status, true)).toBe(
        isRecordingPendingSync(status, true),
      );
      expect(canRetryRecordingSync(status, false)).toBe(
        isRecordingPendingSync(status, false),
      );
      expect(canRetryRecordingSync(status, true)).toBe(
        isRecordingPendingSync(status, true),
      );
    }

    expect(ALL_STATUSES.filter(isUploadableSyncStatus)).toEqual([
      'local_only',
      'pending_upload',
      'uploading',
      'error',
    ]);

    // Sparse/legacy IndexedDB rows omitting syncStatus must never throw on render
    expect(isProjectPendingSync(undefined, false)).toBe(true);
    expect(isRecordingPendingSync(undefined, false)).toBe(true);
    expect(canRetryRecordingSync(undefined, false)).toBe(true);
    expect(isUploadableSyncStatus(undefined)).toBe(true);
  });
});
