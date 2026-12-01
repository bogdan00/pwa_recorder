import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AppSettings,
  BookProject,
  PlaybackProgress,
  Recording,
} from './types/models';
import {
  clearAllLocalMasters,
  clearSyncedAudioCache,
  deleteDraft,
  deleteProject,
  deleteProjectCover,
  deleteRecording,
  deleteRecordingMaster,
  getRecordingBlob,
  putProject,
  putProjectCover,
  putRecording,
  putRecordingBlob,
  reorderProjectRecordings,
} from './storage/db';
import {
  applyThemeToDocument,
  loadSettings,
  saveSettings,
} from './storage/settings';
import { buildInsertedChapterOrder } from './audio/audioMetadata';
import { googleAuth } from './drive/googleAuth';
import { shareAudioChapter } from './drive/shareUtils';
import {
  downloadCloudRecording,
  ensureShareableBookFolder,
  ensureShareableLibraryFolder,
  isUnsharedPersonalBook,
} from './drive/syncService';
import { PlayerProvider, usePlayer } from './player/PlayerContext';
import { preparePlayableAudioBlob } from './player/playbackBlob';
import { downloadBlob } from './utils/blob';
import {
  buildChapterDriveFileName,
  createId,
  formatBytes,
  formatDurationMs,
} from './utils/format';
import {
  BookEditorSheet,
  type BookFormSubmission,
} from './components/BookEditorSheet';
import {
  MergeBooksSheet,
  type MergeBooksSubmission,
} from './components/MergeBooksSheet';
import {
  buildSavedBookProject,
  mergeBooksLocally,
  pickDefaultPrimaryBook,
} from './storage/bookMerge';
import { AudioPlayerSheet } from './components/AudioPlayerSheet';
import {
  ConfirmProvider,
  useConfirm,
} from './components/ConfirmDialogContext';
import { IosInstallGuideModal } from './components/IosInstallGuideModal';
import {
  ImportAudioSheet,
  type ImportAudioSubmission,
} from './components/ImportAudioSheet';
import { JoinShareModal } from './components/JoinShareModal';
import { MiniPlayerBar } from './components/MiniPlayerBar';
import { ShareSheet } from './components/ShareSheet';
import { ThemeSwitcherSheet } from './components/ThemeSwitcherSheet';
import { YotoUploadSheet } from './components/YotoUploadSheet';
import { type YotoAuthState, yotoAuth } from './yoto/yotoAuth';
import {
  canAutoSyncDrive,
  useDriveSync,
} from './hooks/useDriveSync';
import { useLibraryData } from './hooks/useLibraryData';
import { useToasts } from './hooks/useToasts';
import {
  AppNavigationProvider,
  useAppNavigation,
} from './navigation/AppNavigationContext';
import {
  pwaInstallController,
  type PwaInstallState,
} from './pwa/installPrompt';
import {
  pwaUpdateController,
  type CheckForUpdateResult,
  type PwaUpdateState,
} from './pwa/updateController';
import { LibraryView } from './views/LibraryView';
import { ProjectDetailView } from './views/ProjectDetailView';
import { QualityCompareView } from './views/QualityCompareView';
import {
  RecordingStudioView,
  type SavedStudioRecording,
} from './views/RecordingStudioView';
import { SettingsSheet, type SettingsTab } from './views/SettingsSheet';
import type { CapturedMicTestAudio } from './audio/audioDevices';
import type { RecordingEngine } from './audio/recordingEngine';

type ShareTarget =
  | { scope: 'library' }
  | { scope: 'book'; projectId: string };

export interface AppProps {
  onApplyPwaUpdate?: () => void;
  onCheckForPwaUpdate?: () => Promise<CheckForUpdateResult>;
  pwaUpdateReady?: boolean;
  engineFactory?: (projectId: string) => RecordingEngine;
}

interface StoryTapeShellProps extends AppProps {
  registerProgressHandler: (fn: (progress: PlaybackProgress) => void) => void;
  registerProgressClearedHandler: (fn: (projectId: string) => void) => void;
}

const StoryTapeShell: React.FC<StoryTapeShellProps> = ({
  onApplyPwaUpdate,
  onCheckForPwaUpdate,
  pwaUpdateReady,
  engineFactory,
  registerProgressHandler,
  registerProgressClearedHandler,
}) => {
  const player = usePlayer();
  const confirm = useConfirm();
  const { toasts, showToast } = useToasts();
  const {
    route,
    overlays,
    navigate,
    replace,
    openOverlay,
    updateOverlayInPlace,
    replaceOverlays,
    closeOverlay,
    goBackOrReplace,
    unwindToRoute,
    pendingJoinInvite,
    setPendingJoinInvite,
    clearJoinHash,
  } = useAppNavigation();
  const {
    projects,
    allRecordings,
    drafts,
    recordingsByProject,
    progressByProject,
    reloadData,
    upsertProgress,
    removeProgress,
  } = useLibraryData();

  const [settings, setSettings] = useState<AppSettings>(() => loadSettings());
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  // History-backed sheets & modals (ADR-12)
  const settingsOverlay =
    overlays.find(
      (o): o is { kind: 'settings'; tab: SettingsTab } => o.kind === 'settings',
    ) ?? null;
  const settingsOpen = settingsOverlay !== null;
  const settingsInitialTab: SettingsTab = settingsOverlay?.tab ?? 'recording';
  const themeSwitcherOpen = overlays.some((o) => o.kind === 'theme');
  const iosInstallGuideOpen = overlays.some((o) => o.kind === 'ios-install');
  const bookEditorOverlay =
    overlays.find(
      (o): o is { kind: 'book-editor'; projectId: string | null } =>
        o.kind === 'book-editor',
    ) ?? null;
  const bookEditorOpen = bookEditorOverlay !== null;
  const editingBook = bookEditorOverlay?.projectId
    ? (projects.find((p) => p.id === bookEditorOverlay.projectId) ?? null)
    : null;
  const mergeBooksOverlay =
    overlays.find(
      (
        o,
      ): o is {
        kind: 'merge-books';
        primaryProjectId: string;
        secondaryProjectId: string;
      } => o.kind === 'merge-books',
    ) ?? null;
  const mergePrimaryBook = mergeBooksOverlay
    ? (projects.find((p) => p.id === mergeBooksOverlay.primaryProjectId) ?? null)
    : null;
  const mergeSecondaryBook = mergeBooksOverlay
    ? (projects.find((p) => p.id === mergeBooksOverlay.secondaryProjectId) ?? null)
    : null;
  const mergeBooksOpen =
    mergePrimaryBook !== null && mergeSecondaryBook !== null;
  const chapterCountsByProject = useMemo(() => {
    const map = new Map<string, number>();
    recordingsByProject.forEach((recs, projectId) => {
      map.set(projectId, recs.length);
    });
    return map;
  }, [recordingsByProject]);
  const importAudioOverlay =
    overlays.find(
      (o): o is { kind: 'import-audio'; projectId: string } =>
        o.kind === 'import-audio',
    ) ?? null;
  const importAudioBook = importAudioOverlay
    ? (projects.find((p) => p.id === importAudioOverlay.projectId) ?? null)
    : null;
  const importAudioOpen =
    importAudioBook !== null &&
    importAudioBook.accessRole !== 'reader' &&
    !importAudioBook.importedFrom;
  const yotoUploadOverlay =
    overlays.find(
      (o): o is { kind: 'yoto-upload'; projectId: string } =>
        o.kind === 'yoto-upload',
    ) ?? null;
  const yotoUploadBook = yotoUploadOverlay
    ? (projects.find((p) => p.id === yotoUploadOverlay.projectId) ?? null)
    : null;
  const yotoUploadOpen = yotoUploadBook !== null;
  const [yotoAuthState, setYotoAuthState] = useState<YotoAuthState>(() =>
    yotoAuth.getState(),
  );

  useEffect(() => {
    const unsub = yotoAuth.subscribe(setYotoAuthState);
    let cancelled = false;
    void yotoAuth.completeRedirectIfPresent().then((res) => {
      if (cancelled || !res.handled) return;
      if (res.ok) {
        showToast('Connected to Yoto', 'success');
        if (res.returnProjectId) {
          replace({ view: 'book', projectId: res.returnProjectId }, [
            { kind: 'yoto-upload', projectId: res.returnProjectId },
          ]);
        }
      } else if (res.error) {
        showToast(res.error, 'error');
        if (res.returnProjectId) {
          replace({ view: 'book', projectId: res.returnProjectId }, [
            { kind: 'yoto-upload', projectId: res.returnProjectId },
          ]);
        }
      }
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [replace, showToast]);
  const shareOverlay =
    overlays.find(
      (
        o,
      ): o is
        | { kind: 'share'; scope: 'library' }
        | { kind: 'share'; scope: 'book'; projectId: string } =>
        o.kind === 'share',
    ) ?? null;
  const shareTarget: ShareTarget | null = shareOverlay
    ? shareOverlay.scope === 'book'
      ? { scope: 'book', projectId: shareOverlay.projectId }
      : { scope: 'library' }
    : null;

  const [pwaInstallState, setPwaInstallState] = useState<PwaInstallState>(() =>
    pwaInstallController.getState(),
  );
  const [pwaUpdateState, setPwaUpdateState] = useState<PwaUpdateState>(() =>
    pwaUpdateController.getState(),
  );
  const [micTestCapture, setMicTestCapture] =
    useState<CapturedMicTestAudio | null>(null);

  const openSettings = useCallback(
    (tab: SettingsTab = 'recording') => {
      openOverlay({ kind: 'settings', tab });
    },
    [openOverlay],
  );

  useEffect(() => {
    registerProgressHandler(upsertProgress);
  }, [registerProgressHandler, upsertProgress]);

  useEffect(() => {
    registerProgressClearedHandler(removeProgress);
  }, [registerProgressClearedHandler, removeProgress]);

  useEffect(() => {
    setPwaInstallState(pwaInstallController.getState());
    return pwaInstallController.subscribe(setPwaInstallState);
  }, []);

  useEffect(() => {
    setPwaUpdateState(pwaUpdateController.getState());
    return pwaUpdateController.subscribe(setPwaUpdateState);
  }, []);

  const handleUpdateSettings = useCallback((next: AppSettings) => {
    settingsRef.current = next;
    setSettings(next);
    saveSettings(next);
  }, []);

  // Pre-fill Google OAuth Client ID if opened via a StoryTape invite link
  useEffect(() => {
    if (
      pendingJoinInvite?.clientId &&
      !settingsRef.current.googleClientId.trim()
    ) {
      handleUpdateSettings({
        ...settingsRef.current,
        googleClientId: pendingJoinInvite.clientId,
      });
    }
  }, [handleUpdateSettings, pendingJoinInvite]);

  // Apply theme & listen to OS theme changes when set to 'system'
  useEffect(() => {
    applyThemeToDocument(settings.theme);
    if (settings.theme !== 'system' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    const handler = () => applyThemeToDocument('system');
    mq.addEventListener?.('change', handler);
    return () => mq.removeEventListener?.('change', handler);
  }, [settings.theme]);

  const handlePromptShareExistingBooks = useCallback(
    ({
      folderName,
      unsharedCount,
      onConfirmShare,
    }: {
      folderName: string;
      unsharedCount: number;
      onConfirmShare: () => Promise<void>;
    }) => {
      confirm({
        title: 'Share Your Existing Recordings?',
        description: (
          <>
            You have{' '}
            <strong>
              {unsharedCount} existing personal{' '}
              {unsharedCount === 1 ? 'book' : 'books'}
            </strong>{' '}
            on this device. Would you like to copy{' '}
            {unsharedCount === 1 ? 'it' : 'them'} into{' '}
            <strong>{folderName}</strong> so family members can listen too?
            Your original private copies stay untouched.
          </>
        ),
        confirmLabel: `Share ${unsharedCount} ${unsharedCount === 1 ? 'Book' : 'Books'}`,
        cancelLabel: 'Keep Private',
        onConfirm: async () => {
          await onConfirmShare();
        },
      });
    },
    [confirm],
  );

  const drive = useDriveSync({
    settingsRef,
    googleClientId: settings.googleClientId,
    onUpdateSettings: handleUpdateSettings,
    reloadData,
    showToast,
    onOpenSettings: () => openSettings('drive'),
    onCloseSettings: () => closeOverlay('settings'),
    onSetPendingJoinInvite: setPendingJoinInvite,
    onClearJoinHash: clearJoinHash,
    onPromptShareExistingBooks: handlePromptShareExistingBooks,
  });

  const handleInstallApp = useCallback(() => {
    const current = pwaInstallController.getState();
    if (current.canPromptNative) {
      // Invoke browser install prompt synchronously within the user tap handler
      void pwaInstallController.triggerNativeInstall().then((outcome) => {
        if (outcome === 'accepted') {
          showToast('StoryTape installed to your Home Screen!');
        }
      });
      return;
    }
    if (current.isIosManualInstall) {
      if (settingsOpen) {
        replaceOverlays([{ kind: 'ios-install' }]);
      } else {
        openOverlay({ kind: 'ios-install' });
      }
    }
  }, [openOverlay, replaceOverlays, settingsOpen, showToast]);

  const notifySavedWithOptionalReconnect = (
    message: string,
    projectId: string,
    canAutoSync: boolean,
  ) => {
    if (!canAutoSync && googleAuth.getState().wasConnected) {
      showToast(message, 'Reconnect & Sync', () =>
        drive.handleConnectDrive({
          skipAutoSync: true,
          onConnected: () => drive.handleSyncProject(projectId),
        }),
      );
    } else {
      showToast(message);
    }
  };

  // Book CRUD
  const handleSaveBook = async (data: BookFormSubmission) => {
    const now = Date.now();
    const isEdit = Boolean(editingBook);
    const id = editingBook ? editingBook.id : createId('book');

    let hasCover = editingBook?.hasCover ?? false;
    let coverMimeType = editingBook?.coverMimeType;
    let coverUpdatedAt = editingBook?.coverUpdatedAt;

    if (data.coverChange === 'replace' && data.coverBlob) {
      await putProjectCover(id, data.coverBlob);
      hasCover = true;
      coverMimeType = data.coverMimeType || 'image/jpeg';
      coverUpdatedAt = now;
    } else if (data.coverChange === 'remove') {
      await deleteProjectCover(id);
      hasCover = false;
      coverMimeType = undefined;
      coverUpdatedAt = now;
    }

    const canAutoSync = canAutoSyncDrive();
    const hasLinkedDrive = canAutoSync || googleAuth.getState().wasConnected;

    const savedProject = buildSavedBookProject(editingBook, {
      id,
      title: data.title,
      author: data.author,
      description: data.description,
      coverColor: data.coverColor,
      hasCover,
      coverMimeType,
      coverUpdatedAt,
      coverRemoved: data.coverChange === 'remove',
      isSharedLibrary: settings.driveLibraryMode === 'shared',
      hasLinkedDrive,
      now,
    });

    await putProject(savedProject);

    await reloadData();
    notifySavedWithOptionalReconnect(
      isEdit ? 'Book updated' : `"${savedProject.title}" created`,
      savedProject.id,
      canAutoSync,
    );

    if (!isEdit) {
      // Replace the BookEditor overlay entry with the newly created Book Detail route
      // so swiping back from the new book returns directly to Library.
      replace({ view: 'book', projectId: savedProject.id }, []);
    }
    if (canAutoSync) {
      void drive.handleSyncProject(savedProject.id, true);
    }
  };

  const handleDeleteBook = async (projectId: string) => {
    if (player.project?.id === projectId) {
      player.closePlayer();
    }
    await deleteProject(projectId);
    await reloadData();
    unwindToRoute({ view: 'library' });
    showToast('Book removed from device');
  };

  const handleOpenMergeBooks = (projectIdA: string, projectIdB: string) => {
    const bookA = projects.find((p) => p.id === projectIdA);
    const bookB = projects.find((p) => p.id === projectIdB);
    if (!bookA || !bookB) return;
    const countA = recordingsByProject.get(bookA.id)?.length ?? 0;
    const countB = recordingsByProject.get(bookB.id)?.length ?? 0;
    const { primary, secondary } = pickDefaultPrimaryBook(
      bookA,
      countA,
      bookB,
      countB,
    );
    openOverlay({
      kind: 'merge-books',
      primaryProjectId: primary.id,
      secondaryProjectId: secondary.id,
    });
  };

  const handleConfirmMergeBooks = async (submission: MergeBooksSubmission) => {
    const primaryBefore = projects.find((p) => p.id === submission.primaryId);
    const secondaryBefore = projects.find((p) => p.id === submission.secondaryId);
    const canAutoSync = canAutoSyncDrive();
    const hasLinkedDrive = canAutoSync || googleAuth.getState().wasConnected;

    if (player.project?.id === submission.secondaryId) {
      player.closePlayer();
    }

    const res = await mergeBooksLocally(
      submission.primaryId,
      submission.secondaryId,
      {
        chapterOrder: submission.chapterOrder,
        coverSource: submission.coverSource,
        yotoLinkSource: submission.yotoLinkSource,
        hasLinkedDrive,
      },
    );

    await reloadData();
    if (player.project?.id === submission.primaryId) {
      await player.refreshChaptersForProject(submission.primaryId);
    }

    // Replace the merge overlay history entry with the surviving primary book route
    // so Back returns directly to Library without revisiting the absorbed book.
    replace({ view: 'book', projectId: res.primaryProject.id }, []);

    const message =
      primaryBefore && secondaryBefore
        ? `Merged "${secondaryBefore.title}" into "${primaryBefore.title}"`
        : 'Books merged';
    if (!canAutoSync && googleAuth.getState().wasConnected) {
      showToast(message, 'Reconnect & Sync', () =>
        drive.handleConnectDrive({
          skipAutoSync: true,
          onConnected: () =>
            drive.handleSyncMergedBook(res.primaryProject.id, false),
        }),
      );
    } else {
      showToast(message);
    }

    if (canAutoSync) {
      void drive.handleSyncMergedBook(res.primaryProject.id, true);
    }
  };

  // Recording saved from Recording Studio
  const handleRecordingSaved = async (
    project: BookProject,
    saved: SavedStudioRecording,
  ) => {
    const existing = recordingsByProject.get(project.id) ?? [];
    const now = Date.now();
    const orderIndex = existing.length;
    const narratorAttribution =
      settings.defaultNarrator.trim() ||
      drive.authState.userName?.trim() ||
      undefined;
    const canAutoSync = canAutoSyncDrive();
    const hasLinkedDrive = canAutoSync || googleAuth.getState().wasConnected;

    const rec: Recording = {
      id: createId('rec'),
      projectId: project.id,
      name: saved.name,
      notes: saved.notes,
      recordedBy: narratorAttribution,
      orderIndex,
      durationMs: saved.durationMs,
      mimeType: saved.mimeType,
      extension: saved.extension,
      sampleRate: saved.sampleRate,
      bitrateKbps: saved.bitrateKbps,
      bitDepth: saved.bitDepth,
      channels: saved.channels,
      deviceLabel: saved.deviceLabel,
      fileSizeBytes: saved.blob.size,
      peaks: saved.peaks,
      hasLocalMaster: Boolean(saved.localMaster),
      localMasterBytes: saved.localMaster?.blob.size,
      localMasterSampleRate: saved.localMaster?.sampleRate,
      localMasterBitDepth: saved.localMaster?.bitDepth,
      localMasterChannels: saved.localMaster?.channels,
      driveFileName: buildChapterDriveFileName(
        orderIndex,
        saved.name,
        saved.extension,
      ),
      syncStatus: hasLinkedDrive ? 'pending_upload' : 'local_only',
      createdAt: now,
      updatedAt: now,
    };

    await putRecording(rec, saved.blob, saved.localMaster?.blob);
    await putProject({
      ...project,
      syncStatus: hasLinkedDrive ? 'pending_upload' : project.syncStatus,
      updatedAt: now,
    });
    await reloadData();
    await player.refreshChaptersForProject(project.id);

    unwindToRoute(
      { view: 'book', projectId: project.id },
      { unwindFromViews: ['record'] },
    );
    notifySavedWithOptionalReconnect(
      saved.localMaster
        ? `Saved "${rec.name}" + local lossless master`
        : `Saved "${rec.name}"`,
      project.id,
      canAutoSync,
    );

    if (canAutoSync) {
      void drive.handleSyncProject(project.id, true);
    }
  };

  // Custom audio files imported from user's device into a book
  const handleImportAudio = async (
    project: BookProject,
    submission: ImportAudioSubmission,
  ) => {
    if (project.accessRole === 'reader' || project.importedFrom) {
      closeOverlay('import-audio');
      return;
    }
    if (submission.items.length === 0) return;

    const existing = recordingsByProject.get(project.id) ?? [];
    const baseTime = Date.now();
    const canAutoSync = canAutoSyncDrive();
    const hasLinkedDrive = canAutoSync || googleAuth.getState().wasConnected;
    const narratorAttribution = submission.recordedBy?.trim() || undefined;

    const preparedNew = submission.items.map((item) => ({
      id: createId('rec'),
      item,
    }));

    const finalOrderedIds = buildInsertedChapterOrder(
      existing.map((r) => r.id),
      preparedNew.map(({ id, item }) => ({
        id,
        trackNumber: item.analysis.trackNumber,
      })),
      { respectTrackNumbers: submission.respectTrackNumbers ?? true },
    );
    const finalIndexById = new Map<string, number>(
      finalOrderedIds.map((id, i) => [id, i]),
    );

    for (let idx = 0; idx < preparedNew.length; idx += 1) {
      const { id, item } = preparedNew[idx];
      const orderIndex = finalIndexById.get(id) ?? existing.length + idx;
      const itemNow = baseTime + idx;
      const rec: Recording = {
        id,
        projectId: project.id,
        name: item.name,
        notes: item.notes?.trim() ?? '',
        recordedBy:
          narratorAttribution || item.analysis.suggestedNarrator || undefined,
        orderIndex,
        durationMs: item.analysis.durationMs,
        mimeType: item.analysis.mimeType,
        extension: item.analysis.extension,
        sampleRate: item.analysis.sampleRate,
        bitrateKbps: item.analysis.bitrateKbps,
        bitDepth: item.analysis.bitDepth,
        channels: item.analysis.channels,
        deviceLabel: 'Imported file',
        fileSizeBytes: item.analysis.fileSizeBytes,
        peaks: item.analysis.peaks,
        driveFileName: buildChapterDriveFileName(
          orderIndex,
          item.name,
          item.analysis.extension,
        ),
        syncStatus: hasLinkedDrive ? 'pending_upload' : 'local_only',
        createdAt: itemNow,
        updatedAt: itemNow,
      };
      await putRecording(rec, item.analysis.blob);
    }

    // Re-index existing chapters cleanly whenever an imported chapter was inserted before the end
    await reorderProjectRecordings(project.id, finalOrderedIds);

    await putProject({
      ...project,
      syncStatus: hasLinkedDrive ? 'pending_upload' : project.syncStatus,
      updatedAt: baseTime + submission.items.length,
    });
    await reloadData();
    await player.refreshChaptersForProject(project.id);
    closeOverlay('import-audio');

    const count = submission.items.length;
    notifySavedWithOptionalReconnect(
      count === 1
        ? `Imported "${submission.items[0].name}"`
        : `Imported ${count} chapters`,
      project.id,
      canAutoSync,
    );

    if (canAutoSync) {
      void drive.handleSyncProject(project.id, true);
    }
  };

  const handleDeleteLocalMaster = async (recordingId: string) => {
    const rec = allRecordings.find((r) => r.id === recordingId);
    confirm({
      title: 'Delete Local Lossless Master?',
      description: (
        <>
          Permanently delete the uncompressed 32-bit Float WAV master for{' '}
          <strong>{rec?.name || 'this chapter'}</strong>
          {rec?.localMasterBytes ? ` (${formatBytes(rec.localMasterBytes)})` : ''}?
          Your regular chapter audio will remain playable and synced, but the
          lossless master cannot be recovered.
        </>
      ),
      confirmLabel: 'Delete Master',
      tone: 'danger',
      onConfirm: async () => {
        await deleteRecordingMaster(recordingId);
        await reloadData();
        showToast('Deleted local lossless master (chapter audio kept)');
      },
    });
  };

  const handleRenameRecording = async (
    project: BookProject,
    recordingId: string,
    newName: string,
  ) => {
    const target = (recordingsByProject.get(project.id) ?? []).find(
      (r) => r.id === recordingId,
    );
    if (!target) return;
    const now = Date.now();
    await putRecording({ ...target, name: newName, updatedAt: now });
    await putProject({ ...project, updatedAt: now });
    await reloadData();
    await player.refreshChaptersForProject(project.id);
    if (canAutoSyncDrive()) {
      void drive.handleSyncProject(project.id, true);
    }
  };

  const handleReorderRecordings = async (
    project: BookProject,
    orderedIds: string[],
  ) => {
    await reorderProjectRecordings(project.id, orderedIds);
    await putProject({ ...project, updatedAt: Date.now() });
    await reloadData();
    await player.refreshChaptersForProject(project.id);
    if (canAutoSyncDrive()) {
      void drive.handleSyncProject(project.id, true);
    }
  };

  const resolveRecordingBlob = async (recording: Recording): Promise<Blob | null> => {
    let blob = await getRecordingBlob(recording.id);
    if (!blob && recording.syncStatus === 'cloud_only') {
      blob = await downloadCloudRecording(recording.id);
      await reloadData();
    }
    if (!blob) return null;
    const prepared = await preparePlayableAudioBlob(blob, recording);
    if (prepared.repaired) {
      void putRecordingBlob(recording.id, prepared.blob).catch(() => {});
    }
    return prepared.blob;
  };

  const handleDownloadRecording = async (recording: Recording) => {
    try {
      const blob = await resolveRecordingBlob(recording);
      if (!blob) {
        showToast('Audio file not available locally');
        return;
      }
      downloadBlob(
        blob,
        buildChapterDriveFileName(
          recording.orderIndex,
          recording.name,
          recording.extension,
        ),
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Download failed');
    }
  };

  const handleShareRecording = async (
    project: BookProject,
    recording: Recording,
  ) => {
    try {
      const blob = await resolveRecordingBlob(recording);
      if (!blob) {
        showToast('Audio file not available to share');
        return;
      }
      const fileName = buildChapterDriveFileName(
        recording.orderIndex,
        recording.name,
        recording.extension,
      );
      const outcome = await shareAudioChapter({
        blob,
        fileName,
        title: `${project.title} — ${recording.name}`,
        text: `Listen to "${recording.name}" from ${project.title}`,
      });
      if (outcome === 'shared') showToast(`Shared "${recording.name}"`);
      else if (outcome === 'downloaded') {
        showToast(`Downloaded "${fileName}" to share`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not share audio');
    }
  };

  const handleDeleteRecording = async (
    project: BookProject,
    recordingId: string,
  ) => {
    const rec = (recordingsByProject.get(project.id) ?? []).find(
      (r) => r.id === recordingId,
    );
    confirm({
      title: 'Delete Recording?',
      description: (
        <>
          Permanently delete <strong>{rec?.name || 'this recording'}</strong>?
          This removes the audio
          {rec?.hasLocalMaster ? ' and its local lossless master' : ''} from this
          device
          {canAutoSyncDrive()
            ? ' and marks it deleted on Google Drive sync'
            : ''}
          . This cannot be undone.
        </>
      ),
      confirmLabel: 'Delete Recording',
      tone: 'danger',
      onConfirm: async () => {
        await deleteRecording(recordingId);
        const nextDeleted = Array.from(
          new Set([...(project.deletedRecordingIds ?? []), recordingId]),
        );
        await putProject({
          ...project,
          deletedRecordingIds: nextDeleted,
          updatedAt: Date.now(),
        });
        await reloadData();
        await player.refreshChaptersForProject(project.id);
        showToast('Recording deleted');
        if (canAutoSyncDrive()) {
          void drive.handleSyncProject(project.id, true);
        }
      },
    });
  };

  const activeBook =
    route.view !== 'library' && route.view !== 'mic-compare'
      ? projects.find((p) => p.id === route.projectId) ?? null
      : null;

  const activeCompareRecording =
    route.view === 'compare' && activeBook
      ? (recordingsByProject.get(activeBook.id) ?? []).find(
          (r) => r.id === route.recordingId,
        ) ?? null
      : null;

  const shareSheetBook =
    shareTarget?.scope === 'book'
      ? projects.find((p) => p.id === shareTarget.projectId) ?? null
      : null;

  const hideMiniPlayer =
    route.view === 'record' ||
    route.view === 'compare' ||
    route.view === 'mic-compare';

  const effectivePwaUpdateState: PwaUpdateState =
    pwaUpdateReady !== undefined
      ? {
          ...pwaUpdateState,
          updateReady: pwaUpdateReady,
          status: pwaUpdateReady ? 'update_ready' : pwaUpdateState.status,
        }
      : pwaUpdateState;

  const handleCheckForPwaUpdate = useCallback(() => {
    if (onCheckForPwaUpdate) return onCheckForPwaUpdate();
    return pwaUpdateController.checkForUpdates();
  }, [onCheckForPwaUpdate]);

  const handleApplyPwaUpdate = useCallback(() => {
    if (onApplyPwaUpdate) {
      onApplyPwaUpdate();
      return;
    }
    void pwaUpdateController.applyUpdate();
  }, [onApplyPwaUpdate]);

  const hasMiniPlayer =
    !hideMiniPlayer &&
    Boolean(player.project && player.currentRecording && !player.isExpanded);

  return (
    <>
      {/* Non-intrusive Toast stack + PWA Update notification (never shown mid-recording) */}
      <div className="toast-stack" aria-live="polite">
        {effectivePwaUpdateState.updateReady && route.view !== 'record' && (
          <div className="toast" data-testid="pwa-update-toast">
            <span>A new version of StoryTape is ready.</span>
            <button
              type="button"
              className="toast-action"
              onClick={handleApplyPwaUpdate}
              disabled={effectivePwaUpdateState.isApplying}
            >
              {effectivePwaUpdateState.isApplying ? 'Updating…' : 'Update'}
            </button>
          </div>
        )}
        {toasts.map((t) => (
          <div key={t.id} className="toast">
            <span>{t.message}</span>
            {t.actionLabel && t.onAction && (
              <button
                type="button"
                className="toast-action"
                onClick={t.onAction}
              >
                {t.actionLabel}
              </button>
            )}
          </div>
        ))}
      </div>

      {/* Main Route View */}
      {route.view === 'record' && activeBook ? (
        <RecordingStudioView
          project={activeBook}
          existingRecordingCount={(recordingsByProject.get(activeBook.id) ?? []).length}
          settings={settings}
          resumeDraftId={route.draftId}
          onOpenSettings={() => openSettings('recording')}
          onEnableAutoChapterTitle={() =>
            handleUpdateSettings({
              ...settingsRef.current,
              autoChapterTitle: 'on',
            })
          }
          onExit={() => {
            void reloadData();
            goBackOrReplace({ view: 'book', projectId: activeBook.id });
          }}
          onToast={(msg) => showToast(msg)}
          onRecordingSaved={(saved) => handleRecordingSaved(activeBook, saved)}
          engineFactory={engineFactory}
        />
      ) : route.view === 'mic-compare' ? (
        <QualityCompareView
          micTestMode
          audioDevice={settings.audioDevice}
          initialMicCapture={micTestCapture}
          onMicCaptureChange={setMicTestCapture}
          onOpenSettings={() => openSettings('recording')}
          audioQuality={settings.audioQuality}
          hasMiniPlayer={hasMiniPlayer}
          onBack={() => goBackOrReplace({ view: 'library' })}
          onApplyRecommendedQuality={(nextQuality) =>
            handleUpdateSettings({
              ...settingsRef.current,
              audioQuality: nextQuality,
            })
          }
          onToast={(msg) => showToast(msg)}
        />
      ) : route.view === 'compare' && activeBook && activeCompareRecording ? (
        <QualityCompareView
          project={activeBook}
          recording={activeCompareRecording}
          audioQuality={settings.audioQuality}
          hasMiniPlayer={hasMiniPlayer}
          onBack={() =>
            goBackOrReplace({ view: 'book', projectId: activeBook.id })
          }
          onApplyRecommendedQuality={(nextQuality) =>
            handleUpdateSettings({
              ...settingsRef.current,
              audioQuality: nextQuality,
            })
          }
          onDeleteLocalMaster={handleDeleteLocalMaster}
          onResolveCloudBlob={resolveRecordingBlob}
          onToast={(msg) => showToast(msg)}
        />
      ) : route.view === 'book' && activeBook ? (
        <ProjectDetailView
          project={activeBook}
          recordings={recordingsByProject.get(activeBook.id) ?? []}
          progress={progressByProject.get(activeBook.id)}
          canSyncDrive={
            drive.authState.status === 'connected' ||
            drive.authState.status === 'expired'
          }
          needsReconnectForCloudPlay={
            drive.authState.status === 'expired' &&
            !drive.authState.hasPersistentRefresh
          }
          isSyncing={drive.isSyncing}
          hasMiniPlayer={hasMiniPlayer}
          onBack={() => goBackOrReplace({ view: 'library' })}
          onEditBook={() =>
            openOverlay({ kind: 'book-editor', projectId: activeBook.id })
          }
          onShareBook={() =>
            openOverlay({
              kind: 'share',
              scope: 'book',
              projectId: activeBook.id,
            })
          }
          onStartRecording={() => {
            player.pauseForRecording();
            navigate({ view: 'record', projectId: activeBook.id });
          }}
          onImportAudio={() =>
            openOverlay({ kind: 'import-audio', projectId: activeBook.id })
          }
          onSendToYoto={() =>
            openOverlay({ kind: 'yoto-upload', projectId: activeBook.id })
          }
          onRescanDrive={() =>
            drive.handleRescanOrReconnectBookDrive(activeBook.id, () =>
              player.refreshChaptersForProject(activeBook.id),
            )
          }
          onSyncProject={() => drive.handleSyncOrReconnectProject(activeBook.id)}
          onReconnectAndPlayChapter={(recordingId) => {
            const book = activeBook;
            const chapters = recordingsByProject.get(book.id) ?? [];
            drive.handleConnectDrive({
              skipAutoSync: true,
              onConnected: async () => {
                await player.playChapter(book, chapters, recordingId, false);
                await reloadData();
              },
            });
          }}
          onRenameRecording={(recId, newName) =>
            handleRenameRecording(activeBook, recId, newName)
          }
          onReorderRecordings={(ids) =>
            handleReorderRecordings(activeBook, ids)
          }
          onDownloadRecording={handleDownloadRecording}
          onOpenQualityLab={(rec) => {
            player.pauseForRecording();
            navigate({
              view: 'compare',
              projectId: activeBook.id,
              recordingId: rec.id,
            });
          }}
          onDeleteLocalMaster={handleDeleteLocalMaster}
          onShareRecording={(rec) => handleShareRecording(activeBook, rec)}
          onDeleteRecording={(recId) =>
            handleDeleteRecording(activeBook, recId)
          }
          onDetachImportedBook={() =>
            drive.handleDetachImportedBook(activeBook.id)
          }
          onRemoveImportedBook={() => {
            if (player.project?.id === activeBook.id) {
              player.closePlayer();
            }
            return drive.handleRemoveImportedBook(activeBook.id, () =>
              unwindToRoute({ view: 'library' }),
            );
          }}
        />
      ) : (
        <LibraryView
          projects={projects}
          recordingsByProject={recordingsByProject}
          progressByProject={progressByProject}
          drafts={drafts}
          authState={drive.authState}
          driveLibraryMode={settings.driveLibraryMode}
          driveSharedFolderName={settings.driveSharedFolderName}
          driveAccessRole={settings.driveAccessRole}
          sharedLibraryBannerDismissed={Boolean(
            settings.sharedLibraryBannerDismissed,
          )}
          onDismissSharedLibraryBanner={() =>
            handleUpdateSettings({
              ...settingsRef.current,
              sharedLibraryBannerDismissed: true,
            })
          }
          isSyncing={drive.isSyncing}
          hasMiniPlayer={hasMiniPlayer}
          showInstallBanner={pwaInstallState.showBanner}
          installPromptMode={
            pwaInstallState.canPromptNative
              ? 'native'
              : pwaInstallState.isIosManualInstall
                ? 'ios'
                : null
          }
          onInstallApp={handleInstallApp}
          onDismissInstallBanner={() => pwaInstallController.dismissBanner()}
          onOpenBook={(projectId) => navigate({ view: 'book', projectId })}
          onMergeBooks={handleOpenMergeBooks}
          onNewBook={() => openOverlay({ kind: 'book-editor', projectId: null })}
          onOpenThemeSwitcher={() => openOverlay({ kind: 'theme' })}
          onOpenSettings={openSettings}
          onOpenShareLibrary={() =>
            openOverlay({ kind: 'share', scope: 'library' })
          }
          onSyncNow={drive.handleSyncOrReconnectAll}
          onReconnectDrive={() => drive.handleConnectDrive()}
          onResumeDraft={(draft) => {
            player.pauseForRecording();
            navigate({
              view: 'record',
              projectId: draft.projectId,
              draftId: draft.id,
            });
          }}
          onDiscardDraft={(draftId) => {
            const draft = drafts.find((d) => d.id === draftId);
            const draftBook = draft
              ? projects.find((p) => p.id === draft.projectId)
              : undefined;
            const draftDurationMs =
              draft && draft.sampleRate > 0
                ? Math.round((draft.totalFrames / draft.sampleRate) * 1000)
                : 0;
            confirm({
              title: 'Discard Unfinished Draft?',
              description: (
                <>
                  Permanently discard the unsaved recording draft
                  {draftBook ? (
                    <>
                      {' '}
                      for <strong>{draftBook.title}</strong>
                    </>
                  ) : null}
                  {draftDurationMs > 0
                    ? ` (${formatDurationMs(draftDurationMs)})`
                    : ''}
                  ? This cannot be undone.
                </>
              ),
              confirmLabel: 'Discard Draft',
              tone: 'danger',
              onConfirm: async () => {
                await deleteDraft(draftId);
                await reloadData();
                showToast('Unfinished draft discarded');
              },
            });
          }}
          onContinueListening={(book) =>
            void player.playBook(book, { resumeSaved: true, expand: true })
          }
          onDismissContinueListening={(projectId) =>
            void player.clearSavedProgress(projectId)
          }
        />
      )}

      {/* Persistent Minimalistic Audiobook Player */}
      <MiniPlayerBar hidden={hideMiniPlayer} />
      <AudioPlayerSheet />

      {/* Book Create / Edit Metadata Sheet */}
      <BookEditorSheet
        open={bookEditorOpen}
        initialProject={editingBook}
        existingProjects={projects}
        chapterCountsByProject={chapterCountsByProject}
        onOpenExistingBook={(projectId) =>
          replace({ view: 'book', projectId }, [])
        }
        onClose={() => closeOverlay('book-editor')}
        onSave={handleSaveBook}
        onDelete={editingBook ? handleDeleteBook : undefined}
      />

      {/* Merge Duplicate Books Review Sheet */}
      <MergeBooksSheet
        open={mergeBooksOpen}
        initialPrimary={mergePrimaryBook}
        initialSecondary={mergeSecondaryBook}
        recordingsByProject={recordingsByProject}
        drafts={drafts}
        onClose={() => closeOverlay('merge-books')}
        onConfirmMerge={handleConfirmMergeBooks}
      />

      {/* Import Custom Audio Files Sheet */}
      <ImportAudioSheet
        open={importAudioOpen}
        bookTitle={importAudioBook?.title ?? 'Audiobook'}
        existingChapterCount={
          importAudioBook
            ? (recordingsByProject.get(importAudioBook.id) ?? []).length
            : 0
        }
        defaultNarrator={
          settings.defaultNarrator.trim() ||
          drive.authState.userName?.trim() ||
          ''
        }
        canSyncDrive={
          drive.authState.status === 'connected' ||
          drive.authState.status === 'expired'
        }
        isSyncing={drive.isSyncing}
        onRescanDrive={
          importAudioBook
            ? () =>
                drive.handleRescanOrReconnectBookDrive(
                  importAudioBook.id,
                  () => player.refreshChaptersForProject(importAudioBook.id),
                )
            : undefined
        }
        onClose={() => closeOverlay('import-audio')}
        onImport={(submission) =>
          importAudioBook
            ? handleImportAudio(importAudioBook, submission)
            : Promise.resolve()
        }
      />

      {/* Yoto Make Your Own Playlist Upload Sheet */}
      <YotoUploadSheet
        open={yotoUploadOpen}
        project={yotoUploadBook}
        recordings={
          yotoUploadBook
            ? (recordingsByProject.get(yotoUploadBook.id) ?? [])
            : []
        }
        yotoAuthState={yotoAuthState}
        ensureRecordingBlob={resolveRecordingBlob}
        onClose={() => closeOverlay('yoto-upload')}
        onUploadComplete={async (res) => {
          await reloadData();
          showToast(
            res.updatedExisting
              ? `Updated Yoto playlist (${res.cardId})`
              : `Uploaded to Yoto MYO (${res.cardId})`,
            'success',
          );
        }}
      />

      {/* Multi-User Family Sharing & Invite Sheet */}
      <ShareSheet
        open={shareTarget !== null}
        scope={shareTarget?.scope ?? 'library'}
        targetTitle={
          shareTarget?.scope === 'book'
            ? shareSheetBook?.title || 'Audiobook'
            : settings.driveSharedFolderName ||
              settings.driveRootFolderName ||
              'StoryTape Audiobooks'
        }
        folderId={
          shareTarget?.scope === 'book'
            ? shareSheetBook?.driveFolderId
            : settings.driveRootFolderId
        }
        accessRole={
          shareTarget?.scope === 'book'
            ? shareSheetBook?.accessRole
            : settings.driveAccessRole
        }
        isDriveConnected={drive.authState.status === 'connected'}
        onClose={() => closeOverlay('share')}
        onConnectDrive={() => drive.handleConnectDrive({ skipAutoSync: true })}
        onPrepareFolder={async () => {
          if (shareTarget?.scope === 'book' && shareSheetBook) {
            const res = await ensureShareableBookFolder(
              shareSheetBook.id,
              settingsRef.current,
            );
            if (
              res.rootFolderId &&
              res.rootFolderId !== settingsRef.current.driveRootFolderId
            ) {
              handleUpdateSettings({
                ...settingsRef.current,
                driveRootFolderId: res.rootFolderId,
              });
            }
            await reloadData();
            return { folderId: res.folderId, title: res.title };
          }
          const lib = await ensureShareableLibraryFolder(settingsRef.current);
          handleUpdateSettings({
            ...settingsRef.current,
            driveRootFolderId: lib.folderId,
            driveAccessRole: lib.accessRole,
          });
          return { folderId: lib.folderId, title: lib.folderName };
        }}
        onToast={(msg) => showToast(msg)}
      />

      {/* Guided Join Shared Library / Book Modal (from #/join?... invite link) */}
      <JoinShareModal
        open={pendingJoinInvite !== null}
        invite={pendingJoinInvite}
        settings={settings}
        isDriveConnected={drive.authState.status === 'connected'}
        isJoining={drive.isJoiningShare}
        canImportToLibrary={
          !(
            settings.driveLibraryMode === 'shared' &&
            settings.driveAccessRole === 'reader'
          )
        }
        unsharedPersonalBooksCount={
          projects.filter(isUnsharedPersonalBook).length
        }
        onClose={() => {
          setPendingJoinInvite(null);
          clearJoinHash();
        }}
        onConnectDrive={() => drive.handleConnectDrive({ skipAutoSync: true })}
        onJoinFolder={drive.handleJoinFolder}
        onToast={(msg) => showToast(msg)}
      />

      {/* Audio Quality, Microphone & Drive Settings Sheet */}
      <SettingsSheet
        open={settingsOpen}
        initialTab={settingsInitialTab}
        onTabChange={(tab) => updateOverlayInPlace({ kind: 'settings', tab })}
        settings={settings}
        authState={drive.authState}
        yotoAuthState={yotoAuthState}
        pwaInstallState={pwaInstallState}
        pwaUpdateState={effectivePwaUpdateState}
        isSyncing={drive.isSyncing}
        syncStatusMessage={drive.syncStatusMessage}
        unsharedPersonalBooksCount={
          projects.filter(isUnsharedPersonalBook).length
        }
        lastMicCapture={micTestCapture}
        onMicTestCaptured={setMicTestCapture}
        onOpenMicQualityLab={(clip) => {
          if (clip) setMicTestCapture(clip);
          player.pauseForRecording();
          replace({ view: 'mic-compare' }, []);
        }}
        onOpenThemeSwitcher={() => openOverlay({ kind: 'theme' })}
        onClose={() => closeOverlay('settings')}
        onUpdateSettings={handleUpdateSettings}
        onInstallApp={handleInstallApp}
        onCheckForPwaUpdate={handleCheckForPwaUpdate}
        onApplyPwaUpdate={handleApplyPwaUpdate}
        onConnectDrive={() => drive.handleConnectDrive()}
        onSignOutDrive={() => {
          googleAuth.signOut();
          showToast('Signed out of Google Drive');
        }}
        onConnectYoto={() => void yotoAuth.startSignIn()}
        onSignOutYoto={() => {
          yotoAuth.signOut();
          showToast('Disconnected Yoto account');
        }}
        onSyncAll={drive.handleSyncOrReconnectAll}
        onOpenShareLibrary={() =>
          replaceOverlays([{ kind: 'share', scope: 'library' }])
        }
        onJoinSharedFolder={drive.handleJoinSharedFolderFromSettings}
        onPickSharedFolder={drive.handlePickSharedFolder}
        onSharePersonalBooksToLibrary={drive.handleSharePersonalBooksToLibrary}
        onSwitchToPersonalLibrary={drive.handleSwitchToPersonalLibrary}
        onUnlinkSharedBook={drive.handleUnlinkSharedBook}
        onClearSyncedCache={async () => {
          const count = await clearSyncedAudioCache();
          await reloadData();
          return count;
        }}
        onClearLocalMasters={async () => {
          const res = await clearAllLocalMasters();
          await reloadData();
          return res;
        }}
        onToast={(msg) => showToast(msg)}
      />

      {/* 1-Tap Color Theme Switcher Sheet */}
      <ThemeSwitcherSheet
        open={themeSwitcherOpen}
        currentTheme={settings.theme}
        onSelectTheme={(theme) =>
          handleUpdateSettings({ ...settingsRef.current, theme })
        }
        onClose={() => closeOverlay('theme')}
      />

      {/* iOS / iPadOS Add to Home Screen Guide */}
      <IosInstallGuideModal
        open={iosInstallGuideOpen}
        onClose={() => closeOverlay('ios-install')}
      />
    </>
  );
};

export const App: React.FC<AppProps> = (props) => {
  const progressHandlerRef = useRef<((progress: PlaybackProgress) => void) | null>(
    null,
  );
  const progressClearedHandlerRef = useRef<((projectId: string) => void) | null>(
    null,
  );
  const registerProgressHandler = useCallback(
    (fn: (progress: PlaybackProgress) => void) => {
      progressHandlerRef.current = fn;
    },
    [],
  );
  const registerProgressClearedHandler = useCallback(
    (fn: (projectId: string) => void) => {
      progressClearedHandlerRef.current = fn;
    },
    [],
  );
  const handleProgressUpdated = useCallback((progress: PlaybackProgress) => {
    progressHandlerRef.current?.(progress);
  }, []);
  const handleProgressCleared = useCallback((projectId: string) => {
    progressClearedHandlerRef.current?.(projectId);
  }, []);

  return (
    <AppNavigationProvider>
      <ConfirmProvider>
        <PlayerProvider
          onProgressUpdated={handleProgressUpdated}
          onProgressCleared={handleProgressCleared}
        >
          <StoryTapeShell
            {...props}
            registerProgressHandler={registerProgressHandler}
            registerProgressClearedHandler={registerProgressClearedHandler}
          />
        </PlayerProvider>
      </ConfirmProvider>
    </AppNavigationProvider>
  );
};

export default App;
