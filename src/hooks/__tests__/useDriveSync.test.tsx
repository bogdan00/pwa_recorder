import React, { useRef } from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDefaultSettings } from '../../storage/settings';
import type { AppSettings } from '../../types/models';
import { googleAuth, type GoogleAuthState } from '../../drive/googleAuth';
import * as syncService from '../../drive/syncService';
import {
  OPEN_BOOK_IDLE_PAUSE_MS,
  OPEN_BOOK_POLL_INTERVAL_MS,
  useDriveSync,
  type SyncRouteView,
} from '../useDriveSync';

type HookApi = ReturnType<typeof useDriveSync>;

interface HarnessProps {
  activeRouteView: SyncRouteView;
  activeBookId: string | null;
  reloadData: () => Promise<void>;
  onChaptersChanged: (projectId?: string) => Promise<void> | void;
  onProjectRedirected: (fromId: string, intoId: string) => void;
  showToast: (msg: string) => void;
  onReady: (api: HookApi) => void;
}

const Harness: React.FC<HarnessProps> = ({
  activeRouteView,
  activeBookId,
  reloadData,
  onChaptersChanged,
  onProjectRedirected,
  showToast,
  onReady,
}) => {
  const settingsRef = useRef<AppSettings>(getDefaultSettings());
  const api = useDriveSync({
    settingsRef,
    googleClientId: 'test-client-id',
    activeRouteView,
    activeBookId,
    onUpdateSettings: (next) => {
      settingsRef.current = next;
    },
    reloadData,
    onChaptersChanged,
    onProjectRedirected,
    showToast,
    onOpenSettings: vi.fn(),
    onCloseSettings: vi.fn(),
    onSetPendingJoinInvite: vi.fn(),
    onClearJoinHash: vi.fn(),
  });
  onReady(api);
  return null;
};

function makeConnectedAuthState(): GoogleAuthState {
  return {
    status: 'connected',
    accessToken: 'token-123',
    expiresAt: Date.now() + 3600_000,
    grantedScope: 'https://www.googleapis.com/auth/drive',
    needsScopeUpgrade: false,
    userEmail: 'parent@example.com',
    userName: 'Story Parent',
    wasConnected: true,
    hasPersistentRefresh: true,
    isRefreshing: false,
    gisLoaded: true,
    lastError: null,
  };
}

describe('useDriveSync coordinator, live updates & Studio non-interference', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    const connected = makeConnectedAuthState();
    vi.spyOn(googleAuth, 'configure').mockImplementation(() => {});
    vi.spyOn(googleAuth, 'getState').mockReturnValue(connected);
    vi.spyOn(googleAuth, 'hasValidToken').mockReturnValue(true);
    vi.spyOn(googleAuth, 'canRefreshSilently').mockReturnValue(true);
    vi.spyOn(googleAuth, 'subscribe').mockImplementation((listener) => {
      listener(connected);
      return () => {};
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reloads library data and refreshes player chapters live on progressive pull even when upload later throws, and redirects merged books', async () => {
    const reloadData = vi.fn().mockResolvedValue(undefined);
    const onChaptersChanged = vi.fn().mockResolvedValue(undefined);
    const onProjectRedirected = vi.fn();
    const showToast = vi.fn();

    vi.spyOn(syncService, 'syncAllWithDrive').mockResolvedValue({
      rootFolderId: 'root-1',
      rootAccessRole: 'owner',
      pushedProjects: 0,
      pushedRecordings: 0,
      pulledProjects: 0,
      errors: [],
    });

    const syncSingleSpy = vi
      .spyOn(syncService, 'syncSingleProjectWithDrive')
      .mockImplementationOnce(async (projectId, _s, _p, _c, onDataChanged) => {
        // Simulate progressive pull delivering Claudia's new chapter BEFORE upload fails!
        await onDataChanged?.(projectId);
        throw new Error('Failed to fetch');
      })
      .mockImplementationOnce(async (_projectId) => ({
        rootFolderId: 'root-1',
        pushedRecordings: 0,
        pulledUpdates: true,
        pulledChapters: 1,
        resolvedProjectId: 'book-canonical',
      }));

    let api!: HookApi;
    render(
      React.createElement(Harness, {
        activeRouteView: 'library',
        activeBookId: null,
        reloadData,
        onChaptersChanged,
        onProjectRedirected,
        showToast,
        onReady: (a) => {
          api = a;
        },
      }),
    );

    // Wait for initial boot auto-sync on library mount to settle
    await waitFor(() => expect(syncService.syncAllWithDrive).toHaveBeenCalledTimes(1));
    reloadData.mockClear();
    onChaptersChanged.mockClear();

    // 1. Partial error: progressive onDataChanged AND finally reload BOTH run
    await act(async () => {
      await api.handleSyncProject('book-erus', false, 'user');
    });

    expect(syncSingleSpy).toHaveBeenCalledTimes(1);
    expect(reloadData).toHaveBeenCalledTimes(2);
    expect(onChaptersChanged).toHaveBeenCalledWith('book-erus');
    expect(showToast).toHaveBeenCalledWith('Failed to fetch');

    // 2. Merged book redirect + informative pulled-chapters toast
    await act(async () => {
      await api.handleSyncProject('book-duplicate', false, 'user');
    });
    expect(onProjectRedirected).toHaveBeenCalledWith('book-duplicate', 'book-canonical');
    expect(showToast).toHaveBeenCalledWith('Pulled 1 new chapter from Drive');
  });

  it('serializes overlapping book mutations and escalates distinct queued books to syncAllWithDrive without dropping either write', async () => {
    const reloadData = vi.fn().mockResolvedValue(undefined);
    const onChaptersChanged = vi.fn().mockResolvedValue(undefined);
    const onProjectRedirected = vi.fn();
    const showToast = vi.fn();

    let releaseFirstSync!: () => void;
    let activeSyncs = 0;
    let peakActiveSyncs = 0;

    const syncAllSpy = vi
      .spyOn(syncService, 'syncAllWithDrive')
      .mockImplementation(async () => {
        activeSyncs += 1;
        peakActiveSyncs = Math.max(peakActiveSyncs, activeSyncs);
        activeSyncs -= 1;
        return {
          rootFolderId: 'root-1',
          rootAccessRole: 'owner',
          pushedProjects: 2,
          pushedRecordings: 2,
          pulledProjects: 0,
          errors: [],
        };
      });

    const syncSingleSpy = vi
      .spyOn(syncService, 'syncSingleProjectWithDrive')
      .mockImplementation(async () => {
        activeSyncs += 1;
        peakActiveSyncs = Math.max(peakActiveSyncs, activeSyncs);
        await new Promise<void>((resolve) => {
          releaseFirstSync = resolve;
        });
        activeSyncs -= 1;
        return {
          rootFolderId: 'root-1',
          pushedRecordings: 1,
          pulledUpdates: false,
          pulledChapters: 0,
        };
      });

    let api!: HookApi;
    render(
      React.createElement(Harness, {
        activeRouteView: 'library',
        activeBookId: null,
        reloadData,
        onChaptersChanged,
        onProjectRedirected,
        showToast,
        onReady: (a) => {
          api = a;
        },
      }),
    );

    await waitFor(() => expect(syncAllSpy).toHaveBeenCalledTimes(1));
    syncAllSpy.mockClear();

    // Start sync for book-1, then while it's in-flight queue mutations for book-2 AND book-3
    let p1!: Promise<void>;
    let p2!: Promise<void>;
    let p3!: Promise<void>;
    await act(async () => {
      p1 = api.handleSyncProject('book-1', true, 'mutation');
      p2 = api.handleSyncProject('book-2', true, 'mutation');
      p3 = api.handleSyncProject('book-3', true, 'mutation');
      await Promise.resolve();
    });

    expect(syncSingleSpy).toHaveBeenCalledTimes(1);
    expect(syncSingleSpy).toHaveBeenCalledWith(
      'book-1',
      expect.anything(),
      expect.any(Function),
      undefined,
      expect.any(Function),
    );
    expect(syncAllSpy).not.toHaveBeenCalled();

    // Release book-1 -> distinct queued books (book-2 + book-3) MUST run as escalated syncAllWithDrive!
    await act(async () => {
      releaseFirstSync();
      await Promise.all([p1, p2, p3]);
    });

    expect(peakActiveSyncs).toBe(1);
    expect(syncAllSpy).toHaveBeenCalledTimes(1);
  });

  it('strictly blocks auto background sync in Recording Studio and resumes auto-pull when entering Book Detail', async () => {
    const reloadData = vi.fn().mockResolvedValue(undefined);
    const onChaptersChanged = vi.fn().mockResolvedValue(undefined);
    const onProjectRedirected = vi.fn();
    const showToast = vi.fn();

    const syncAllSpy = vi.spyOn(syncService, 'syncAllWithDrive').mockResolvedValue({
      rootFolderId: 'root-1',
      rootAccessRole: 'owner',
      pushedProjects: 0,
      pushedRecordings: 0,
      pulledProjects: 0,
      errors: [],
    });
    const syncSingleSpy = vi
      .spyOn(syncService, 'syncSingleProjectWithDrive')
      .mockResolvedValue({
        rootFolderId: 'root-1',
        pushedRecordings: 0,
        pulledUpdates: false,
        pulledChapters: 0,
      });

    let api!: HookApi;
    const { rerender } = render(
      React.createElement(Harness, {
        activeRouteView: 'record',
        activeBookId: 'book-erus',
        reloadData,
        onChaptersChanged,
        onProjectRedirected,
        showToast,
        onReady: (a) => {
          api = a;
        },
      }),
    );

    // Boot, online, and visibilitychange while in Recording Studio MUST trigger ZERO Drive syncs
    await act(async () => {
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });

    expect(api).toBeDefined();
    expect(syncAllSpy).not.toHaveBeenCalled();
    expect(syncSingleSpy).not.toHaveBeenCalled();

    // Leaving Recording Studio to Book Detail immediately triggers silent single-book pull
    rerender(
      React.createElement(Harness, {
        activeRouteView: 'book',
        activeBookId: 'book-erus',
        reloadData,
        onChaptersChanged,
        onProjectRedirected,
        showToast,
        onReady: (a) => {
          api = a;
        },
      }),
    );

    await waitFor(() => expect(syncSingleSpy).toHaveBeenCalledTimes(1));
    expect(syncSingleSpy).toHaveBeenCalledWith(
      'book-erus',
      expect.anything(),
      expect.any(Function),
      undefined,
      expect.any(Function),
    );
  });

  it('serializes handleRescanBookDrive against an in-flight handleSyncProject so Drive operations never overlap concurrently', async () => {
    const reloadData = vi.fn().mockResolvedValue(undefined);
    const onChaptersChanged = vi.fn().mockResolvedValue(undefined);
    const onProjectRedirected = vi.fn();
    const showToast = vi.fn();

    let activeDriveOps = 0;
    let peakDriveOps = 0;
    let releaseSync!: () => void;
    const events: string[] = [];

    vi.spyOn(syncService, 'syncSingleProjectWithDrive').mockImplementation(async () => {
      activeDriveOps += 1;
      peakDriveOps = Math.max(peakDriveOps, activeDriveOps);
      events.push('sync_start');
      await new Promise<void>((r) => {
        releaseSync = r;
      });
      events.push('sync_end');
      activeDriveOps -= 1;
      return {
        rootFolderId: 'root-1',
        pushedRecordings: 0,
        pulledUpdates: false,
        pulledChapters: 0,
      };
    });

    vi.spyOn(syncService, 'rescanBookDriveFolder').mockImplementation(async () => {
      activeDriveOps += 1;
      peakDriveOps = Math.max(peakDriveOps, activeDriveOps);
      events.push('rescan_start');
      await Promise.resolve();
      events.push('rescan_end');
      activeDriveOps -= 1;
      return {
        rootFolderId: 'root-1',
        folderFound: true,
        addedChapters: 1,
        removedOrphans: 0,
        updatedCover: false,
      };
    });

    let api!: HookApi;
    render(
      React.createElement(Harness, {
        activeRouteView: 'record',
        activeBookId: 'book-erus',
        reloadData,
        onChaptersChanged,
        onProjectRedirected,
        showToast,
        onReady: (a) => {
          api = a;
        },
      }),
    );

    let syncPromise!: Promise<void>;
    let rescanPromise!: Promise<void>;
    await act(async () => {
      syncPromise = api.handleSyncProject('book-erus', false, 'user');
      await Promise.resolve();
      rescanPromise = api.handleRescanBookDrive('book-erus');
      await Promise.resolve();
    });

    // Rescan must wait until active sync completes (zero overlap!)
    expect(events).toEqual(['sync_start']);

    await act(async () => {
      releaseSync();
      await Promise.all([syncPromise, rescanPromise]);
    });

    expect(peakDriveOps).toBe(1);
    expect(events).toEqual(['sync_start', 'sync_end', 'rescan_start', 'rescan_end']);
  });

  it('quiesces open-book polling when hidden or foreground-idle and defers hidden online syncs until foreground resume', async () => {
    const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    const setVisibility = (state: DocumentVisibilityState) => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: state,
      });
      document.dispatchEvent(new Event('visibilitychange'));
    };

    const reloadData = vi.fn().mockResolvedValue(undefined);
    const onChaptersChanged = vi.fn().mockResolvedValue(undefined);
    const onProjectRedirected = vi.fn();
    const showToast = vi.fn();

    const syncSingleSpy = vi
      .spyOn(syncService, 'syncSingleProjectWithDrive')
      .mockResolvedValue({
        rootFolderId: 'root-1',
        pushedRecordings: 0,
        pulledUpdates: false,
        pulledChapters: 0,
      });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-14T10:00:00.000Z'));

    try {
      setVisibility('visible');

      render(
        React.createElement(Harness, {
          activeRouteView: 'book',
          activeBookId: 'book-idle-poll',
          reloadData,
          onChaptersChanged,
          onProjectRedirected,
          showToast,
          onReady: () => {},
        }),
      );

      // Flush initial boot auto-sync on book mount
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(syncSingleSpy).toHaveBeenCalledTimes(1);
      syncSingleSpy.mockClear();

      // 1. While visible and recently active, 45s poll ticks trigger silent project pulls
      await act(async () => {
        await vi.advanceTimersByTimeAsync(OPEN_BOOK_POLL_INTERVAL_MS);
      });
      expect(syncSingleSpy).toHaveBeenCalledTimes(1);
      syncSingleSpy.mockClear();

      // 2. Backgrounding (hidden) stops polling immediately and defers `online` events
      act(() => {
        setVisibility('hidden');
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
        window.dispatchEvent(new Event('online'));
        await Promise.resolve();
      });
      expect(syncSingleSpy).toHaveBeenCalledTimes(0);

      // 3. Returning to foreground flushes the deferred online sync immediately
      await act(async () => {
        setVisibility('visible');
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(syncSingleSpy).toHaveBeenCalledTimes(1);
      syncSingleSpy.mockClear();

      // 4. Sustained foreground inactivity beyond OPEN_BOOK_IDLE_PAUSE_MS stops polling cleanly
      await act(async () => {
        await vi.advanceTimersByTimeAsync(OPEN_BOOK_IDLE_PAUSE_MS + OPEN_BOOK_POLL_INTERVAL_MS);
      });
      const callsBeforeIdleSilence = syncSingleSpy.mock.calls.length;
      expect(callsBeforeIdleSilence).toBeGreaterThan(0);

      // Advancing another 10 minutes with no interaction must trigger ZERO further polls
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      });
      expect(syncSingleSpy).toHaveBeenCalledTimes(callsBeforeIdleSilence);

      // 5. Next user interaction (`pointerdown`) resumes polling and triggers a fresh sync
      syncSingleSpy.mockClear();
      await act(async () => {
        window.dispatchEvent(new Event('pointerdown'));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(syncSingleSpy).toHaveBeenCalledTimes(1);

      // And subsequent 45s poll ticks run again now that user is active
      await act(async () => {
        await vi.advanceTimersByTimeAsync(OPEN_BOOK_POLL_INTERVAL_MS);
      });
      expect(syncSingleSpy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      if (originalVisibility) {
        Object.defineProperty(document, 'visibilityState', originalVisibility);
      } else {
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          value: 'visible',
        });
      }
    }
  });
});
