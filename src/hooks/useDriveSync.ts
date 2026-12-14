import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppSettings, SharedBookLink } from '../types/models';
import {
  deleteProject,
  getProject,
  listProjects,
  putProject,
} from '../storage/db';
import { recordSyncDebugEvent } from '../drive/debugLog';
import { DriveApiError, DriveClient } from '../drive/driveClient';
import { googleAuth, type GoogleAuthState } from '../drive/googleAuth';
import { pickSharedDriveFolder } from '../drive/googlePicker';
import {
  type JoinShareInvite,
  parseJoinInviteInput,
} from '../drive/shareUtils';
import {
  createInitialSyncCoordinatorState,
  reduceSyncCoordinator,
  type SyncCoordinatorState,
  type SyncJob,
  type SyncRequestSource,
} from '../drive/syncCoordinator';
import {
  importSharedBookIntoLibrary,
  inspectSharedDriveFolder,
  isUnsharedPersonalBook,
  rescanBookDriveFolder,
  shareLocalBooksIntoSharedLibrary,
  syncAllWithDrive,
  syncMergedBookWithDrive,
  syncSingleProjectWithDrive,
  trashDriveFolder,
} from '../drive/syncService';

export type JoinBookMode = 'import' | 'link';
export type SyncRouteView = 'library' | 'book' | 'record' | 'compare' | 'mic-compare';

const FULL_AUTO_SYNC_COOLDOWN_MS = 20_000;
const BOOK_AUTO_SYNC_COOLDOWN_MS = 15_000;
export const OPEN_BOOK_POLL_INTERVAL_MS = 45_000;
/** Pause periodic open-book Drive polling after 3 minutes of no user interaction. */
export const OPEN_BOOK_IDLE_PAUSE_MS = 3 * 60 * 1000;

export interface UseDriveSyncOptions {
  settingsRef: React.MutableRefObject<AppSettings>;
  googleClientId: string;
  activeRouteView?: SyncRouteView;
  activeBookId?: string | null;
  onUpdateSettings: (next: AppSettings) => void;
  reloadData: () => Promise<void>;
  onChaptersChanged?: (projectId?: string) => Promise<void> | void;
  onProjectRedirected?: (fromProjectId: string, intoProjectId: string) => void;
  showToast: (message: string, actionLabel?: string, onAction?: () => void) => void;
  onOpenSettings: () => void;
  onCloseSettings: () => void;
  onSetPendingJoinInvite: (invite: JoinShareInvite | null) => void;
  onClearJoinHash: () => void;
  onPromptShareExistingBooks?: (info: {
    folderName: string;
    unsharedCount: number;
    onConfirmShare: () => Promise<void>;
  }) => void;
}

export function canAutoSyncDrive(): boolean {
  return googleAuth.hasValidToken() || googleAuth.canRefreshSilently();
}

export function needsReconnectToDrive(): boolean {
  return !canAutoSyncDrive() && googleAuth.getState().wasConnected;
}

export function useDriveSync({
  settingsRef,
  googleClientId,
  activeRouteView = 'library',
  activeBookId = null,
  onUpdateSettings,
  reloadData,
  onChaptersChanged,
  onProjectRedirected,
  showToast,
  onOpenSettings,
  onCloseSettings,
  onSetPendingJoinInvite,
  onClearJoinHash,
  onPromptShareExistingBooks,
}: UseDriveSyncOptions) {
  const [authState, setAuthState] = useState<GoogleAuthState>(() =>
    googleAuth.getState(),
  );
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncStatusMessage, setSyncStatusMessage] = useState<string | null>(
    null,
  );
  const [isJoiningShare, setIsJoiningShare] = useState(false);

  const coordinatorRef = useRef<SyncCoordinatorState>(
    createInitialSyncCoordinatorState(activeRouteView === 'record'),
  );
  const activeLoopPromiseRef = useRef<Promise<void> | null>(null);
  const manualDriveOpPromiseRef = useRef<Promise<void> | null>(null);
  const activeDriveOpsRef = useRef(0);
  const lastFullSyncAtRef = useRef(0);
  const lastBookSyncAtRef = useRef<Map<string, number>>(new Map());
  const bootAutoSyncTriggeredRef = useRef(false);

  const beginDriveOp = useCallback(() => {
    activeDriveOpsRef.current += 1;
    setIsSyncing(true);
  }, []);

  const endDriveOp = useCallback(() => {
    activeDriveOpsRef.current = Math.max(0, activeDriveOpsRef.current - 1);
    if (activeDriveOpsRef.current === 0) {
      setIsSyncing(false);
    }
  }, []);

  const runSerializedManualDriveOp = useCallback(
    async (fn: () => Promise<void>): Promise<void> => {
      // Wait for any active coordinator sync loop or prior manual Drive op to settle
      // so Drive folder writes never overlap concurrently.
      while (activeLoopPromiseRef.current || manualDriveOpPromiseRef.current) {
        const blocker = manualDriveOpPromiseRef.current ?? activeLoopPromiseRef.current;
        if (!blocker) break;
        await blocker.catch(() => {});
      }

      let release!: () => void;
      const opGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      manualDriveOpPromiseRef.current = opGate;
      beginDriveOp();
      try {
        await fn();
      } finally {
        if (manualDriveOpPromiseRef.current === opGate) {
          manualDriveOpPromiseRef.current = null;
        }
        endDriveOp();
        release();
      }
    },
    [beginDriveOp, endDriveOp],
  );

  const activeRouteViewRef = useRef<SyncRouteView>(activeRouteView);
  activeRouteViewRef.current = activeRouteView;
  const activeBookIdRef = useRef<string | null>(activeBookId);
  activeBookIdRef.current = activeBookId;
  const onChaptersChangedRef = useRef(onChaptersChanged);
  onChaptersChangedRef.current = onChaptersChanged;
  const onProjectRedirectedRef = useRef(onProjectRedirected);
  onProjectRedirectedRef.current = onProjectRedirected;

  useEffect(() => {
    const actionType =
      activeRouteView === 'record' ? 'enter_studio' : 'leave_studio';
    const next = reduceSyncCoordinator(coordinatorRef.current, {
      type: actionType,
    });
    coordinatorRef.current = next.state;
  }, [activeRouteView]);

  useEffect(() => {
    googleAuth.configure(googleClientId);
    return googleAuth.subscribe(setAuthState);
  }, [googleClientId]);

  const notifyDataChanged = useCallback(
    async (projectId?: string) => {
      await reloadData();
      await onChaptersChangedRef.current?.(projectId);
    },
    [reloadData],
  );

  const executeSyncJob = useCallback(
    async (job: SyncJob) => {
      if (manualDriveOpPromiseRef.current) {
        await manualDriveOpPromiseRef.current.catch(() => {});
      }
      if (!canAutoSyncDrive()) return;
      const activeSettings = job.overrideSettings ?? settingsRef.current;

      if (job.kind === 'all') {
        setSyncStatusMessage('Syncing with Google Drive…');
        try {
          const result = await syncAllWithDrive(
            activeSettings,
            (u) => setSyncStatusMessage(u.message),
            undefined,
            notifyDataChanged,
          );
          const now = Date.now();
          lastFullSyncAtRef.current = now;
          if (
            result.rootFolderId !== activeSettings.driveRootFolderId ||
            result.rootAccessRole !== activeSettings.driveAccessRole
          ) {
            onUpdateSettings({
              ...activeSettings,
              driveRootFolderId: result.rootFolderId,
              driveAccessRole: result.rootAccessRole,
            });
          }
          if (!job.silent) {
            if (result.errors.length > 0) {
              showToast(`Synced with ${result.errors.length} error(s)`);
            } else {
              showToast(
                result.pushedRecordings > 0 || result.pulledProjects > 0
                  ? `Drive synced (${result.pushedRecordings} uploaded, ${result.pulledProjects} pulled)`
                  : 'Google Drive is up to date',
              );
            }
          }
        } catch (err) {
          const msg =
            err instanceof Error ? err.message : 'Google Drive sync failed';
          setSyncStatusMessage(msg);
          if (!job.silent) showToast(msg);
        } finally {
          await notifyDataChanged();
        }
        return;
      }

      if (job.kind === 'merged' && job.projectId) {
        setSyncStatusMessage('Syncing merged book to Google Drive…');
        try {
          const res = await syncMergedBookWithDrive(
            job.projectId,
            activeSettings,
            (u) => setSyncStatusMessage(u.message),
            undefined,
            notifyDataChanged,
          );
          lastBookSyncAtRef.current.set(job.projectId, Date.now());
          if (res.rootFolderId !== activeSettings.driveRootFolderId) {
            onUpdateSettings({
              ...activeSettings,
              driveRootFolderId: res.rootFolderId,
            });
          }
          if (!job.silent) {
            showToast('Merged book synced to Google Drive');
          }
        } catch (err) {
          const msg =
            err instanceof Error ? err.message : 'Could not sync merged book';
          setSyncStatusMessage(msg);
          if (!job.silent) showToast(msg);
        } finally {
          await notifyDataChanged(job.projectId);
        }
        return;
      }

      if (job.kind === 'project' && job.projectId) {
        setSyncStatusMessage('Syncing book to Google Drive…');
        let effectiveProjectId = job.projectId;
        try {
          const res = await syncSingleProjectWithDrive(
            job.projectId,
            activeSettings,
            (u) => setSyncStatusMessage(u.message),
            undefined,
            notifyDataChanged,
          );
          effectiveProjectId = res.resolvedProjectId ?? job.projectId;
          const now = Date.now();
          lastBookSyncAtRef.current.set(job.projectId, now);
          lastBookSyncAtRef.current.set(effectiveProjectId, now);
          if (res.rootFolderId !== activeSettings.driveRootFolderId) {
            onUpdateSettings({
              ...activeSettings,
              driveRootFolderId: res.rootFolderId,
            });
          }
          if (res.resolvedProjectId && res.resolvedProjectId !== job.projectId) {
            onProjectRedirectedRef.current?.(job.projectId, res.resolvedProjectId);
          }
          if (!job.silent) {
            const pulledChapters = res.pulledChapters ?? 0;
            if (res.sourceUnavailable) {
              showToast('Original source is unavailable — your copy stays safe');
            } else if (res.mirroredChapters && res.mirroredChapters > 0) {
              showToast(
                `Mirrored ${res.mirroredChapters} new ${res.mirroredChapters === 1 ? 'chapter' : 'chapters'}`,
              );
            } else if (res.mirroredChapters === 0) {
              showToast('Imported book is up to date');
            } else if (res.pushedRecordings > 0 && pulledChapters > 0) {
              showToast(
                `Book synced (${res.pushedRecordings} uploaded, ${pulledChapters} pulled)`,
              );
            } else if (pulledChapters > 0) {
              showToast(
                `Pulled ${pulledChapters} new ${pulledChapters === 1 ? 'chapter' : 'chapters'} from Drive`,
              );
            } else if (res.pushedRecordings > 0) {
              showToast('Book synced to Google Drive');
            } else if (res.pulledUpdates) {
              showToast('Updated book from Google Drive');
            } else {
              showToast('Book is up to date');
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Drive sync failed';
          setSyncStatusMessage(msg);
          if (!job.silent) showToast(msg);
        } finally {
          await notifyDataChanged(effectiveProjectId);
        }
      }
    },
    [notifyDataChanged, onUpdateSettings, settingsRef, showToast],
  );

  const runSyncLoop = useCallback(
    async (initialJob: SyncJob): Promise<void> => {
      beginDriveOp();
      try {
        let currentJob: SyncJob | null = initialJob;
        while (currentJob) {
          await executeSyncJob(currentJob);
          const next = reduceSyncCoordinator(coordinatorRef.current, {
            type: 'complete_active',
          });
          coordinatorRef.current = next.state;
          currentJob = next.startJob;
        }
      } finally {
        activeLoopPromiseRef.current = null;
        endDriveOp();
      }
    },
    [beginDriveOp, endDriveOp, executeSyncJob],
  );

  const enqueueSyncJob = useCallback(
    (job: SyncJob): Promise<void> => {
      const transition = reduceSyncCoordinator(coordinatorRef.current, {
        type: 'request',
        job,
      });
      coordinatorRef.current = transition.state;
      if (transition.startJob) {
        const loopPromise = runSyncLoop(transition.startJob);
        activeLoopPromiseRef.current = loopPromise;
        return loopPromise;
      }
      return activeLoopPromiseRef.current ?? Promise.resolve();
    },
    [runSyncLoop],
  );

  const handleSyncAll = useCallback(
    async (
      overrideSettings?: AppSettings,
      options?: { silent?: boolean; source?: SyncRequestSource },
    ) => {
      const silent = options?.silent ?? false;
      const source: SyncRequestSource = options?.source ?? (silent ? 'auto' : 'user');
      if (!canAutoSyncDrive()) {
        if (!silent) {
          onOpenSettings();
          showToast('Connect Google Drive in Settings to sync');
        }
        return;
      }
      bootAutoSyncTriggeredRef.current = true;
      await enqueueSyncJob({
        kind: 'all',
        silent,
        source,
        overrideSettings,
      });
    },
    [enqueueSyncJob, onOpenSettings, showToast],
  );

  const handleSharePersonalBooksToLibrary = useCallback(
    async (overrideSettings?: AppSettings) => {
      if (!canAutoSyncDrive()) {
        onOpenSettings();
        showToast('Connect Google Drive in Settings first');
        return;
      }
      const activeSettings = overrideSettings ?? settingsRef.current;
      if (
        activeSettings.driveLibraryMode !== 'shared' ||
        activeSettings.driveAccessRole === 'reader'
      ) {
        return;
      }

      await runSerializedManualDriveOp(async () => {
        const all = await listProjects();
        const eligible = all.filter(isUnsharedPersonalBook);
        if (eligible.length === 0) {
          showToast('All your books are already in the shared library');
          return;
        }

        setSyncStatusMessage(
          `Sharing ${eligible.length} personal ${eligible.length === 1 ? 'book' : 'books'}…`,
        );
        try {
          const res = await shareLocalBooksIntoSharedLibrary(
            eligible.map((p) => p.id),
            activeSettings,
            { onProgress: (u) => setSyncStatusMessage(u.message) },
          );
          if (res.errors.length > 0) {
            showToast(
              `Shared ${res.sharedProjects} book(s) with ${res.errors.length} error(s)`,
            );
          } else if (res.sharedProjects > 0) {
            showToast(
              `Shared ${res.sharedProjects} ${res.sharedProjects === 1 ? 'book' : 'books'} into "${activeSettings.driveSharedFolderName || 'Shared Library'}"`,
            );
          }
        } catch (err) {
          const msg =
            err instanceof Error ? err.message : 'Could not share personal books';
          setSyncStatusMessage(msg);
          showToast(msg);
        } finally {
          await notifyDataChanged();
        }
      });
    },
    [notifyDataChanged, onOpenSettings, runSerializedManualDriveOp, settingsRef, showToast],
  );

  const handleSyncProject = useCallback(
    async (
      projectId: string,
      silent = false,
      source: SyncRequestSource = silent ? 'mutation' : 'user',
    ) => {
      if (!canAutoSyncDrive()) return;
      await enqueueSyncJob({
        kind: 'project',
        projectId,
        silent,
        source,
      });
    },
    [enqueueSyncJob],
  );

  // Automatic silent background sync on app launch / auth ready (ADR-05 Invariant #10)
  useEffect(() => {
    if (authState.status === 'disconnected' || authState.status === 'unconfigured') {
      bootAutoSyncTriggeredRef.current = false;
      return;
    }
    if (
      authState.status !== 'connected' ||
      authState.isRefreshing ||
      bootAutoSyncTriggeredRef.current ||
      activeRouteView === 'record'
    ) {
      return;
    }
    bootAutoSyncTriggeredRef.current = true;
    if (activeRouteView === 'book' && activeBookId) {
      void enqueueSyncJob({
        kind: 'project',
        projectId: activeBookId,
        silent: true,
        source: 'auto',
      });
    } else {
      void enqueueSyncJob({
        kind: 'all',
        silent: true,
        source: 'auto',
      });
    }
  }, [
    activeBookId,
    activeRouteView,
    authState.isRefreshing,
    authState.status,
    enqueueSyncJob,
  ]);

  // Automatic silent pull when opening a book (respects cooldown after recent sync)
  useEffect(() => {
    if (
      activeRouteView !== 'book' ||
      !activeBookId ||
      !canAutoSyncDrive() ||
      authState.isRefreshing
    ) {
      return;
    }
    const lastSynced = Math.max(
      lastFullSyncAtRef.current,
      lastBookSyncAtRef.current.get(activeBookId) ?? 0,
    );
    if (Date.now() - lastSynced < BOOK_AUTO_SYNC_COOLDOWN_MS) {
      return;
    }
    void enqueueSyncJob({
      kind: 'project',
      projectId: activeBookId,
      silent: true,
      source: 'auto',
    });
  }, [
    activeBookId,
    activeRouteView,
    authState.hasPersistentRefresh,
    authState.isRefreshing,
    authState.status,
    enqueueSyncJob,
  ]);

  // Automatic silent sync on returning from background (`visibilitychange`) or
  // regaining network (`online`), plus periodic live check while viewing a book.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    let pendingOnlineSync = false;

    const triggerBackgroundSync = (bypassCooldown: boolean) => {
      if (activeRouteViewRef.current === 'record') return;
      if (!canAutoSyncDrive()) return;
      const now = Date.now();
      const view = activeRouteViewRef.current;
      const bookId = activeBookIdRef.current;

      if (view === 'book' && bookId) {
        const lastSynced = Math.max(
          lastFullSyncAtRef.current,
          lastBookSyncAtRef.current.get(bookId) ?? 0,
        );
        if (!bypassCooldown && now - lastSynced < BOOK_AUTO_SYNC_COOLDOWN_MS) {
          return;
        }
        void enqueueSyncJob({
          kind: 'project',
          projectId: bookId,
          silent: true,
          source: 'auto',
        });
      } else {
        if (
          !bypassCooldown &&
          now - lastFullSyncAtRef.current < FULL_AUTO_SYNC_COOLDOWN_MS
        ) {
          return;
        }
        void enqueueSyncJob({
          kind: 'all',
          silent: true,
          source: 'auto',
        });
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        const shouldBypass = pendingOnlineSync;
        pendingOnlineSync = false;
        triggerBackgroundSync(shouldBypass);
      }
    };
    const onOnline = () => {
      // Never wake a hidden PWA for background Drive sync; flush on next foreground return.
      if (document.visibilityState === 'hidden') {
        pendingOnlineSync = true;
        return;
      }
      pendingOnlineSync = false;
      triggerBackgroundSync(true);
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('online', onOnline);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('online', onOnline);
    };
  }, [enqueueSyncJob]);

  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      typeof document === 'undefined' ||
      activeRouteView !== 'book' ||
      !activeBookId ||
      !canAutoSyncDrive()
    ) {
      return;
    }

    let timer: number | null = null;
    let lastActivityAt = Date.now();
    let pausedForIdle = false;

    const stopPoll = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };

    const startPoll = () => {
      if (timer !== null || document.visibilityState !== 'visible') return;
      timer = window.setInterval(() => {
        if (
          document.visibilityState !== 'visible' ||
          activeRouteViewRef.current !== 'book' ||
          !canAutoSyncDrive()
        ) {
          stopPoll();
          return;
        }
        if (Date.now() - lastActivityAt >= OPEN_BOOK_IDLE_PAUSE_MS) {
          pausedForIdle = true;
          stopPoll();
          return;
        }
        const bookId = activeBookIdRef.current;
        if (!bookId) return;
        void enqueueSyncJob({
          kind: 'project',
          projectId: bookId,
          silent: true,
          source: 'auto',
        });
      }, OPEN_BOOK_POLL_INTERVAL_MS);
    };

    const onUserActivity = () => {
      const now = Date.now();
      lastActivityAt = now;
      if (pausedForIdle && document.visibilityState === 'visible') {
        pausedForIdle = false;
        startPoll();
        const bookId = activeBookIdRef.current;
        if (bookId && activeRouteViewRef.current === 'book' && canAutoSyncDrive()) {
          const lastSynced = Math.max(
            lastFullSyncAtRef.current,
            lastBookSyncAtRef.current.get(bookId) ?? 0,
          );
          if (now - lastSynced >= BOOK_AUTO_SYNC_COOLDOWN_MS) {
            void enqueueSyncJob({
              kind: 'project',
              projectId: bookId,
              silent: true,
              source: 'auto',
            });
          }
        }
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        stopPoll();
      } else if (document.visibilityState === 'visible') {
        lastActivityAt = Date.now();
        pausedForIdle = false;
        startPoll();
      }
    };

    if (document.visibilityState === 'visible') {
      startPoll();
    }

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pointerdown', onUserActivity, { passive: true });
    window.addEventListener('keydown', onUserActivity, { passive: true });
    window.addEventListener('touchstart', onUserActivity, { passive: true });
    window.addEventListener('scroll', onUserActivity, { passive: true });

    return () => {
      stopPoll();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pointerdown', onUserActivity);
      window.removeEventListener('keydown', onUserActivity);
      window.removeEventListener('touchstart', onUserActivity);
      window.removeEventListener('scroll', onUserActivity);
    };
  }, [
    activeBookId,
    activeRouteView,
    authState.hasPersistentRefresh,
    authState.status,
    enqueueSyncJob,
  ]);

  // Must invoke googleAuth.requestSignIn() synchronously inside button click for iOS PWA
  const handleConnectDrive = useCallback(
    (options?: {
      skipAutoSync?: boolean;
      onConnected?: () => Promise<void> | void;
    }) => {
      bootAutoSyncTriggeredRef.current = true;
      void googleAuth
        .requestSignIn()
        .then(async (token) => {
          try {
            const client = new DriveClient(token);
            const info = await client.getUserInfo();
            googleAuth.setUserProfile(info.email, info.displayName);
          } catch {
            // Optional user profile fetch
          }
          showToast('Connected to Google Drive');
          if (options?.onConnected) {
            await options.onConnected();
          } else if (!options?.skipAutoSync) {
            await handleSyncAll();
          }
        })
        .catch((err) => {
          showToast(err instanceof Error ? err.message : 'Sign-in cancelled');
        });
    },
    [handleSyncAll, showToast],
  );

  const handleSyncOrReconnectAll = useCallback(() => {
    if (needsReconnectToDrive()) {
      handleConnectDrive();
      return;
    }
    void handleSyncAll();
  }, [handleConnectDrive, handleSyncAll]);

  const handleSyncOrReconnectProject = useCallback(
    (projectId: string) => {
      if (needsReconnectToDrive()) {
        handleConnectDrive({
          skipAutoSync: true,
          onConnected: () => handleSyncProject(projectId, false, 'user'),
        });
        return;
      }
      void handleSyncProject(projectId, false, 'user');
    },
    [handleConnectDrive, handleSyncProject],
  );

  const handleRescanBookDrive = useCallback(
    async (projectId: string, onAfterRescan?: () => Promise<void> | void) => {
      if (!canAutoSyncDrive()) return;
      await runSerializedManualDriveOp(async () => {
        const activeSettings = settingsRef.current;
        setSyncStatusMessage('Scanning book folder in Google Drive…');
        try {
          const res = await rescanBookDriveFolder(
            projectId,
            activeSettings,
            (u) => setSyncStatusMessage(u.message),
          );
          if (
            res.rootFolderId &&
            res.rootFolderId !== activeSettings.driveRootFolderId
          ) {
            onUpdateSettings({
              ...activeSettings,
              driveRootFolderId: res.rootFolderId,
            });
          }
          await notifyDataChanged(projectId);
          await onAfterRescan?.();

          if (res.skippedReadOnly) {
            showToast('This shared book is read-only');
          } else if (!res.folderFound) {
            showToast('No Drive folder found for this book yet — tap Sync first');
          } else {
            const parts: string[] = [];
            if (res.addedChapters > 0) {
              parts.push(
                `added ${res.addedChapters} ${res.addedChapters === 1 ? 'chapter' : 'chapters'}`,
              );
            }
            if ((res.updatedMetadata ?? 0) > 0) {
              const n = res.updatedMetadata!;
              parts.push(
                `updated ${n} chapter ${n === 1 ? 'title' : 'titles'}`,
              );
            }
            if ((res.removedDuplicates ?? 0) > 0) {
              const n = res.removedDuplicates!;
              parts.push(
                `removed ${n} ${n === 1 ? 'duplicate' : 'duplicates'}`,
              );
            }
            if (res.removedOrphans > 0) {
              parts.push(
                `removed ${res.removedOrphans} deleted ${res.removedOrphans === 1 ? 'entry' : 'entries'}`,
              );
            }
            if (res.updatedCover) {
              parts.push('updated cover');
            }
            if (parts.length > 0) {
              const summary = parts.join(', ');
              showToast(
                `Drive rescan: ${summary.charAt(0).toUpperCase()}${summary.slice(1)}`,
              );
            } else {
              showToast('Drive folder rescanned — no new audio files found');
            }
          }
        } catch (err) {
          const msg =
            err instanceof Error ? err.message : 'Drive folder rescan failed';
          setSyncStatusMessage(msg);
          showToast(msg);
        } finally {
          await notifyDataChanged(projectId);
        }
      });
    },
    [notifyDataChanged, onUpdateSettings, runSerializedManualDriveOp, settingsRef, showToast],
  );

  const handleRescanOrReconnectBookDrive = useCallback(
    (projectId: string, onAfterRescan?: () => Promise<void> | void) => {
      if (needsReconnectToDrive()) {
        handleConnectDrive({
          skipAutoSync: true,
          onConnected: () => handleRescanBookDrive(projectId, onAfterRescan),
        });
        return;
      }
      void handleRescanBookDrive(projectId, onAfterRescan);
    },
    [handleConnectDrive, handleRescanBookDrive],
  );

  const handleJoinFolder = useCallback(
    async (options: {
      folderId: string;
      name: string;
      scope: 'library' | 'book';
      role: 'writer' | 'reader';
      mode?: JoinBookMode;
      shareExistingBooks?: boolean;
    }): Promise<{
      ok: boolean;
      needsPicker?: boolean;
      error?: string;
      importedProjectId?: string;
    }> => {
      recordSyncDebugEvent('share', 'join_start', {
        folderId: options.folderId,
        name: options.name,
        requestedScope: options.scope,
        requestedRole: options.role,
        requestedMode: options.mode ?? 'default',
        shareExistingBooks: options.shareExistingBooks ?? 'unspecified',
      });
      if (!canAutoSyncDrive()) {
        recordSyncDebugEvent('share', 'join_blocked_not_connected', {});
        return { ok: false, error: 'Please connect Google Drive first.' };
      }

      setIsJoiningShare(true);
      let didAttemptLocalMutation = false;
      try {
        const info = await inspectSharedDriveFolder(options.folderId);
        const resolvedScope = info.scope || options.scope;
        const resolvedRole: 'writer' | 'reader' =
          info.accessRole === 'reader' ? 'reader' : 'writer';
        const resolvedName = info.name || options.name || 'Shared Audiobooks';

        recordSyncDebugEvent('share', 'join_inspected', {
          folderId: info.folderId,
          resolvedName,
          resolvedScope,
          resolvedRole,
          rawAccessRole: info.accessRole,
          requestedMode: options.mode ?? 'default',
        });

        const activeSettings = settingsRef.current;
        const canImportToActiveLibrary = !(
          activeSettings.driveLibraryMode === 'shared' &&
          activeSettings.driveAccessRole === 'reader'
        );

        if (
          resolvedScope === 'book' &&
          options.mode === 'import' &&
          canImportToActiveLibrary
        ) {
          didAttemptLocalMutation = true;
          const imported = await importSharedBookIntoLibrary(
            info.folderId,
            activeSettings,
            {
              onProgress: (u) => setSyncStatusMessage(u.message),
            },
          );
          if (imported.rootFolderId !== activeSettings.driveRootFolderId) {
            onUpdateSettings({
              ...activeSettings,
              driveRootFolderId: imported.rootFolderId,
            });
          }
          onSetPendingJoinInvite(null);
          onClearJoinHash();
          await notifyDataChanged(imported.projectId);
          didAttemptLocalMutation = false;
          recordSyncDebugEvent('share', 'join_import_success', {
            projectId: imported.projectId,
            title: imported.title,
            copiedChapters: imported.copiedChapters,
            alreadyExisted: imported.alreadyExisted,
          });
          showToast(
            imported.alreadyExisted
              ? `Updated "${imported.title}" from source`
              : `Imported "${imported.title}" into your library`,
          );
          return { ok: true, importedProjectId: imported.projectId };
        }

        let nextSettings: AppSettings;
        if (resolvedScope === 'book') {
          const existing = activeSettings.sharedBookFolders ?? [];
          const nextEntry: SharedBookLink = {
            folderId: info.folderId,
            title: resolvedName,
            role: resolvedRole,
            addedAt: Date.now(),
          };
          const filtered = existing.filter((b) => b.folderId !== info.folderId);
          nextSettings = {
            ...activeSettings,
            sharedBookFolders: [...filtered, nextEntry],
          };
        } else {
          nextSettings = {
            ...activeSettings,
            driveLibraryMode: 'shared',
            driveRootFolderId: info.folderId,
            driveSharedFolderName: resolvedName,
            driveAccessRole: info.accessRole,
            sharedLibraryBannerDismissed: false,
          };
        }

        onUpdateSettings(nextSettings);
        onSetPendingJoinInvite(null);
        onClearJoinHash();

        await handleSyncAll(nextSettings);

        let sharedExistingCount = 0;
        if (resolvedScope === 'library' && resolvedRole === 'writer') {
          const allLocal = await listProjects();
          const unsharedPersonal = allLocal.filter(isUnsharedPersonalBook);
          if (options.shareExistingBooks === true && unsharedPersonal.length > 0) {
            didAttemptLocalMutation = true;
            await runSerializedManualDriveOp(async () => {
              const shareRes = await shareLocalBooksIntoSharedLibrary(
                unsharedPersonal.map((p) => p.id),
                nextSettings,
                { onProgress: (u) => setSyncStatusMessage(u.message) },
              );
              sharedExistingCount = shareRes.sharedProjects;
              await notifyDataChanged();
              didAttemptLocalMutation = false;
            });
          } else if (
            options.shareExistingBooks === undefined &&
            unsharedPersonal.length > 0 &&
            onPromptShareExistingBooks
          ) {
            onPromptShareExistingBooks({
              folderName: resolvedName,
              unsharedCount: unsharedPersonal.length,
              onConfirmShare: () =>
                handleSharePersonalBooksToLibrary(nextSettings),
            });
          }
        }

        recordSyncDebugEvent('share', 'join_link_success', {
          folderId: info.folderId,
          resolvedScope,
          resolvedRole,
          sharedExistingCount,
        });
        showToast(
          resolvedScope === 'book'
            ? `Joined shared book "${resolvedName}"`
            : sharedExistingCount > 0
              ? `Connected to "${resolvedName}" & shared ${sharedExistingCount} existing ${sharedExistingCount === 1 ? 'book' : 'books'}`
              : `Connected to shared library "${resolvedName}"`,
        );
        return { ok: true };
      } catch (err) {
        if (err instanceof DriveApiError && (err.status === 404 || err.status === 403)) {
          recordSyncDebugEvent('share', 'join_needs_picker', {
            folderId: options.folderId,
            status: err.status,
            error: err.message,
          });
          return {
            ok: false,
            needsPicker: true,
            error:
              'Google Drive requires you to pick this shared folder once so StoryTape can access it safely.',
          };
        }
        const msg =
          err instanceof Error ? err.message : 'Could not link shared folder.';
        recordSyncDebugEvent('share', 'join_error', {
          folderId: options.folderId,
          error: msg,
        });
        showToast(msg);
        return { ok: false, error: msg };
      } finally {
        if (didAttemptLocalMutation) {
          await notifyDataChanged();
        }
        setIsJoiningShare(false);
      }
    },
    [
      handleSharePersonalBooksToLibrary,
      handleSyncAll,
      notifyDataChanged,
      onClearJoinHash,
      onPromptShareExistingBooks,
      onSetPendingJoinInvite,
      onUpdateSettings,
      runSerializedManualDriveOp,
      settingsRef,
      showToast,
    ],
  );

  const handleJoinSharedFolderFromSettings = useCallback(
    async (rawInput: string) => {
      const invite = parseJoinInviteInput(rawInput);
      if (!invite) {
        showToast('Paste a valid StoryTape invite link or Google Drive folder URL');
        return;
      }
      if (invite.clientId && !settingsRef.current.googleClientId.trim()) {
        onUpdateSettings({
          ...settingsRef.current,
          googleClientId: invite.clientId,
        });
      }
      if (!canAutoSyncDrive()) {
        onCloseSettings();
        onSetPendingJoinInvite(invite);
        return;
      }
      const res = await handleJoinFolder({ ...invite, mode: 'link' });
      if (!res.ok && res.needsPicker) {
        onCloseSettings();
        onSetPendingJoinInvite(invite);
      }
    },
    [
      handleJoinFolder,
      onCloseSettings,
      onSetPendingJoinInvite,
      onUpdateSettings,
      settingsRef,
      showToast,
    ],
  );

  const handlePickSharedFolder = useCallback(async () => {
    const token = await googleAuth.ensureValidAccessToken();
    if (!token) {
      showToast('Connect Google Drive first');
      return;
    }
    try {
      const picked = await pickSharedDriveFolder({
        accessToken: token,
        apiKey: settingsRef.current.googleApiKey,
        clientId: settingsRef.current.googleClientId,
        title: 'Select Shared StoryTape Folder',
      });
      if (!picked) return;
      await handleJoinFolder({
        folderId: picked.folderId,
        name: picked.name,
        scope: 'library',
        role: 'writer',
      });
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : 'Could not open Google Picker',
      );
    }
  }, [handleJoinFolder, settingsRef, showToast]);

  const handleSwitchToPersonalLibrary = useCallback(async () => {
    const nextSettings: AppSettings = {
      ...settingsRef.current,
      driveLibraryMode: 'personal',
      driveRootFolderId: undefined,
      driveSharedFolderName: undefined,
      driveAccessRole: 'owner',
      sharedLibraryBannerDismissed: false,
    };
    onUpdateSettings(nextSettings);
    showToast('Switched back to your personal Drive library');
    if (canAutoSyncDrive()) {
      await handleSyncAll(nextSettings);
    }
  }, [handleSyncAll, onUpdateSettings, settingsRef, showToast]);

  const handleUnlinkSharedBook = useCallback(
    (folderId: string) => {
      const nextLinks = (settingsRef.current.sharedBookFolders ?? []).filter(
        (b) => b.folderId !== folderId,
      );
      onUpdateSettings({
        ...settingsRef.current,
        sharedBookFolders: nextLinks,
      });
      showToast('Unlinked shared book from Drive sync');
    },
    [onUpdateSettings, settingsRef, showToast],
  );

  const handleDetachImportedBook = useCallback(
    async (projectId: string) => {
      const project = await getProject(projectId);
      if (!project || !project.importedFrom) return;
      const canAutoSync = canAutoSyncDrive();
      const hasLinkedDrive = canAutoSync || googleAuth.getState().wasConnected;
      await putProject({
        ...project,
        importedFrom: undefined,
        syncStatus: hasLinkedDrive ? 'pending_upload' : 'local_only',
        updatedAt: Date.now(),
      });
      await notifyDataChanged(projectId);
      showToast('Detached copy — you can now record and edit chapters');
      if (canAutoSync) {
        void handleSyncProject(projectId, true, 'mutation');
      }
    },
    [handleSyncProject, notifyDataChanged, showToast],
  );

  const handleRemoveImportedBook = useCallback(
    async (projectId: string, onAfterRemove?: () => void) => {
      const project = await getProject(projectId);
      await deleteProject(projectId);
      if (
        project?.driveFolderId &&
        project.accessRole !== 'reader' &&
        canAutoSyncDrive()
      ) {
        await trashDriveFolder(project.driveFolderId).catch(() => {});
      }
      await notifyDataChanged();
      onAfterRemove?.();
      showToast('Removed imported copy from library');
    },
    [notifyDataChanged, showToast],
  );

  const handleSyncMergedBook = useCallback(
    async (primaryProjectId: string, silent = true) => {
      if (!canAutoSyncDrive()) return;
      await enqueueSyncJob({
        kind: 'merged',
        projectId: primaryProjectId,
        silent,
        source: silent ? 'mutation' : 'user',
      });
    },
    [enqueueSyncJob],
  );

  return {
    authState,
    isSyncing,
    syncStatusMessage,
    isJoiningShare,
    handleSyncAll,
    handleSyncProject,
    handleSyncMergedBook,
    handleSyncOrReconnectAll,
    handleSyncOrReconnectProject,
    handleRescanBookDrive,
    handleRescanOrReconnectBookDrive,
    handleConnectDrive,
    handleJoinFolder,
    handleJoinSharedFolderFromSettings,
    handlePickSharedFolder,
    handleSharePersonalBooksToLibrary,
    handleSwitchToPersonalLibrary,
    handleUnlinkSharedBook,
    handleDetachImportedBook,
    handleRemoveImportedBook,
  };
}
