import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Bell,
  Check,
  Mic,
  Moon,
  Pause,
  Play,
  Scissors,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import type {
  AppSettings,
  BookProject,
  Recording,
} from '../types/models';
import {
  type CodecCapabilities,
  formatQualitySummaryPill,
  probeAudioCapabilities,
} from '../audio/qualityPresets';
import {
  RecordingEngine,
  type StudioSnapshot,
} from '../audio/recordingEngine';
import type { RecordingQualityReport } from '../audio/recordingQualityAnalyzer';
import { formatDurationMs } from '../utils/format';
import { routesEqual } from '../navigation/appHistory';
import { useOptionalAppNavigation } from '../navigation/AppNavigationContext';
import { useConfirm } from '../components/ConfirmDialogContext';
import { RecordingQualitySheet } from '../components/RecordingQualitySheet';
import { SaveRecordingSheet } from '../components/SaveRecordingSheet';
import { WaveformCanvas } from '../components/WaveformCanvas';
import {
  type ChapterTitleDetectionResult,
  detectChapterTitleFromPcm,
  EARLY_CHAPTER_TITLE_OPENING_WINDOW_MS,
  getEarlyTitleTriggerMs,
  isZeroDownloadBuiltInAudioAiReady,
} from '../ai/chapterTitleIntelligence';
import { extractOpeningSpeechSnippet } from '../ai/openingAudioSnippet';
import {
  getOnDeviceAiCacheSummary,
  subscribeModelDownloadState,
} from '../ai/whisperWorkerClient';
import './RecordingStudioView.css';

export interface SavedStudioRecording {
  name: string;
  notes: string;
  blob: Blob;
  mimeType: string;
  extension: Recording['extension'];
  durationMs: number;
  sampleRate: number;
  bitrateKbps?: number;
  bitDepth?: number;
  channels: Recording['channels'];
  deviceLabel: string;
  peaks: number[];
  localMaster?: {
    blob: Blob;
    sampleRate: number;
    bitDepth: 32;
    channels: Recording['channels'];
  };
}

interface RecordingStudioViewProps {
  project: BookProject;
  existingRecordingCount: number;
  settings: AppSettings;
  resumeDraftId?: string | null;
  onOpenSettings: () => void;
  onEnableAutoChapterTitle?: () => void;
  onExit: () => void;
  onToast: (message: string) => void;
  onRecordingSaved: (result: SavedStudioRecording) => Promise<void>;
  engineFactory?: (projectId: string) => RecordingEngine;
}

export const RecordingStudioView: React.FC<RecordingStudioViewProps> = ({
  project,
  existingRecordingCount,
  settings,
  resumeDraftId,
  onOpenSettings,
  onEnableAutoChapterTitle,
  onExit,
  onToast,
  onRecordingSaved,
  engineFactory,
}) => {
  const confirm = useConfirm();
  const nav = useOptionalAppNavigation();
  const navRef = useRef(nav);
  navRef.current = nav;

  const engineRef = useRef<RecordingEngine | null>(null);
  if (!engineRef.current) {
    engineRef.current = engineFactory
      ? engineFactory(project.id)
      : new RecordingEngine(project.id, project.title);
  }

  const [snap, setSnap] = useState<StudioSnapshot>(() =>
    engineRef.current!.getSnapshot(),
  );
  const [caps, setCaps] = useState<CodecCapabilities | null>(null);
  const [studioError, setStudioError] = useState<string | null>(null);
  const [isStartingMic, setIsStartingMic] = useState(false);

  // OLED Blackout Mode (pocket/bedtime zero-glare shield while recording)
  const [blackoutActive, setBlackoutActive] = useState(false);
  const [blackoutWakeArmed, setBlackoutWakeArmed] = useState(false);
  const blackoutWakeTimerRef = useRef<number | null>(null);

  // Page-turn chime visual ring feedback
  const [chimeRinging, setChimeRinging] = useState(false);
  const [chimePreviewCount, setChimePreviewCount] = useState(0);
  const chimeRingTimerRef = useRef<number | null>(null);

  // Modals & non-blocking live quality monitor sheet
  const [qualityReport, setQualityReport] =
    useState<RecordingQualityReport | null>(null);
  const [qualitySheetOpen, setQualitySheetOpen] = useState(false);
  const qualityReportRef = useRef<RecordingQualityReport | null>(null);
  const qualitySheetOpenRef = useRef(false);
  qualitySheetOpenRef.current = qualitySheetOpen;

  const [saveOpen, setSaveOpen] = useState(false);
  const [saveKeepMaster, setSaveKeepMaster] = useState(settings.keepLocalMaster);
  const [isSaving, setIsSaving] = useState(false);
  const [encodeProgress, setEncodeProgress] = useState(0);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [confirmExitOpen, setConfirmExitOpen] = useState(false);

  // Early background on-device chapter title recognition (cached/built-in only, >= 12s)
  const [earlyTitle, setEarlyTitle] = useState<{
    status: 'idle' | 'analyzing' | 'done';
    result: ChapterTitleDetectionResult | null;
  }>({ status: 'idle', result: null });
  const earlyEligibleRef = useRef(false);
  const earlyStartedRef = useRef(false);
  const earlyLastProbeMsRef = useRef(0);
  const earlyEpochRef = useRef(0);
  const earlyAbortRef = useRef<AbortController | null>(null);
  const earlyPromiseRef = useRef<Promise<ChapterTitleDetectionResult> | null>(
    null,
  );
  const earlyResultRef = useRef<ChapterTitleDetectionResult | null>(null);
  const earlyContextRef = useRef({
    projectTitle: project.title,
    projectLanguage: project.language,
    nextChapterNumber: existingRecordingCount + 1,
    modelTier: settings.autoChapterTitleModel,
  });
  earlyContextRef.current = {
    projectTitle: project.title,
    projectLanguage: project.language,
    nextChapterNumber: existingRecordingCount + 1,
    modelTier: settings.autoChapterTitleModel,
  };

  const resetEarlyRecognition = useCallback(() => {
    earlyEpochRef.current += 1;
    if (earlyAbortRef.current) {
      earlyAbortRef.current.abort();
      earlyAbortRef.current = null;
    }
    earlyStartedRef.current = false;
    earlyLastProbeMsRef.current = 0;
    earlyPromiseRef.current = null;
    earlyResultRef.current = null;
    setEarlyTitle((prev) =>
      prev.status === 'idle' && prev.result === null
        ? prev
        : { status: 'idle', result: null },
    );
  }, []);

  const triggerEarlyBackgroundRecognition = useCallback(() => {
    if (earlyStartedRef.current || !earlyEligibleRef.current) return;
    const now = performance.now();
    if (now - earlyLastProbeMsRef.current < 400) return;
    earlyLastProbeMsRef.current = now;

    const engine = engineRef.current;
    if (!engine) return;
    const opening = engine.extractOpeningAudio(25);
    if (!opening) return;

    // Wait until actual speech has started AND enough post-speech audio is captured
    // (avoids misfiring with `no_speech` during leading room silence or page turns).
    const triggerSec = getEarlyTitleTriggerMs() / 1000;
    const minSpeechSnippetSec = Math.min(10, triggerSec);
    const probeSnippet = extractOpeningSpeechSnippet(
      opening.channels,
      opening.sampleRate,
    );
    if (!probeSnippet.hasSpeech || probeSnippet.durationSec < minSpeechSnippetSec) {
      return;
    }

    earlyStartedRef.current = true;
    const epoch = earlyEpochRef.current + 1;
    earlyEpochRef.current = epoch;
    const controller = new AbortController();
    earlyAbortRef.current = controller;
    setEarlyTitle({ status: 'analyzing', result: null });

    const ctx = earlyContextRef.current;
    const promise = detectChapterTitleFromPcm(
      {
        channels: opening.channels,
        sampleRate: opening.sampleRate,
        bookTitle: ctx.projectTitle,
        bookLanguage: ctx.projectLanguage,
        nextChapterNumber: ctx.nextChapterNumber,
        modelTier: ctx.modelTier,
      },
      { signal: controller.signal },
    );
    earlyPromiseRef.current = promise;

    void promise
      .then((res) => {
        if (controller.signal.aborted || earlyEpochRef.current !== epoch) return;
        earlyPromiseRef.current = null;
        earlyResultRef.current = res;
        setEarlyTitle({ status: 'done', result: res });
      })
      .catch(() => {
        if (controller.signal.aborted || earlyEpochRef.current !== epoch) return;
        earlyPromiseRef.current = null;
        setEarlyTitle({ status: 'idle', result: null });
      });
  }, []);

  const triggerEarlyRef = useRef(triggerEarlyBackgroundRecognition);
  triggerEarlyRef.current = triggerEarlyBackgroundRecognition;

  // Pure local eligibility probe (zero network): only run during active recording
  // if Built-in AI is ready OR the selected Whisper tier is already cached offline.
  useEffect(() => {
    let cancelled = false;
    if (settings.autoChapterTitle === 'off') {
      earlyEligibleRef.current = false;
      resetEarlyRecognition();
      return;
    }
    const checkEligibility = () => {
      void Promise.all([
        isZeroDownloadBuiltInAudioAiReady(project.language).catch(() => false),
        getOnDeviceAiCacheSummary()
          .then((s) => Boolean(s.tiers[settings.autoChapterTitleModel]?.cached))
          .catch(() => false),
      ]).then(([builtInReady, tierCached]) => {
        if (cancelled) return;
        earlyEligibleRef.current = builtInReady || tierCached;
      });
    };
    checkEligibility();
    const unsubDownload = subscribeModelDownloadState((next) => {
      if (next.status === 'ready') {
        checkEligibility();
      }
    });
    return () => {
      cancelled = true;
      unsubDownload();
    };
  }, [
    project.language,
    resetEarlyRecognition,
    settings.autoChapterTitle,
    settings.autoChapterTitleModel,
  ]);

  const saveTransientIdRef = useRef<string | null>(null);
  const exitingRef = useRef(false);
  const timerElRef = useRef<HTMLDivElement | null>(null);
  const blackoutTimerElRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    void probeAudioCapabilities().then(setCaps);
  }, []);

  useEffect(() => {
    if (snap.phase !== 'recording' && blackoutActive) {
      setBlackoutActive(false);
      setBlackoutWakeArmed(false);
    }
  }, [blackoutActive, snap.phase]);

  useEffect(() => {
    return () => {
      if (blackoutWakeTimerRef.current !== null) {
        window.clearTimeout(blackoutWakeTimerRef.current);
      }
      if (chimeRingTimerRef.current !== null) {
        window.clearTimeout(chimeRingTimerRef.current);
      }
      if (earlyAbortRef.current) {
        earlyAbortRef.current.abort();
        earlyAbortRef.current = null;
      }
      saveTransientIdRef.current = null;
    };
  }, []);

  const triggerChimeVisualPulse = useCallback(() => {
    setChimeRinging(true);
    if (chimeRingTimerRef.current !== null) {
      window.clearTimeout(chimeRingTimerRef.current);
    }
    chimeRingTimerRef.current = window.setTimeout(() => {
      chimeRingTimerRef.current = null;
      setChimeRinging(false);
    }, 420);
  }, []);

  const handlePageTurnChime = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return;
    const currentPhase = engine.getSnapshot().phase;
    if (currentPhase === 'recording') {
      const triggered = engine.triggerPageTurnChime();
      if (triggered) {
        triggerChimeVisualPulse();
        try {
          if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
            navigator.vibrate(15);
          }
        } catch {
          // Haptic vibration optional
        }
      }
    } else if (currentPhase === 'idle') {
      triggerChimeVisualPulse();
      setChimePreviewCount((c) => c + 1);
      void engine.previewPageTurnChime();
    }
  }, [triggerChimeVisualPulse]);

  useEffect(() => {
    if (saveOpen || confirmExitOpen || qualitySheetOpen || blackoutActive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      if (e.key !== 'd' && e.key !== 'D') return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      const phase = engineRef.current?.getSnapshot().phase;
      if (phase === 'recording' || phase === 'idle') {
        e.preventDefault();
        handlePageTurnChime();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    blackoutActive,
    confirmExitOpen,
    handlePageTurnChime,
    qualitySheetOpen,
    saveOpen,
  ]);

  const handleBlackoutTap = () => {
    if (blackoutWakeArmed) {
      if (blackoutWakeTimerRef.current !== null) {
        window.clearTimeout(blackoutWakeTimerRef.current);
        blackoutWakeTimerRef.current = null;
      }
      setBlackoutWakeArmed(false);
      setBlackoutActive(false);
      return;
    }
    setBlackoutWakeArmed(true);
    if (blackoutWakeTimerRef.current !== null) {
      window.clearTimeout(blackoutWakeTimerRef.current);
    }
    blackoutWakeTimerRef.current = window.setTimeout(() => {
      blackoutWakeTimerRef.current = null;
      setBlackoutWakeArmed(false);
    }, 2500);
  };

  // Subscribe once for the lifetime of the view; dispose only on true unmount
  useEffect(() => {
    const engine = engineRef.current!;
    const unsub = engine.subscribe(setSnap);
    const unsubTime = engine.subscribeTime((playheadMs) => {
      if (timerElRef.current) {
        const tenthsText = formatDurationMs(playheadMs, { showTenths: true });
        if (timerElRef.current.textContent !== tenthsText) {
          timerElRef.current.textContent = tenthsText;
        }
      }
      if (blackoutTimerElRef.current) {
        const secText = formatDurationMs(playheadMs);
        if (blackoutTimerElRef.current.textContent !== secText) {
          blackoutTimerElRef.current.textContent = secText;
        }
      }
      if (
        !earlyStartedRef.current &&
        earlyEligibleRef.current &&
        playheadMs >= getEarlyTitleTriggerMs() &&
        engine.getSnapshot().phase === 'recording'
      ) {
        triggerEarlyRef.current();
      }
    });
    const unsubQuality = engine.subscribeQuality((next) => {
      const prev = qualityReportRef.current;
      qualityReportRef.current = next;
      // Zero steady-state React re-renders while sheet is closed and pill text/status is unchanged
      if (
        qualitySheetOpenRef.current ||
        next === null ||
        prev === null ||
        next.status !== prev.status ||
        next.shortLabel !== prev.shortLabel ||
        next.glitchEvents.length !== prev.glitchEvents.length
      ) {
        setQualityReport(next);
      }
    });
    return () => {
      unsubQuality();
      unsubTime();
      unsub();
      void engine.dispose();
    };
  }, []);

  // Load recoverable draft separately without tearing down engine subscriptions
  useEffect(() => {
    if (!resumeDraftId) return;
    resetEarlyRecognition();
    void engineRef.current?.loadDraft(resumeDraftId);
  }, [resumeDraftId, resetEarlyRecognition]);

  const hasUnsaved = snap.durationMs > 0 || snap.phase === 'recording';

  const guardStateRef = useRef({
    hasUnsaved,
    isSaving,
    blackoutActive,
    qualitySheetOpen,
    confirmExitOpen,
    saveOpen,
  });
  guardStateRef.current = {
    hasUnsaved,
    isSaving,
    blackoutActive,
    qualitySheetOpen,
    confirmExitOpen,
    saveOpen,
  };

  // Warn before accidental browser refresh/close while audio is unsaved
  useEffect(() => {
    if (!hasUnsaved) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [hasUnsaved]);

  // Intercept mobile swipe-back while audio is unsaved or encoding (ADR-12)
  useEffect(() => {
    if (!nav) return;
    return nav.registerBackGuard({
      shouldBlock: (current, target) => {
        if (exitingRef.current) return false;
        const st = guardStateRef.current;
        // Never allow back navigation to interrupt an active encode/save
        if (st.isSaving) return true;
        // Only intercept attempts to leave the recording route itself (allow overlay/sheet pops)
        if (
          st.hasUnsaved &&
          current.route.view === 'record' &&
          !routesEqual(current.route, target.route)
        ) {
          return true;
        }
        return false;
      },
      onBlocked: () => {
        const st = guardStateRef.current;
        if (st.isSaving) return;
        if (st.qualitySheetOpen) {
          setQualitySheetOpen(false);
          return;
        }
        if (st.confirmExitOpen) {
          setConfirmExitOpen(false);
          return;
        }
        if (st.blackoutActive) {
          setBlackoutWakeArmed(false);
          setBlackoutActive(false);
          return;
        }
        void engineRef.current?.pauseForStopPrompt().then(() => {
          setConfirmExitOpen(true);
        });
      },
    });
  }, [nav]);

  const isScrubbedBack =
    snap.phase === 'paused' &&
    snap.durationMs > 0 &&
    snap.durationMs - snap.playheadMs > 300;

  const specSummary = useMemo(() => {
    const qText = formatQualitySummaryPill(settings.audioQuality, caps);
    const micLabel =
      snap.activeDeviceLabel ||
      settings.audioDevice.deviceLabel ||
      'Default Mic';
    const shortMic =
      micLabel.length > 22 ? `${micLabel.slice(0, 21)}…` : micLabel;
    return `${qText} · ${shortMic}`;
  }, [caps, settings.audioDevice.deviceLabel, settings.audioQuality, snap.activeDeviceLabel]);

  const defaultRecordingName = `Chapter ${existingRecordingCount + 1}`;

  const handleBigRecordPauseClick = async () => {
    if (isStartingMic) return;
    setStudioError(null);
    const engine = engineRef.current!;
    try {
      if (snap.phase === 'recording') {
        await engine.pause();
      } else {
        setIsStartingMic(true);
        const feedback = await engine.startOrResumeFromEnd(
          settings.audioDevice,
          settings.audioQuality,
          settings.keepScreenAwake,
          { backgroundKeepalive: settings.backgroundRecordingKeepalive },
        );
        if (feedback.usedFallbackDevice && feedback.fallbackReason) {
          onToast(feedback.fallbackReason);
        }
      }
    } catch (err) {
      setStudioError(
        err instanceof Error
          ? err.message
          : 'Could not access microphone. Check browser permissions.',
      );
    } finally {
      setIsStartingMic(false);
    }
  };

  const handlePunchIn = async () => {
    setStudioError(null);
    const engine = engineRef.current!;
    const punchStartMs = snap.playheadMs;
    try {
      const res = await engine.punchInFromPlayhead(
        settings.audioDevice,
        settings.audioQuality,
        settings.keepScreenAwake,
        { backgroundKeepalive: settings.backgroundRecordingKeepalive },
      );
      if (punchStartMs < EARLY_CHAPTER_TITLE_OPENING_WINDOW_MS) {
        resetEarlyRecognition();
      }
      if (res.usedFallbackDevice && res.fallbackReason) {
        onToast(res.fallbackReason);
      } else {
        onToast(`Re-recording from ${formatDurationMs(punchStartMs)}`);
      }
    } catch (err) {
      setStudioError(
        err instanceof Error ? err.message : 'Could not resume microphone.',
      );
    }
  };

  const handleUndoTrim = async () => {
    const ok = await engineRef.current!.undoLastTrim();
    if (ok) {
      resetEarlyRecognition();
      onToast('Restored trimmed audio');
    }
  };

  const openSaveSheet = () => {
    setSaveKeepMaster(settings.keepLocalMaster);
    setSaveError(null);
    setEncodeProgress(0);
    setSaveOpen(true);
    if (navRef.current && !saveTransientIdRef.current) {
      saveTransientIdRef.current = navRef.current.pushTransient(
        'studio-save',
        () => {
          saveTransientIdRef.current = null;
          if (engineRef.current?.getSnapshot().phase === 'playing') {
            engineRef.current.pausePreview();
          }
          setSaveOpen(false);
        },
      );
    }
  };

  const closeSaveSheet = () => {
    if (snap.phase === 'playing') {
      engineRef.current!.pausePreview();
    }
    setSaveOpen(false);
    const id = saveTransientIdRef.current;
    if (id) {
      saveTransientIdRef.current = null;
      navRef.current?.dismissTransient(id);
    }
  };

  const handleStopClick = async () => {
    if (snap.durationMs === 0 && snap.phase === 'idle') return;
    await engineRef.current!.pauseForStopPrompt();
    openSaveSheet();
  };

  const handleStopHere = async () => {
    if (snap.durationMs === 0 || snap.playheadMs < 150) return;
    const trimTargetMs = snap.playheadMs;
    const res = await engineRef.current!.trimToPlayhead();
    if (res.newDurationMs <= 0) return;
    if (trimTargetMs < EARLY_CHAPTER_TITLE_OPENING_WINDOW_MS) {
      resetEarlyRecognition();
    }
    openSaveSheet();
  };

  const handleConfirmSave = async (name: string, notes: string) => {
    setIsSaving(true);
    setSaveError(null);
    setEncodeProgress(0.05);
    try {
      const { encoded, localMaster, durationMs, overviewPeaks, deviceLabel } =
        await engineRef.current!.finalizeAndEncode(
          settings.audioQuality,
          (ratio) => setEncodeProgress(ratio),
          { captureLocalMaster: saveKeepMaster },
        );

      exitingRef.current = true;
      saveTransientIdRef.current = null;
      await onRecordingSaved({
        name,
        notes,
        blob: encoded.blob,
        mimeType: encoded.mimeType,
        extension: encoded.extension,
        durationMs,
        sampleRate: encoded.sampleRate,
        bitrateKbps: encoded.bitrateKbps,
        bitDepth: encoded.bitDepth,
        channels: encoded.channels,
        deviceLabel: deviceLabel || settings.audioDevice.deviceLabel,
        peaks: overviewPeaks,
        localMaster,
      });
      setSaveOpen(false);
    } catch (err) {
      exitingRef.current = false;
      setSaveError(
        err instanceof Error ? err.message : 'Failed to encode recording.',
      );
    } finally {
      setIsSaving(false);
    }
  };

  const handleBackRequest = async () => {
    if (snap.durationMs === 0 && snap.phase === 'idle') {
      exitingRef.current = true;
      onExit();
      return;
    }
    await engineRef.current!.pauseForStopPrompt();
    setConfirmExitOpen(true);
  };

  const handleRequestDiscard = () => {
    confirm({
      title: 'Discard this Take?',
      description: `This will permanently remove the current ${formatDurationMs(snap.durationMs)} unsaved recording.`,
      confirmLabel: 'Discard Take',
      cancelLabel: 'Keep Recording',
      tone: 'danger',
      onConfirm: async () => {
        resetEarlyRecognition();
        await engineRef.current!.discard();
        onToast('Take discarded');
      },
    });
  };

  const statusLabel = isStartingMic
    ? 'STARTING…'
    : snap.phase === 'recording'
      ? 'REC'
      : snap.phase === 'paused'
        ? 'PAUSED'
        : snap.phase === 'playing'
          ? 'PLAYING'
          : 'READY';

  const statusClass =
    snap.phase === 'recording'
      ? 'studio-status-pill--rec'
      : snap.phase === 'paused'
        ? 'studio-status-pill--paused'
        : snap.phase === 'playing'
          ? 'studio-status-pill--playing'
          : '';

  return (
    <div className="studio-page" data-testid="recording-studio-view">
      <div className="studio-inner">
        {/* Top bar */}
        <header className="studio-header">
          <button
            type="button"
            className="icon-btn"
            onClick={() => void handleBackRequest()}
            aria-label="Leave recording studio"
          >
            <ArrowLeft size={21} />
          </button>

          <div className="studio-book-pill">
            <span className="studio-book-pill__title">{project.title}</span>
          </div>

          <span className={`studio-status-pill ${statusClass}`} aria-live="polite">
            {snap.phase === 'recording' && (
              <span className="rec-dot" aria-hidden="true" />
            )}
            {statusLabel}
          </span>
        </header>

        {/* Audio spec pill & crisp tabular timer */}
        <section className="studio-timer-block">
          <button
            type="button"
            className="studio-spec-chip"
            onClick={onOpenSettings}
            disabled={snap.phase !== 'idle'}
            title={
              snap.phase === 'idle'
                ? 'Tap to change recording quality or microphone'
                : 'Audio settings lock while a take is in progress'
            }
          >
            <SlidersHorizontal size={12} />
            <span className="studio-spec-chip__text">{specSummary}</span>
          </button>

          <div ref={timerElRef} className="studio-timer" data-testid="studio-timer">
            {formatDurationMs(
              (() => {
                const live = engineRef.current?.getLiveRenderState();
                return live?.isLiveClockActive
                  ? live.playheadMs
                  : snap.playheadMs;
              })(),
              { showTenths: true },
            )}
          </div>

          <div className="studio-timer-sub" aria-live="polite">
            {isScrubbedBack ? (
              `Scrubbed · ${formatDurationMs(snap.durationMs, { showTenths: true })} total`
            ) : snap.phase === 'playing' ? (
              `Previewing · ${formatDurationMs(snap.durationMs, { showTenths: true })} total`
            ) : earlyTitle.status === 'analyzing' ? (
              <span
                className="studio-early-title-pill"
                data-testid="studio-early-title-pill"
                data-early-title-status="analyzing"
              >
                <Sparkles size={12} aria-hidden="true" />
                <span className="studio-early-title-pill__text">
                  Reading chapter title…
                </span>
              </span>
            ) : earlyTitle.status === 'done' &&
              earlyTitle.result?.status === 'detected' &&
              earlyTitle.result.title ? (
              <span
                className="studio-early-title-pill studio-early-title-pill--detected"
                data-testid="studio-early-title-pill"
                data-early-title-status="detected"
                title={`AI recognized chapter title: ${earlyTitle.result.title}`}
              >
                <Sparkles size={12} aria-hidden="true" />
                <span className="studio-early-title-pill__text">
                  {earlyTitle.result.title}
                </span>
              </span>
            ) : earlyTitle.status === 'done' &&
              earlyTitle.result?.status === 'no_title' ? (
              <span
                className="studio-early-title-pill studio-early-title-pill--no-title"
                data-testid="studio-early-title-pill"
                data-early-title-status="no_title"
              >
                <Check size={12} aria-hidden="true" />
                <span className="studio-early-title-pill__text">
                  Opening scanned · {defaultRecordingName}
                </span>
              </span>
            ) : (
              '\u00A0'
            )}
          </div>
        </section>

        {/* Live & Drag-to-Scrub Waveform Canvas */}
        <section className="studio-wave-wrap">
          <WaveformCanvas
            engine={engineRef.current ?? undefined}
            peaks={snap.peaks}
            chimeMarkersMs={snap.chimeMarkersMs}
            durationMs={snap.durationMs}
            playheadMs={snap.playheadMs}
            phase={snap.phase}
            liveLevel={snap.liveLevel}
            paused={blackoutActive}
            onSeekMs={(ms) => engineRef.current!.seekToMs(ms)}
            onScrubStart={() => {
              if (snap.phase === 'playing') {
                engineRef.current!.pausePreview();
              }
            }}
          />
        </section>

        {studioError && (
          <div className="studio-error-banner" role="alert">
            {studioError}
          </div>
        )}

        {snap.captureWarning && (
          <div
            className="studio-warning-banner"
            role="status"
            data-testid="studio-capture-warning"
          >
            <span className="studio-warning-banner__text">
              {snap.captureWarning}
            </span>
            <button
              type="button"
              className="studio-warning-banner__dismiss"
              onClick={() => engineRef.current!.dismissCaptureWarning()}
              aria-label="Dismiss recording notice"
            >
              <X size={14} />
            </button>
          </div>
        )}

        {/* Paused review controls + contextual Punch-In ("Re-record from here") or live Blackout + Quality Pill */}
        <section className="studio-review-zone" aria-label="Playback review controls">
          {snap.phase === 'recording' && (
            <div className="studio-live-actions">
              <button
                type="button"
                className={`studio-quality-pill studio-quality-pill--${qualityReport?.status ?? 'listening'}`}
                data-testid="studio-quality-pill"
                data-quality-status={qualityReport?.status ?? 'listening'}
                onClick={() => {
                  setQualityReport(qualityReportRef.current);
                  setQualitySheetOpen(true);
                }}
                aria-label={`Audio health: ${qualityReport?.shortLabel ?? 'Checking audio'}. Tap for details.`}
              >
                <span className="studio-quality-pill__dot" aria-hidden="true" />
                <span className="studio-quality-pill__text">
                  {qualityReport?.shortLabel ?? 'Checking audio…'}
                </span>
              </button>
              <button
                type="button"
                className="studio-blackout-btn"
                data-testid="blackout-mode-btn"
                onClick={() => setBlackoutActive(true)}
              >
                <Moon size={14} />
                Blackout screen
              </button>
            </div>
          )}
          {(snap.phase === 'paused' || snap.phase === 'playing') &&
            snap.durationMs > 0 && (
              <>
                {qualityReport && (
                  <button
                    type="button"
                    className={`studio-quality-pill studio-quality-pill--compact studio-quality-pill--${qualityReport.status}`}
                    data-testid="studio-quality-pill"
                    data-quality-status={qualityReport.status}
                    onClick={() => {
                      setQualityReport(qualityReportRef.current);
                      setQualitySheetOpen(true);
                    }}
                    aria-label={`Take audio health: ${qualityReport.shortLabel}. Tap for details.`}
                  >
                    <span className="studio-quality-pill__dot" aria-hidden="true" />
                    <span className="studio-quality-pill__text">
                      {qualityReport.shortLabel}
                    </span>
                  </button>
                )}
                <div className="studio-review-bar">
                  <button
                    type="button"
                    className="studio-review-step"
                    onClick={() =>
                      engineRef.current!.seekToMs(snap.playheadMs - 5000)
                    }
                    aria-label="Skip back 5 seconds"
                  >
                    -5s
                  </button>

                  <button
                    type="button"
                    className="studio-review-play"
                    id="studio-preview-play-btn"
                    onClick={() => {
                      if (snap.phase === 'playing') {
                        engineRef.current!.pausePreview();
                      } else {
                        void engineRef.current!.playPreviewFromPlayhead();
                      }
                    }}
                  >
                    {snap.phase === 'playing' ? (
                      <>
                        <Pause size={15} />
                        Pause
                      </>
                    ) : (
                      <>
                        <Play size={15} style={{ marginLeft: 1 }} />
                        Play
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    className="studio-review-step"
                    onClick={() =>
                      engineRef.current!.seekToMs(snap.playheadMs + 5000)
                    }
                    aria-label="Skip forward 5 seconds"
                  >
                    +5s
                  </button>

                  {isScrubbedBack && (
                    <button
                      type="button"
                      className="studio-review-step"
                      onClick={() => engineRef.current!.seekToMs(snap.durationMs)}
                      aria-label="Jump to end of recording"
                    >
                      End
                    </button>
                  )}
                </div>

                <div className="studio-punch-row">
                  {isScrubbedBack && (
                    <>
                      <button
                        type="button"
                        className="btn btn-amber btn-sm"
                        onClick={() => void handlePunchIn()}
                        id="punch-in-btn"
                      >
                        <Scissors size={14} />
                        Re-record from {formatDurationMs(snap.playheadMs)}
                      </button>

                      {snap.playheadMs >= 150 && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => void handleStopHere()}
                          id="trim-stop-here-btn"
                        >
                          <Square size={12} fill="currentColor" />
                          Stop here ({formatDurationMs(snap.playheadMs)})
                        </button>
                      )}
                    </>
                  )}

                  {snap.phase === 'paused' && snap.canUndoTrim && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => void handleUndoTrim()}
                      id="undo-trim-btn"
                    >
                      <Undo2 size={14} />
                      Undo trim
                    </button>
                  )}
                </div>
              </>
            )}
        </section>

        {/* Bottom Thumb-Zone Transport Deck: BIG Start/Pause + Smaller Stop */}
        <footer className="studio-deck">
          {/* Left slot: Discard (when paused with audio) or Page-turn ding bell (when READY or REC) */}
          <div className="studio-deck__slot">
            {snap.phase === 'paused' && snap.durationMs > 0 ? (
              <>
                <button
                  type="button"
                  className="discard-btn"
                  onClick={handleRequestDiscard}
                  aria-label="Discard current recording"
                >
                  <Trash2 size={18} />
                </button>
                <span className="studio-deck__label">Discard</span>
              </>
            ) : snap.phase === 'idle' || snap.phase === 'recording' ? (
              <>
                <div className="chime-btn-wrap">
                  <button
                    type="button"
                    id="page-turn-chime-btn"
                    data-testid="page-turn-chime-btn"
                    data-chime-count={String(snap.chimeMarkersMs.length)}
                    data-chime-preview-count={String(chimePreviewCount)}
                    data-chime-ringing={chimeRinging ? 'true' : 'false'}
                    className={`chime-btn ${snap.phase === 'recording' ? 'chime-btn--live' : ''} ${chimeRinging ? 'chime-btn--ringing' : ''}`}
                    onClick={handlePageTurnChime}
                    aria-label={
                      snap.phase === 'recording'
                        ? 'Insert page-turn ding into recording'
                        : 'Preview page-turn ding sound'
                    }
                    title={
                      snap.phase === 'recording'
                        ? 'Insert page-turn ding (D)'
                        : 'Preview page-turn ding (D)'
                    }
                  >
                    <Bell size={20} className="chime-btn__icon" />
                    {snap.phase === 'recording' && snap.chimeMarkersMs.length > 0 && (
                      <span
                        className="chime-btn__badge"
                        data-testid="page-turn-chime-count"
                        aria-hidden="true"
                      >
                        {snap.chimeMarkersMs.length}
                      </span>
                    )}
                  </button>
                </div>
                <span className="studio-deck__label">
                  {snap.phase === 'recording' ? 'Page ding' : 'Test ding'}
                </span>
              </>
            ) : (
              <span className="studio-deck__label">&nbsp;</span>
            )}
          </div>

          {/* Center slot: BIG Start / Pause button */}
          <div className="studio-deck__slot">
            <div className="record-btn-wrap">
              {snap.phase === 'recording' && (
                <span className="record-btn-halo" aria-hidden="true" />
              )}
              <button
                type="button"
                id="big-record-pause-btn"
                className={`record-btn ${snap.phase === 'recording' ? 'record-btn--recording' : ''}`}
                onClick={() => void handleBigRecordPauseClick()}
                aria-label={
                  snap.phase === 'recording'
                    ? 'Pause recording'
                    : snap.durationMs > 0
                      ? 'Continue recording from end'
                      : 'Start recording'
                }
              >
                <span className="record-btn__ring" aria-hidden="true" />
                {snap.phase === 'recording' ? (
                  <Pause size={34} fill="currentColor" />
                ) : (
                  <Mic size={34} />
                )}
              </button>
            </div>
            <span className="studio-deck__label">
              {snap.phase === 'recording'
                ? 'Pause'
                : isScrubbedBack
                  ? 'Continue at end'
                  : snap.durationMs > 0
                    ? 'Resume'
                    : 'Record'}
            </span>
          </div>

          {/* Right slot: Smaller Stop button */}
          <div className="studio-deck__slot">
            <button
              type="button"
              id="small-stop-btn"
              className="stop-btn"
              onClick={() => void handleStopClick()}
              disabled={snap.phase === 'idle' && snap.durationMs === 0}
              aria-label="Stop and save recording"
            >
              <Square size={19} fill="currentColor" />
            </button>
            <span className="studio-deck__label">Stop</span>
          </div>
        </footer>
      </div>

      {/* Full Stop -> Name Recording Prompt */}
      <SaveRecordingSheet
        open={saveOpen}
        defaultName={defaultRecordingName}
        durationMs={snap.durationMs}
        specLabel={specSummary}
        keepLocalMaster={saveKeepMaster}
        estimatedMasterBytes={Math.round(
          (snap.durationMs / 1000) * snap.actualSampleRate * snap.channels * 4 + 44,
        )}
        isPreviewPlaying={snap.phase === 'playing'}
        isSaving={isSaving}
        encodeProgress={encodeProgress}
        errorMessage={saveError}
        autoChapterTitleMode={settings.autoChapterTitle}
        onEnableAutoChapterTitle={onEnableAutoChapterTitle}
        isZeroDownloadAiReady={() =>
          isZeroDownloadBuiltInAudioAiReady(project.language)
        }
        isOnDeviceModelCached={async () => {
          if (earlyResultRef.current || earlyPromiseRef.current) return true;
          const summary = await getOnDeviceAiCacheSummary();
          return (
            Boolean(summary.tiers[settings.autoChapterTitleModel]?.cached) ||
            summary.cached
          );
        }}
        onDetectChapterTitle={async ({ signal, onProgress, forceFresh }) => {
          if (!forceFresh && earlyResultRef.current) {
            return earlyResultRef.current;
          }
          if (!forceFresh && earlyPromiseRef.current) {
            onProgress({
              phase: 'analyzing',
              detail: 'Finishing chapter title recognition…',
            });
            const inFlight = earlyPromiseRef.current;
            const joined = await new Promise<ChapterTitleDetectionResult | null>(
              (resolve, reject) => {
                if (signal.aborted) {
                  reject(new DOMException('Aborted', 'AbortError'));
                  return;
                }
                const onAbort = () =>
                  reject(new DOMException('Aborted', 'AbortError'));
                signal.addEventListener('abort', onAbort, { once: true });
                inFlight.then(
                  (res) => {
                    signal.removeEventListener('abort', onAbort);
                    resolve(res);
                  },
                  () => {
                    signal.removeEventListener('abort', onAbort);
                    resolve(null);
                  },
                );
              },
            );
            if (joined) {
              return joined;
            }
          }

          const opening = engineRef.current?.extractOpeningAudio(40);
          if (!opening) {
            return {
              status: 'no_speech',
              title: null,
              transcript: '',
              engine: 'whisper-on-device',
            };
          }
          const fresh = await detectChapterTitleFromPcm(
            {
              channels: opening.channels,
              sampleRate: opening.sampleRate,
              bookTitle: project.title,
              bookLanguage: project.language,
              nextChapterNumber: existingRecordingCount + 1,
              modelTier: settings.autoChapterTitleModel,
            },
            { signal, onProgress },
          );
          if (!signal.aborted) {
            earlyResultRef.current = fresh;
            earlyStartedRef.current = true;
            setEarlyTitle({ status: 'done', result: fresh });
          }
          return fresh;
        }}
        onToggleKeepLocalMaster={setSaveKeepMaster}
        onTogglePreview={() => {
          if (snap.phase === 'playing') {
            engineRef.current!.pausePreview();
          } else {
            engineRef.current!.seekToMs(0);
            void engineRef.current!.playPreviewFromPlayhead();
          }
        }}
        onBackToRecording={closeSaveSheet}
        onConfirmSave={(name, notes) => void handleConfirmSave(name, notes)}
      />

      {/* Leave studio confirmation sheet */}
      {confirmExitOpen && (
        <div className="sheet-backdrop" role="dialog" aria-modal="true">
          <div className="sheet-panel">
            <div className="sheet-header">
              <h2 className="sheet-title">Unsaved Recording</h2>
            </div>
            <div className="sheet-body">
              <p className="field-hint" style={{ fontSize: 14 }}>
                You have {formatDurationMs(snap.durationMs)} recorded. You can
                keep it as a recoverable draft on this device or discard it.
              </p>
            </div>
            <div className="sheet-footer" style={{ flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setConfirmExitOpen(false)}
              >
                Stay
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={async () => {
                  resetEarlyRecognition();
                  await engineRef.current!.discard();
                  exitingRef.current = true;
                  setConfirmExitOpen(false);
                  onExit();
                }}
              >
                Discard &amp; Leave
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  exitingRef.current = true;
                  setConfirmExitOpen(false);
                  onToast('Draft saved locally — resume anytime from Library');
                  onExit();
                }}
              >
                Keep Draft &amp; Leave
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Non-blocking live recording quality monitor sheet */}
      <RecordingQualitySheet
        open={qualitySheetOpen}
        report={qualityReport}
        isRecording={snap.phase === 'recording'}
        onClose={() => setQualitySheetOpen(false)}
      />

      {/* Pure-black OLED pocket/bedtime blackout shield (double-tap to wake) */}
      {blackoutActive && snap.phase === 'recording' && (
        <button
          type="button"
          className="studio-blackout-overlay"
          data-testid="studio-blackout-overlay"
          aria-label="Blackout recording screen. Tap twice to wake."
          onClick={handleBlackoutTap}
        >
          <span className="studio-blackout-overlay__rec">
            <span className="studio-blackout-overlay__dot" aria-hidden="true" />
            Recording
          </span>
          <span
            ref={blackoutTimerElRef}
            className="studio-blackout-overlay__timer"
          >
            {formatDurationMs(
              (() => {
                const live = engineRef.current?.getLiveRenderState();
                return live?.isLiveClockActive
                  ? live.playheadMs
                  : snap.playheadMs;
              })(),
            )}
          </span>
          {qualityReport?.status === 'critical' && (
            <span
              className="studio-blackout-overlay__alert"
              data-testid="blackout-quality-alert"
            >
              {qualityReport.shortLabel} — tap twice to inspect
            </span>
          )}
          <span
            className={`studio-blackout-overlay__hint ${blackoutWakeArmed ? 'studio-blackout-overlay__hint--armed' : ''}`}
          >
            {blackoutWakeArmed
              ? 'Tap once more to wake screen'
              : 'Tap twice to wake screen'}
          </span>
        </button>
      )}
    </div>
  );
};
