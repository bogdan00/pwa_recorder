import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { BookProject, Recording } from '../types/models';
import {
  deletePlaybackProgress,
  getPlaybackProgress,
  getProject,
  getProjectCover,
  getRecordingBlob,
  listProjectRecordings,
  putPlaybackProgress,
  putRecordingBlob,
} from '../storage/db';
import {
  resetAudioSessionToAuto,
  setPlaybackAudioSession,
} from '../audio/backgroundCaptureKeepalive';
import { downloadCloudRecording } from '../drive/syncService';
import { useOptionalAppNavigation } from '../navigation/AppNavigationContext';
import {
  formatPlaybackErrorMessage,
  isAbortPlaybackError,
  isNotAllowedPlaybackError,
  isNotSupportedPlaybackError,
  preparePlayableAudioBlob,
  transcodeFloatWavForPlayback,
} from './playbackBlob';

export type PlaybackSpeed = 0.75 | 1 | 1.15 | 1.25 | 1.5;
export const PLAYBACK_SPEEDS: PlaybackSpeed[] = [0.75, 1, 1.15, 1.25, 1.5];

export type SleepTimerMode = 'off' | '10m' | '15m' | '30m' | 'end_of_chapter';

/**
 * Grace period before a paused audiobook releases its iOS audioSession,
 * Media Session lock-screen controls, and attached `<audio>` blob URL.
 * Keeps rapid pause/resume (including from Lock Screen / AirPods) instant
 * while preventing hours of lingering background media activity.
 */
export const PLAYER_IDLE_RELEASE_MS = 2 * 60 * 1000; // 2 minutes

const MEDIA_SESSION_ACTIONS: readonly MediaSessionAction[] = [
  'play',
  'pause',
  'seekbackward',
  'seekforward',
  'previoustrack',
  'nexttrack',
];

function setMediaSessionPlaybackState(state: MediaSessionPlaybackState): void {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) {
    return;
  }
  try {
    navigator.mediaSession.playbackState = state;
  } catch {
    // Ignore browser quirks
  }
}

function clearMediaSessionHandlers(): void {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) {
    return;
  }
  const ms = navigator.mediaSession;
  for (const action of MEDIA_SESSION_ACTIONS) {
    try {
      ms.setActionHandler(action, null);
    } catch {
      // Some browsers restrict specific action handlers
    }
  }
}

export interface PlayBookOptions {
  startRecordingId?: string;
  resumeSaved?: boolean;
  expand?: boolean;
}

export interface PlayerContextValue {
  project: BookProject | null;
  chapters: Recording[];
  currentIndex: number;
  currentRecording: Recording | null;
  coverUrl: string | null;
  isPlaying: boolean;
  isLoading: boolean;
  currentTime: number;
  duration: number;
  playbackRate: PlaybackSpeed;
  sleepTimerMode: SleepTimerMode;
  sleepSecondsLeft: number | null;
  isExpanded: boolean;
  error: string | null;

  playBook: (project: BookProject, options?: PlayBookOptions) => Promise<void>;
  playChapter: (
    project: BookProject,
    chapters: Recording[],
    recordingId: string,
    expand?: boolean,
  ) => Promise<void>;
  togglePlayPause: () => Promise<void>;
  seek: (seconds: number) => void;
  skipBy: (deltaSeconds: number) => void;
  nextChapter: () => Promise<void>;
  prevChapter: () => Promise<void>;
  setPlaybackRate: (rate: PlaybackSpeed) => void;
  cyclePlaybackRate: () => void;
  setSleepTimer: (mode: SleepTimerMode) => void;
  expandPlayer: () => void;
  collapsePlayer: () => void;
  closePlayer: () => void;
  clearSavedProgress: (projectId: string) => Promise<void>;
  pauseForRecording: () => void;
  refreshChaptersForProject: (projectId: string) => Promise<void>;
}

const PlayerContext = createContext<PlayerContextValue | null>(null);

export function usePlayer(): PlayerContextValue {
  const ctx = useContext(PlayerContext);
  if (!ctx) {
    throw new Error('usePlayer must be used within PlayerProvider');
  }
  return ctx;
}

interface PlayerProviderProps {
  children: React.ReactNode;
  onProgressUpdated?: (progress: import('../types/models').PlaybackProgress) => void;
  onProgressCleared?: (projectId: string) => void;
  onRecordingHydrated?: (projectId: string) => void;
}

export const PlayerProvider: React.FC<PlayerProviderProps> = ({
  children,
  onProgressUpdated,
  onProgressCleared,
  onRecordingHydrated,
}) => {
  const nav = useOptionalAppNavigation();
  const navRef = useRef(nav);
  navRef.current = nav;

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const coverUrlRef = useRef<string | null>(null);
  const sleepIntervalRef = useRef<number | null>(null);
  const idleReleaseTimerRef = useRef<number | null>(null);
  const lastSavedSecRef = useRef<number>(-10);
  const loadTokenRef = useRef<number>(0);
  const progressOpSeqRef = useRef<Map<string, number>>(new Map());
  const isPlayingRef = useRef<boolean>(false);
  const isAutoPlayLoadingRef = useRef<boolean>(false);
  const isHibernatedRef = useRef<boolean>(false);
  const isReleasingRef = useRef<boolean>(false);
  const mediaSessionActiveRef = useRef<boolean>(false);
  const currentTimeRef = useRef<number>(0);
  const durationRef = useRef<number>(0);
  const onProgressUpdatedRef = useRef(onProgressUpdated);
  onProgressUpdatedRef.current = onProgressUpdated;
  const onProgressClearedRef = useRef(onProgressCleared);
  onProgressClearedRef.current = onProgressCleared;
  const onRecordingHydratedRef = useRef(onRecordingHydrated);
  onRecordingHydratedRef.current = onRecordingHydrated;

  const [project, setProject] = useState<BookProject | null>(null);
  const [chapters, setChapters] = useState<Recording[]>([]);
  const [currentIndex, setCurrentIndex] = useState<number>(-1);
  const [coverUrl, setCoverUrl] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playbackRate, setPlaybackRateState] = useState<PlaybackSpeed>(1);
  const [sleepTimerMode, setSleepTimerModeState] =
    useState<SleepTimerMode>('off');
  const [sleepSecondsLeft, setSleepSecondsLeft] = useState<number | null>(null);
  const [localExpanded, setLocalExpanded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const navHasPlayerOverlay =
    nav?.overlays.some((o) => o.kind === 'player') ?? false;
  const isExpanded = nav
    ? Boolean(navHasPlayerOverlay && project && chapters[currentIndex])
    : localExpanded;

  const requestExpandPlayer = useCallback(() => {
    const currentNav = navRef.current;
    if (currentNav) {
      if (!currentNav.overlays.some((o) => o.kind === 'player')) {
        currentNav.openOverlay({ kind: 'player' });
      }
    } else {
      setLocalExpanded(true);
    }
  }, []);

  const requestCollapsePlayer = useCallback(() => {
    const currentNav = navRef.current;
    if (currentNav) {
      currentNav.closeOverlay('player');
    } else {
      setLocalExpanded(false);
    }
  }, []);

  // Refs for latest state inside DOM audio & Media Session callbacks
  const projectRef = useRef<BookProject | null>(null);
  const chaptersRef = useRef<Recording[]>([]);
  const currentIndexRef = useRef<number>(-1);
  const sleepModeRef = useRef<SleepTimerMode>('off');
  const rateRef = useRef<PlaybackSpeed>(1);

  projectRef.current = project;
  chaptersRef.current = chapters;
  currentIndexRef.current = currentIndex;
  sleepModeRef.current = sleepTimerMode;
  rateRef.current = playbackRate;

  // Refs for Media Session action callbacks (prevents re-registering handlers on every timeupdate)
  const togglePlayPauseRef = useRef<() => Promise<void>>(async () => {});
  const skipByRef = useRef<(deltaSeconds: number) => void>(() => {});
  const prevChapterRef = useRef<() => Promise<void>>(async () => {});
  const nextChapterRef = useRef<() => Promise<void>>(async () => {});

  const ensureAudioElement = useCallback((): HTMLAudioElement => {
    if (!audioRef.current) {
      const el = new Audio();
      el.preload = 'metadata';
      audioRef.current = el;
    }
    return audioRef.current;
  }, []);

  const nextProgressOpSeq = useCallback((projId: string): number => {
    const seq = (progressOpSeqRef.current.get(projId) ?? 0) + 1;
    progressOpSeqRef.current.set(projId, seq);
    return seq;
  }, []);

  const persistProgress = useCallback(
    async (
      projId: string,
      rec: Recording,
      posSec: number,
      durSec: number,
      markCompleted = false,
    ) => {
      const seq = nextProgressOpSeq(projId);
      try {
        const existing = await getPlaybackProgress(projId);
        if (progressOpSeqRef.current.get(projId) !== seq) return;

        const completedSet = new Set(existing?.completedRecordingIds ?? []);
        if (markCompleted) completedSet.add(rec.id);

        const nextProgress = {
          projectId: projId,
          recordingId: rec.id,
          positionSec: Math.max(0, posSec),
          durationSec: Math.max(durSec, rec.durationMs / 1000),
          completedRecordingIds: Array.from(completedSet),
          updatedAt: Date.now(),
        };
        await putPlaybackProgress(nextProgress);
        if (progressOpSeqRef.current.get(projId) !== seq) return;
        onProgressUpdatedRef.current?.(nextProgress);
      } catch {
        // Non-fatal
      }
    },
    [nextProgressOpSeq],
  );

  const clearProgress = useCallback(
    async (projId: string) => {
      const seq = nextProgressOpSeq(projId);
      try {
        await deletePlaybackProgress(projId);
        if (progressOpSeqRef.current.get(projId) !== seq) return;
        onProgressClearedRef.current?.(projId);
      } catch {
        // Non-fatal
      }
    },
    [nextProgressOpSeq],
  );

  const updateMediaSession = useCallback(
    (proj: BookProject | null, rec: Recording | null, artUrl: string | null) => {
      if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) {
        return;
      }
      if (!proj || !rec) {
        try {
          navigator.mediaSession.metadata = null;
        } catch {
          // Ignore browser quirks
        }
        return;
      }
      try {
        if (typeof MediaMetadata !== 'undefined') {
          navigator.mediaSession.metadata = new MediaMetadata({
            title: rec.name,
            artist:
              rec.recordedBy?.trim() ||
              proj.narrator?.trim() ||
              proj.author ||
              'StoryTape',
            album: proj.title,
            artwork: artUrl
              ? [{ src: artUrl, sizes: '512x512', type: 'image/jpeg' }]
              : undefined,
          });
        }
      } catch {
        // Ignore browser quirks
      }
    },
    [],
  );

  const attachMediaSessionHandlers = useCallback(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) {
      return;
    }
    const ms = navigator.mediaSession;
    try {
      ms.setActionHandler('play', () => {
        void togglePlayPauseRef.current();
      });
      ms.setActionHandler('pause', () => {
        void togglePlayPauseRef.current();
      });
      ms.setActionHandler('seekbackward', () => skipByRef.current(-15));
      ms.setActionHandler('seekforward', () => skipByRef.current(15));
      ms.setActionHandler('previoustrack', () => {
        void prevChapterRef.current();
      });
      ms.setActionHandler('nexttrack', () => {
        void nextChapterRef.current();
      });
    } catch {
      // Some browsers restrict specific action handlers
    }
  }, []);

  const activatePlaybackSession = useCallback(
    (proj: BookProject, rec: Recording, artUrl: string | null) => {
      setPlaybackAudioSession();
      mediaSessionActiveRef.current = true;
      attachMediaSessionHandlers();
      updateMediaSession(proj, rec, artUrl);
    },
    [attachMediaSessionHandlers, updateMediaSession],
  );

  const deactivatePlaybackSession = useCallback(() => {
    if (!mediaSessionActiveRef.current) return;
    mediaSessionActiveRef.current = false;
    updateMediaSession(null, null, null);
    setMediaSessionPlaybackState('none');
    clearMediaSessionHandlers();
    resetAudioSessionToAuto();
  }, [updateMediaSession]);

  const clearIdleReleaseTimer = useCallback(() => {
    if (idleReleaseTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(idleReleaseTimerRef.current);
      idleReleaseTimerRef.current = null;
    }
  }, []);

  /**
   * Releases iOS `audioSession`, lock-screen `mediaSession` controls/metadata,
   * and the attached `<audio>` blob URL when playback is stopped, finished,
   * backgrounded while paused, or idle past `PLAYER_IDLE_RELEASE_MS`.
   * When `keepLoadedUi` is true, keeps the loaded chapter & saved position in
   * state so tapping Play seamlessly rehydrates and resumes from the same spot.
   */
  const releaseIdleAudioResources = useCallback(
    (options?: { persist?: boolean; keepLoadedUi?: boolean }) => {
      const shouldPersist = options?.persist !== false;
      const keepLoadedUi = options?.keepLoadedUi !== false;
      clearIdleReleaseTimer();

      const audio = audioRef.current;
      const proj = projectRef.current;
      const rec = chaptersRef.current[currentIndexRef.current] ?? null;

      if (audio && shouldPersist && proj && rec && audio.src && !isHibernatedRef.current) {
        const pos = Number.isFinite(audio.currentTime)
          ? audio.currentTime
          : currentTimeRef.current;
        const dur =
          Number.isFinite(audio.duration) && audio.duration > 0
            ? audio.duration
            : durationRef.current || rec.durationMs / 1000;
        currentTimeRef.current = pos;
        setCurrentTime(pos);
        if (Math.abs(pos - lastSavedSecRef.current) >= 0.5) {
          lastSavedSecRef.current = pos;
          void persistProgress(proj.id, rec, pos, dur);
        }
      }

      isReleasingRef.current = true;
      try {
        if (audio) {
          try {
            audio.pause();
          } catch {
            // Ignore pause errors
          }
          const hasSrcAttr =
            typeof audio.hasAttribute === 'function'
              ? audio.hasAttribute('src')
              : false;
          if (hasSrcAttr || audio.src) {
            try {
              if (typeof audio.removeAttribute === 'function') {
                audio.removeAttribute('src');
              } else {
                audio.src = '';
              }
              if (typeof audio.load === 'function') {
                audio.load();
              }
            } catch {
              // Ignore media teardown quirks
            }
          }
        }
      } finally {
        isReleasingRef.current = false;
      }

      if (objectUrlRef.current) {
        try {
          URL.revokeObjectURL(objectUrlRef.current);
        } catch {
          // Ignore revoke errors
        }
        objectUrlRef.current = null;
      }

      isPlayingRef.current = false;
      setIsPlaying(false);
      isHibernatedRef.current = Boolean(keepLoadedUi && proj && rec);
      deactivatePlaybackSession();
    },
    [clearIdleReleaseTimer, deactivatePlaybackSession, persistProgress],
  );

  const scheduleIdleReleaseTimer = useCallback(() => {
    clearIdleReleaseTimer();
    if (
      typeof window === 'undefined' ||
      isPlayingRef.current ||
      isAutoPlayLoadingRef.current ||
      isHibernatedRef.current ||
      (!mediaSessionActiveRef.current && !objectUrlRef.current)
    ) {
      return;
    }
    idleReleaseTimerRef.current = window.setTimeout(() => {
      idleReleaseTimerRef.current = null;
      if (!isPlayingRef.current && !isAutoPlayLoadingRef.current) {
        releaseIdleAudioResources({ persist: true, keepLoadedUi: true });
      }
    }, PLAYER_IDLE_RELEASE_MS);
  }, [clearIdleReleaseTimer, releaseIdleAudioResources]);

  const loadCoverForProject = useCallback(async (proj: BookProject) => {
    if (coverUrlRef.current) {
      URL.revokeObjectURL(coverUrlRef.current);
      coverUrlRef.current = null;
    }
    if (!proj.hasCover) {
      setCoverUrl(null);
      return null;
    }
    try {
      const blob = await getProjectCover(proj.id);
      if (!blob) {
        setCoverUrl(null);
        return null;
      }
      const url = URL.createObjectURL(blob);
      coverUrlRef.current = url;
      setCoverUrl(url);
      return url;
    } catch {
      setCoverUrl(null);
      return null;
    }
  }, []);

  const loadAndPlayIndex = useCallback(
    async (
      proj: BookProject,
      list: Recording[],
      index: number,
      startOffsetSec = 0,
      autoPlay = true,
    ) => {
      if (index < 0 || index >= list.length) return;
      const loadToken = ++loadTokenRef.current;
      const rec = list[index];
      const audio = ensureAudioElement();

      clearIdleReleaseTimer();
      isHibernatedRef.current = false;
      isAutoPlayLoadingRef.current = autoPlay;

      setError(null);
      setIsLoading(true);
      setProject(proj);
      setChapters(list);
      setCurrentIndex(index);
      const initialDur = rec.durationMs / 1000;
      durationRef.current = initialDur;
      setDuration(initialDur);
      currentTimeRef.current = startOffsetSec;
      setCurrentTime(startOffsetSec);

      let artUrl = coverUrlRef.current;
      if (projectRef.current?.id !== proj.id) {
        artUrl = await loadCoverForProject(proj);
        if (loadTokenRef.current !== loadToken) return;
      }

      try {
        let blob = await getRecordingBlob(rec.id);
        if (loadTokenRef.current !== loadToken) return;
        if (!blob && rec.syncStatus === 'cloud_only') {
          blob = await downloadCloudRecording(rec.id);
          if (loadTokenRef.current !== loadToken) return;
          const refreshed = await listProjectRecordings(proj.id);
          if (loadTokenRef.current !== loadToken) return;
          const hydratedIdx = refreshed.findIndex((r) => r.id === rec.id);
          if (hydratedIdx >= 0) {
            setChapters(refreshed);
            setCurrentIndex(hydratedIdx);
            const hydratedRec = refreshed[hydratedIdx];
            if (hydratedRec.durationMs > 0) {
              const hydratedDur = hydratedRec.durationMs / 1000;
              durationRef.current = hydratedDur;
              setDuration(hydratedDur);
            }
          }
          onRecordingHydratedRef.current?.(proj.id);
        }
        if (!blob) {
          throw new Error(
            'Audio file is missing locally. Connect Google Drive to download it.',
          );
        }

        const prepared = await preparePlayableAudioBlob(blob, rec);
        if (loadTokenRef.current !== loadToken) return;
        if (prepared.repaired) {
          // Persist repaired single-wrapped M4A back to IndexedDB so future plays are instant
          void putRecordingBlob(rec.id, prepared.blob).catch(() => {});
        }
        const playableBlob = prepared.blob;

        if (objectUrlRef.current) {
          URL.revokeObjectURL(objectUrlRef.current);
          objectUrlRef.current = null;
        }
        const url = URL.createObjectURL(playableBlob);
        objectUrlRef.current = url;

        audio.volume = 1;
        audio.src = url;
        audio.playbackRate = rateRef.current;
        audio.load();

        if (startOffsetSec > 0.2) {
          const applySeek = () => {
            try {
              audio.currentTime = Math.min(
                startOffsetSec,
                Number.isFinite(audio.duration) ? Math.max(0, audio.duration - 0.5) : startOffsetSec,
              );
            } catch {
              // Ignore seek before metadata
            }
          };
          if (audio.readyState >= 1) {
            applySeek();
          } else {
            audio.addEventListener('loadedmetadata', applySeek, { once: true });
          }
        }

        lastSavedSecRef.current = startOffsetSec;
        if (autoPlay) {
          activatePlaybackSession(proj, rec, artUrl);
          try {
            await audio.play();
            if (loadTokenRef.current !== loadToken) {
              audio.pause();
              return;
            }
            isPlayingRef.current = true;
            setIsPlaying(true);
            setMediaSessionPlaybackState('playing');
          } catch (playErr) {
            if (loadTokenRef.current !== loadToken) return;
            // If iOS Safari rejects a 32-bit IEEE Float WAV, transparently transcode in memory to 16-bit PCM WAV
            if (isNotSupportedPlaybackError(playErr) && rec.extension === 'wav') {
              const fallbackWav = await transcodeFloatWavForPlayback(playableBlob);
              if (loadTokenRef.current !== loadToken) return;
              if (fallbackWav) {
                if (objectUrlRef.current) {
                  URL.revokeObjectURL(objectUrlRef.current);
                }
                const fallbackUrl = URL.createObjectURL(fallbackWav);
                objectUrlRef.current = fallbackUrl;
                audio.src = fallbackUrl;
                audio.playbackRate = rateRef.current;
                audio.load();
                try {
                  await audio.play();
                  if (loadTokenRef.current !== loadToken) {
                    audio.pause();
                    return;
                  }
                  isPlayingRef.current = true;
                  setIsPlaying(true);
                  setMediaSessionPlaybackState('playing');
                } catch (retryErr) {
                  if (loadTokenRef.current !== loadToken) return;
                  isPlayingRef.current = false;
                  setIsPlaying(false);
                  deactivatePlaybackSession();
                  if (
                    !isNotAllowedPlaybackError(retryErr) &&
                    !isAbortPlaybackError(retryErr)
                  ) {
                    throw retryErr;
                  }
                }
              } else {
                isPlayingRef.current = false;
                setIsPlaying(false);
                deactivatePlaybackSession();
                throw playErr;
              }
            } else {
              isPlayingRef.current = false;
              setIsPlaying(false);
              deactivatePlaybackSession();
              if (
                !isNotAllowedPlaybackError(playErr) &&
                !isAbortPlaybackError(playErr)
              ) {
                throw playErr;
              }
            }
          }
        } else {
          isPlayingRef.current = false;
          setIsPlaying(false);
          deactivatePlaybackSession();
        }
        await persistProgress(proj.id, rec, startOffsetSec, rec.durationMs / 1000);
      } catch (err) {
        if (loadTokenRef.current !== loadToken) return;
        isPlayingRef.current = false;
        setIsPlaying(false);
        deactivatePlaybackSession();
        setError(formatPlaybackErrorMessage(err, rec));
      } finally {
        if (loadTokenRef.current === loadToken) {
          isAutoPlayLoadingRef.current = false;
          setIsLoading(false);
        }
      }
    },
    [
      activatePlaybackSession,
      clearIdleReleaseTimer,
      deactivatePlaybackSession,
      ensureAudioElement,
      loadCoverForProject,
      persistProgress,
    ],
  );

  const playBook = useCallback(
    async (proj: BookProject, options: PlayBookOptions = {}) => {
      const list = await listProjectRecordings(proj.id);
      if (list.length === 0) return;

      let targetIndex = 0;
      let startSec = 0;

      if (options.startRecordingId) {
        const idx = list.findIndex((r) => r.id === options.startRecordingId);
        if (idx >= 0) targetIndex = idx;
      } else if (options.resumeSaved !== false) {
        const saved = await getPlaybackProgress(proj.id);
        if (saved) {
          const idx = list.findIndex((r) => r.id === saved.recordingId);
          if (idx >= 0) {
            targetIndex = idx;
            const recDur = list[idx].durationMs / 1000;
            startSec =
              saved.positionSec < Math.max(0, recDur - 2)
                ? saved.positionSec
                : 0;
          }
        }
      }

      if (options.expand) requestExpandPlayer();
      await loadAndPlayIndex(proj, list, targetIndex, startSec, true);
    },
    [loadAndPlayIndex, requestExpandPlayer],
  );

  const playChapter = useCallback(
    async (
      proj: BookProject,
      list: Recording[],
      recordingId: string,
      expand = false,
    ) => {
      const idx = list.findIndex((r) => r.id === recordingId);
      if (idx < 0) return;
      if (expand) requestExpandPlayer();

      // If tapping currently loaded chapter, toggle play/pause (or rehydrate if hibernated)
      if (
        projectRef.current?.id === proj.id &&
        chaptersRef.current[currentIndexRef.current]?.id === recordingId
      ) {
        const audio = audioRef.current;
        if (audio && audio.src && !isHibernatedRef.current) {
          if (audio.paused) {
            clearIdleReleaseTimer();
            activatePlaybackSession(proj, list[idx], coverUrlRef.current);
            try {
              await audio.play();
              isPlayingRef.current = true;
              setIsPlaying(true);
              setMediaSessionPlaybackState('playing');
            } catch {
              isPlayingRef.current = false;
              setIsPlaying(false);
              deactivatePlaybackSession();
            }
          } else {
            audio.pause();
            isPlayingRef.current = false;
            setIsPlaying(false);
            setMediaSessionPlaybackState('paused');
            scheduleIdleReleaseTimer();
          }
          return;
        }

        // Hibernated paused chapter: rehydrate & resume from exact saved timestamp
        const recDur = durationRef.current || list[idx].durationMs / 1000;
        const endMargin = Math.min(1.5, recDur * 0.1);
        const resumeSec =
          currentTimeRef.current > 0 &&
          currentTimeRef.current < Math.max(0, recDur - endMargin)
            ? currentTimeRef.current
            : 0;
        setPlaybackAudioSession();
        await loadAndPlayIndex(proj, list, idx, resumeSec, true);
        return;
      }

      setPlaybackAudioSession();
      await loadAndPlayIndex(proj, list, idx, 0, true);
    },
    [
      activatePlaybackSession,
      clearIdleReleaseTimer,
      deactivatePlaybackSession,
      loadAndPlayIndex,
      requestExpandPlayer,
      scheduleIdleReleaseTimer,
    ],
  );

  const togglePlayPause = useCallback(async () => {
    const proj = projectRef.current;
    const list = chaptersRef.current;
    const idx = currentIndexRef.current;
    const rec = list[idx];
    if (!proj || !rec) return;

    const audio = audioRef.current;
    // If audio element was detached during idle/background hibernation, rehydrate transparently
    if (!audio || !audio.src || isHibernatedRef.current) {
      const recDur = durationRef.current || rec.durationMs / 1000;
      const endMargin = Math.min(1.5, recDur * 0.1);
      const resumeSec =
        currentTimeRef.current > 0 &&
        currentTimeRef.current < Math.max(0, recDur - endMargin)
          ? currentTimeRef.current
          : 0;
      setPlaybackAudioSession();
      await loadAndPlayIndex(proj, list, idx, resumeSec, true);
      return;
    }

    audio.volume = 1;
    if (audio.paused) {
      clearIdleReleaseTimer();
      activatePlaybackSession(proj, rec, coverUrlRef.current);
      try {
        await audio.play();
        setError(null);
        isPlayingRef.current = true;
        setIsPlaying(true);
        setMediaSessionPlaybackState('playing');
      } catch (err) {
        isPlayingRef.current = false;
        setIsPlaying(false);
        deactivatePlaybackSession();
        if (isAbortPlaybackError(err)) {
          return;
        }
        setError(
          formatPlaybackErrorMessage(err, rec),
        );
      }
    } else {
      audio.pause();
      isPlayingRef.current = false;
      setIsPlaying(false);
      setMediaSessionPlaybackState('paused');
      const pos = Number.isFinite(audio.currentTime)
        ? audio.currentTime
        : currentTimeRef.current;
      currentTimeRef.current = pos;
      lastSavedSecRef.current = pos;
      void persistProgress(proj.id, rec, pos, audio.duration || rec.durationMs / 1000);
      scheduleIdleReleaseTimer();
    }
  }, [
    activatePlaybackSession,
    clearIdleReleaseTimer,
    deactivatePlaybackSession,
    loadAndPlayIndex,
    persistProgress,
    scheduleIdleReleaseTimer,
  ]);

  const seek = useCallback((seconds: number) => {
    const audio = audioRef.current;
    if (!audio && !projectRef.current) return;
    const safeSec = Number.isFinite(seconds) ? seconds : 0;
    const maxDur =
      audio && !isHibernatedRef.current && Number.isFinite(audio.duration) && audio.duration > 0
        ? audio.duration
        : durationRef.current;
    const clamped = Math.max(0, Math.min(safeSec, Math.max(0, maxDur)));
    if (audio && !isHibernatedRef.current && audio.src) {
      try {
        audio.currentTime = clamped;
      } catch {
        // Ignore if media not ready
      }
    }
    currentTimeRef.current = clamped;
    setCurrentTime(clamped);
    if (!isPlayingRef.current && !isHibernatedRef.current && mediaSessionActiveRef.current) {
      scheduleIdleReleaseTimer();
    }
  }, [scheduleIdleReleaseTimer]);

  const skipBy = useCallback(
    (deltaSeconds: number) => {
      const audio = audioRef.current;
      const now =
        audio && !isHibernatedRef.current && audio.src
          ? audio.currentTime
          : currentTimeRef.current;
      seek(now + deltaSeconds);
    },
    [seek],
  );

  const nextChapter = useCallback(async () => {
    const proj = projectRef.current;
    const list = chaptersRef.current;
    const idx = currentIndexRef.current;
    if (!proj || idx < 0 || idx + 1 >= list.length) return;
    await loadAndPlayIndex(proj, list, idx + 1, 0, true);
  }, [loadAndPlayIndex]);

  const prevChapter = useCallback(async () => {
    const proj = projectRef.current;
    const list = chaptersRef.current;
    const idx = currentIndexRef.current;
    const audio = audioRef.current;
    if (!proj || idx < 0) return;
    // Standard audiobook behavior: if > 3s into chapter, restart chapter; otherwise go previous
    const pos =
      audio && !isHibernatedRef.current && audio.src
        ? audio.currentTime
        : currentTimeRef.current;
    if (pos > 3) {
      seek(0);
      return;
    }
    if (idx > 0) {
      await loadAndPlayIndex(proj, list, idx - 1, 0, true);
    } else {
      seek(0);
    }
  }, [loadAndPlayIndex, seek]);

  togglePlayPauseRef.current = togglePlayPause;
  skipByRef.current = skipBy;
  prevChapterRef.current = prevChapter;
  nextChapterRef.current = nextChapter;

  const setPlaybackRate = useCallback((rate: PlaybackSpeed) => {
    setPlaybackRateState(rate);
    if (audioRef.current) {
      audioRef.current.playbackRate = rate;
    }
  }, []);

  const cyclePlaybackRate = useCallback(() => {
    const idx = PLAYBACK_SPEEDS.indexOf(rateRef.current);
    const next = PLAYBACK_SPEEDS[(idx + 1) % PLAYBACK_SPEEDS.length];
    setPlaybackRate(next);
  }, [setPlaybackRate]);

  const clearSleepInterval = useCallback(() => {
    if (sleepIntervalRef.current !== null) {
      window.clearInterval(sleepIntervalRef.current);
      sleepIntervalRef.current = null;
    }
  }, []);

  const setSleepTimer = useCallback(
    (mode: SleepTimerMode) => {
      if (mode !== 'off' && chaptersRef.current.length === 0) return;
      clearSleepInterval();
      setSleepTimerModeState(mode);
      if (audioRef.current) audioRef.current.volume = 1;

      if (mode === 'off' || mode === 'end_of_chapter') {
        setSleepSecondsLeft(null);
        return;
      }

      const minutes = mode === '10m' ? 10 : mode === '15m' ? 15 : 30;
      let remaining = minutes * 60;
      setSleepSecondsLeft(remaining);

      sleepIntervalRef.current = window.setInterval(() => {
        remaining -= 1;
        setSleepSecondsLeft(Math.max(0, remaining));

        // Gentle 3-second volume fade-out for bedtime stories
        if (audioRef.current && remaining <= 3 && remaining > 0) {
          audioRef.current.volume = Math.max(0.05, remaining / 3);
        }

        if (remaining <= 0) {
          loadTokenRef.current += 1;
          isAutoPlayLoadingRef.current = false;
          clearSleepInterval();
          setSleepTimerModeState('off');
          setSleepSecondsLeft(null);
          if (audioRef.current) {
            audioRef.current.volume = 1;
          }
          // Release iOS audioSession + lock-screen mediaSession so bedtime timers
          // never leave a background audio session alive overnight.
          releaseIdleAudioResources({ persist: true, keepLoadedUi: true });
        }
      }, 1000);
    },
    [clearSleepInterval, releaseIdleAudioResources],
  );

  const pauseForRecording = useCallback(() => {
    loadTokenRef.current += 1;
    isAutoPlayLoadingRef.current = false;
    clearSleepInterval();
    if (mediaSessionActiveRef.current || objectUrlRef.current || isPlayingRef.current) {
      releaseIdleAudioResources({ persist: true, keepLoadedUi: true });
    }
    setLocalExpanded(false);
  }, [clearSleepInterval, releaseIdleAudioResources]);

  const closePlayer = useCallback(() => {
    loadTokenRef.current += 1;
    isAutoPlayLoadingRef.current = false;
    clearSleepInterval();
    releaseIdleAudioResources({ persist: false, keepLoadedUi: false });
    setProject(null);
    setChapters([]);
    setCurrentIndex(-1);
    setIsLoading(false);
    currentTimeRef.current = 0;
    durationRef.current = 0;
    setCurrentTime(0);
    setDuration(0);
    setLocalExpanded(false);
    setSleepTimerModeState('off');
    setSleepSecondsLeft(null);
    setError(null);
    if (navRef.current?.overlays.some((o) => o.kind === 'player')) {
      navRef.current.closeOverlay('player');
    }
  }, [clearSleepInterval, releaseIdleAudioResources]);

  const clearSavedProgress = useCallback(
    async (projId: string) => {
      if (projectRef.current?.id === projId) {
        closePlayer();
      }
      await clearProgress(projId);
    },
    [clearProgress, closePlayer],
  );

  const refreshChaptersForProject = useCallback(async (projId: string) => {
    if (projectRef.current?.id !== projId) return;
    const prevProj = projectRef.current;
    const currentRecId = chaptersRef.current[currentIndexRef.current]?.id;
    const [latestProj, updated] = await Promise.all([
      getProject(projId),
      listProjectRecordings(projId),
    ]);
    if (projectRef.current?.id !== projId) return;
    if (!latestProj) {
      closePlayer();
      return;
    }

    setProject(latestProj);
    setChapters(updated);

    const coverChanged =
      prevProj.hasCover !== latestProj.hasCover ||
      prevProj.coverUpdatedAt !== latestProj.coverUpdatedAt ||
      prevProj.driveCoverFileId !== latestProj.driveCoverFileId;
    const artUrl = coverChanged
      ? await loadCoverForProject(latestProj)
      : coverUrlRef.current;
    if (projectRef.current?.id !== projId) return;

    if (currentRecId) {
      const nextIdx = updated.findIndex((r) => r.id === currentRecId);
      if (nextIdx >= 0) {
        setCurrentIndex(nextIdx);
        // Only refresh lock-screen metadata when an audio session is actually active
        if (mediaSessionActiveRef.current) {
          updateMediaSession(latestProj, updated[nextIdx], artUrl);
        }
      } else {
        closePlayer();
      }
    }
  }, [closePlayer, loadCoverForProject, updateMediaSession]);

  // Attach persistent HTMLAudioElement listeners
  useEffect(() => {
    const audio = ensureAudioElement();

    const onTimeUpdate = () => {
      if (isReleasingRef.current || isHibernatedRef.current) return;
      currentTimeRef.current = audio.currentTime;
      setCurrentTime(audio.currentTime);
      if (audio.ended) return;
      const proj = projectRef.current;
      const rec = chaptersRef.current[currentIndexRef.current];
      if (proj && rec && Math.abs(audio.currentTime - lastSavedSecRef.current) >= 3) {
        lastSavedSecRef.current = audio.currentTime;
        void persistProgress(
          proj.id,
          rec,
          audio.currentTime,
          Number.isFinite(audio.duration) ? audio.duration : rec.durationMs / 1000,
        );
      }
    };

    const onLoadedMetadata = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        durationRef.current = audio.duration;
        setDuration(audio.duration);
      }
    };

    const onPlay = () => {
      if (isReleasingRef.current) return;
      clearIdleReleaseTimer();
      isPlayingRef.current = true;
      setIsPlaying(true);
      setMediaSessionPlaybackState('playing');
    };

    const onPause = () => {
      if (isReleasingRef.current) return;
      isPlayingRef.current = false;
      setIsPlaying(false);
      if (!audio.ended && !isAutoPlayLoadingRef.current) {
        setMediaSessionPlaybackState('paused');
        scheduleIdleReleaseTimer();
      }
    };

    const onEnded = () => {
      const proj = projectRef.current;
      const list = chaptersRef.current;
      const idx = currentIndexRef.current;
      const finishedRec = list[idx];
      const isLastChapter = idx < 0 || idx + 1 >= list.length;

      if (proj && finishedRec) {
        if (isLastChapter) {
          void clearProgress(proj.id);
        } else {
          void persistProgress(
            proj.id,
            finishedRec,
            finishedRec.durationMs / 1000,
            finishedRec.durationMs / 1000,
            true,
          );
        }
      }

      if (sleepModeRef.current === 'end_of_chapter') {
        loadTokenRef.current += 1;
        isAutoPlayLoadingRef.current = false;
        setSleepTimerModeState('off');
        setSleepSecondsLeft(null);
        releaseIdleAudioResources({ persist: false, keepLoadedUi: true });
        return;
      }

      if (proj && !isLastChapter) {
        void loadAndPlayIndex(proj, list, idx + 1, 0, true);
      } else {
        loadTokenRef.current += 1;
        isAutoPlayLoadingRef.current = false;
        releaseIdleAudioResources({ persist: false, keepLoadedUi: true });
      }
    };

    audio.addEventListener('timeupdate', onTimeUpdate);
    audio.addEventListener('loadedmetadata', onLoadedMetadata);
    audio.addEventListener('play', onPlay);
    audio.addEventListener('pause', onPause);
    audio.addEventListener('ended', onEnded);

    return () => {
      audio.removeEventListener('timeupdate', onTimeUpdate);
      audio.removeEventListener('loadedmetadata', onLoadedMetadata);
      audio.removeEventListener('play', onPlay);
      audio.removeEventListener('pause', onPause);
      audio.removeEventListener('ended', onEnded);
    };
  }, [
    clearIdleReleaseTimer,
    clearProgress,
    ensureAudioElement,
    loadAndPlayIndex,
    persistProgress,
    releaseIdleAudioResources,
    scheduleIdleReleaseTimer,
  ]);

  // Immediately release idle/paused audio & media session when backgrounding the PWA
  // (never interrupts active lock-screen audiobook listening or an in-flight Play tap).
  useEffect(() => {
    if (typeof document === 'undefined' && typeof window === 'undefined') {
      return;
    }
    const releaseIfBackgroundIdle = () => {
      if (isPlayingRef.current || isAutoPlayLoadingRef.current) {
        return;
      }
      if (mediaSessionActiveRef.current || objectUrlRef.current) {
        releaseIdleAudioResources({ persist: true, keepLoadedUi: true });
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        releaseIfBackgroundIdle();
      }
    };
    document?.addEventListener('visibilitychange', onVisibilityChange);
    window?.addEventListener('pagehide', releaseIfBackgroundIdle);
    return () => {
      document?.removeEventListener('visibilitychange', onVisibilityChange);
      window?.removeEventListener('pagehide', releaseIfBackgroundIdle);
    };
  }, [releaseIdleAudioResources]);

  // Cleanup URLs, timers & OS audio/media sessions on unmount
  useEffect(() => {
    return () => {
      clearSleepInterval();
      clearIdleReleaseTimer();
      releaseIdleAudioResources({ persist: false, keepLoadedUi: false });
      if (coverUrlRef.current) {
        URL.revokeObjectURL(coverUrlRef.current);
        coverUrlRef.current = null;
      }
    };
  }, [clearIdleReleaseTimer, clearSleepInterval, releaseIdleAudioResources]);

  const currentRecording =
    currentIndex >= 0 && currentIndex < chapters.length
      ? chapters[currentIndex]
      : null;

  const value = useMemo<PlayerContextValue>(
    () => ({
      project,
      chapters,
      currentIndex,
      currentRecording,
      coverUrl,
      isPlaying,
      isLoading,
      currentTime,
      duration,
      playbackRate,
      sleepTimerMode,
      sleepSecondsLeft,
      isExpanded,
      error,
      playBook,
      playChapter,
      togglePlayPause,
      seek,
      skipBy,
      nextChapter,
      prevChapter,
      setPlaybackRate,
      cyclePlaybackRate,
      setSleepTimer,
      expandPlayer: () => {
        if (chaptersRef.current.length > 0) requestExpandPlayer();
      },
      collapsePlayer: requestCollapsePlayer,
      closePlayer,
      clearSavedProgress,
      pauseForRecording,
      refreshChaptersForProject,
    }),
    [
      project,
      chapters,
      currentIndex,
      currentRecording,
      coverUrl,
      isPlaying,
      isLoading,
      currentTime,
      duration,
      playbackRate,
      sleepTimerMode,
      sleepSecondsLeft,
      isExpanded,
      error,
      playBook,
      playChapter,
      togglePlayPause,
      seek,
      skipBy,
      nextChapter,
      prevChapter,
      setPlaybackRate,
      cyclePlaybackRate,
      setSleepTimer,
      requestExpandPlayer,
      requestCollapsePlayer,
      closePlayer,
      clearSavedProgress,
      pauseForRecording,
      refreshChaptersForProject,
    ],
  );

  return (
    <PlayerContext.Provider value={value}>{children}</PlayerContext.Provider>
  );
};
