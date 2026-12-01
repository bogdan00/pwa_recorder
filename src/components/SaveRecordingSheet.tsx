import React, { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import {
  Check,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Sparkles,
  X,
} from 'lucide-react';
import type { AutoChapterTitleMode } from '../types/models';
import {
  createInitialChapterTitleState,
  reduceChapterTitleDialogState,
} from '../ai/chapterTitleController';
import {
  type ChapterTitleDetectionResult,
  type ChapterTitleProgress,
  formatEngineBadgeLabel,
} from '../ai/chapterTitleIntelligence';
import { formatBytes, formatDurationMs } from '../utils/format';
import './SaveRecordingSheet.css';

export interface SaveRecordingSheetProps {
  open: boolean;
  defaultName: string;
  durationMs: number;
  specLabel: string;
  keepLocalMaster?: boolean;
  estimatedMasterBytes?: number;
  isPreviewPlaying: boolean;
  isSaving: boolean;
  encodeProgress: number; // 0..1
  errorMessage: string | null;
  autoChapterTitleMode?: AutoChapterTitleMode;
  onEnableAutoChapterTitle?: () => void;
  onDetectChapterTitle?: (options: {
    signal: AbortSignal;
    onProgress: (update: ChapterTitleProgress) => void;
    forceFresh?: boolean;
  }) => Promise<ChapterTitleDetectionResult>;
  isZeroDownloadAiReady?: () => Promise<boolean>;
  isOnDeviceModelCached?: () => Promise<boolean>;
  onToggleKeepLocalMaster?: (next: boolean) => void;
  onTogglePreview: () => void;
  onBackToRecording: () => void;
  onConfirmSave: (name: string, notes: string) => void;
}

export const SaveRecordingSheet: React.FC<SaveRecordingSheetProps> = ({
  open,
  defaultName,
  durationMs,
  specLabel,
  keepLocalMaster = false,
  estimatedMasterBytes = 0,
  isPreviewPlaying,
  isSaving,
  encodeProgress,
  errorMessage,
  autoChapterTitleMode = 'off',
  onEnableAutoChapterTitle,
  onDetectChapterTitle,
  isZeroDownloadAiReady,
  isOnDeviceModelCached,
  onToggleKeepLocalMaster,
  onTogglePreview,
  onBackToRecording,
  onConfirmSave,
}) => {
  const [titleState, dispatch] = useReducer(
    reduceChapterTitleDialogState,
    defaultName,
    createInitialChapterTitleState,
  );
  const [notes, setNotes] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const epochRef = useRef(0);
  epochRef.current = titleState.requestEpoch;

  const prevOpenRef = useRef(false);
  const prevIsSavingRef = useRef(false);

  const detectCbRef = useRef(onDetectChapterTitle);
  detectCbRef.current = onDetectChapterTitle;
  const zeroDownloadCbRef = useRef(isZeroDownloadAiReady);
  zeroDownloadCbRef.current = isZeroDownloadAiReady;
  const modelCachedCbRef = useRef(isOnDeviceModelCached);
  modelCachedCbRef.current = isOnDeviceModelCached;

  const cancelActiveDetection = useCallback(() => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
  }, []);

  const runDetectionForEpoch = useCallback(
    (epoch: number, forceFresh = false) => {
      const detect = detectCbRef.current;
      if (!detect) return;
      cancelActiveDetection();
      const controller = new AbortController();
      abortRef.current = controller;

      void detect({
        signal: controller.signal,
        forceFresh,
        onProgress: (update) => {
          if (controller.signal.aborted) return;
          dispatch({
            type: 'ai_progress',
            epoch,
            phase: update.phase,
            progress: update.progress,
            detail: update.detail,
          });
        },
      })
        .then((res) => {
          if (controller.signal.aborted) return;
          dispatch({
            type: 'ai_result',
            epoch,
            status: res.status,
            title: res.title,
            transcript: res.transcript,
            engine: res.engine,
          });
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          if (err instanceof DOMException && err.name === 'AbortError') return;
          dispatch({
            type: 'ai_error',
            epoch,
            message:
              err instanceof Error
                ? err.message
                : 'Could not analyze opening audio on this device.',
          });
        });
    },
    [cancelActiveDetection],
  );

  // Sync open/close lifecycle cleanly with monotonic epoch cancellation
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;

    if (open && !wasOpen) {
      setNotes('');
      const hasDetect = Boolean(detectCbRef.current);
      const startImmediately = hasDetect && autoChapterTitleMode === 'on';
      const nextEpoch = epochRef.current + 1;
      dispatch({
        type: 'open',
        defaultName,
        startAutoDetect: startImmediately,
      });

      // Focus input on open
      queueMicrotask(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });

      if (startImmediately) {
        runDetectionForEpoch(nextEpoch);
      } else if (hasDetect && autoChapterTitleMode === 'auto') {
        // Pure local probe (zero external network): auto-run only if zero-download
        // Built-in AI is already available OR the Whisper model is already cached offline.
        const probeController = new AbortController();
        abortRef.current = probeController;
        const checkZeroDownload = zeroDownloadCbRef.current;
        const checkCached = modelCachedCbRef.current;
        void Promise.all([
          checkZeroDownload
            ? checkZeroDownload().catch(() => false)
            : Promise.resolve(false),
          checkCached
            ? checkCached().catch(() => false)
            : Promise.resolve(false),
        ]).then(([builtInReady, whisperCached]) => {
          if (probeController.signal.aborted) return;
          if (builtInReady || whisperCached) {
            const triggerEpoch = epochRef.current + 1;
            dispatch({ type: 'trigger_detect' });
            runDetectionForEpoch(triggerEpoch);
          }
        });
      }
    } else if (!open && wasOpen) {
      cancelActiveDetection();
      dispatch({ type: 'close' });
    }
  }, [
    autoChapterTitleMode,
    cancelActiveDetection,
    defaultName,
    open,
    runDetectionForEpoch,
  ]);

  // Sync save failure recovery from parent prop
  useEffect(() => {
    const wasSaving = prevIsSavingRef.current;
    prevIsSavingRef.current = isSaving;
    if (wasSaving && !isSaving && open) {
      dispatch({ type: 'save_failed' });
    }
  }, [isSaving, open]);

  useEffect(() => {
    return () => {
      cancelActiveDetection();
    };
  }, [cancelActiveDetection]);

  if (!open) return null;

  const handleManualDetect = () => {
    if (!onDetectChapterTitle || isSaving) return;
    if (autoChapterTitleMode === 'auto') {
      onEnableAutoChapterTitle?.();
    }
    const nextEpoch = epochRef.current + 1;
    dispatch({ type: 'trigger_detect' });
    runDetectionForEpoch(nextEpoch, true);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = titleState.nameValue.trim();
    if (!trimmed || isSaving) return;
    cancelActiveDetection();
    dispatch({ type: 'begin_save' });
    onConfirmSave(trimmed, notes.trim());
  };

  const isAiBusy =
    titleState.aiPhase === 'downloading' || titleState.aiPhase === 'analyzing';

  return (
    <div
      className="sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="save-recording-title"
    >
      <form className="sheet-panel" onSubmit={handleSubmit}>
        <div className="sheet-header">
          <h2 id="save-recording-title" className="sheet-title">
            Name this Recording
          </h2>
          <button
            type="button"
            className="icon-btn"
            onClick={onBackToRecording}
            disabled={isSaving}
            aria-label="Back to recording"
          >
            <X size={20} />
          </button>
        </div>

        <div className="sheet-body">
          <div className="save-rec-summary">
            <div className="save-rec-summary__meta">
              <span className="save-rec-summary__duration">
                {formatDurationMs(durationMs)}
              </span>
              <span className="save-rec-summary__spec">{specLabel}</span>
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={onTogglePreview}
              disabled={isSaving}
            >
              {isPreviewPlaying ? <Pause size={15} /> : <Play size={15} />}
              {isPreviewPlaying ? 'Pause' : 'Listen'}
            </button>
          </div>

          <div className="field">
            <div className="save-rec-name-header">
              <label htmlFor="recording-name-input" className="field-label">
                Recording Name
              </label>
              {isAiBusy && (
                <span
                  className="save-rec-ai-pill save-rec-ai-pill--busy"
                  data-testid="chapter-title-ai-status"
                  aria-live="polite"
                >
                  <Loader2 size={12} className="spin" />
                  {titleState.aiPhase === 'downloading' &&
                  titleState.downloadProgress !== null
                    ? `AI model ${Math.round(titleState.downloadProgress * 100)}%`
                    : 'Listening…'}
                </span>
              )}
              {titleState.aiPhase === 'applied' && titleState.engine && (
                <span
                  className="save-rec-ai-pill save-rec-ai-pill--ready"
                  data-testid="chapter-title-ai-badge"
                >
                  <Sparkles size={12} />
                  {formatEngineBadgeLabel(titleState.engine)}
                </span>
              )}
            </div>

            <input
              ref={inputRef}
              id="recording-name-input"
              type="text"
              className="input"
              value={titleState.nameValue}
              onChange={(e) =>
                dispatch({ type: 'user_edit', value: e.target.value })
              }
              placeholder="e.g. Chapter 1 — Into the Woods"
              required
              disabled={isSaving}
              maxLength={120}
            />

            {/* On-device AI Chapter Title assistant strip */}
            {onDetectChapterTitle && !isSaving && (
              <div className="save-rec-ai-zone" data-testid="chapter-title-ai-zone">
                {titleState.aiPhase === 'idle' && (
                  <button
                    type="button"
                    className="save-rec-ai-trigger"
                    id="detect-chapter-title-btn"
                    data-testid="detect-chapter-title-btn"
                    onClick={handleManualDetect}
                  >
                    <Sparkles size={14} className="save-rec-ai-trigger__icon" />
                    <span className="save-rec-ai-trigger__label">
                      Detect title from recording
                    </span>
                    <span className="save-rec-ai-trigger__meta">
                      On-device AI
                    </span>
                  </button>
                )}

                {isAiBusy && (
                  <div
                    className="save-rec-ai-card save-rec-ai-card--progress"
                    aria-live="polite"
                  >
                    <div className="save-rec-ai-card__row">
                      <span className="save-rec-ai-card__text">
                        {titleState.statusDetail ??
                          'Listening to opening sentence…'}
                      </span>
                      {titleState.aiPhase === 'downloading' &&
                        titleState.downloadProgress !== null && (
                          <span className="font-mono save-rec-ai-card__pct">
                            {Math.round(titleState.downloadProgress * 100)}%
                          </span>
                        )}
                    </div>
                    {titleState.aiPhase === 'downloading' && (
                      <div className="save-rec-ai-bar">
                        <div
                          className="save-rec-ai-bar__fill"
                          style={{
                            width: `${Math.max(
                              4,
                              Math.round(
                                (titleState.downloadProgress ?? 0.08) * 100,
                              ),
                            )}%`,
                          }}
                        />
                      </div>
                    )}
                  </div>
                )}

                {titleState.aiPhase === 'applied' && (
                  <div
                    className="save-rec-ai-card save-rec-ai-card--applied"
                    data-testid="chapter-title-ai-applied"
                  >
                    <div className="save-rec-ai-card__row">
                      <span className="save-rec-ai-card__text">
                        Pre-filled from opening audio
                      </span>
                      <button
                        type="button"
                        className="save-rec-ai-link"
                        data-testid="chapter-title-revert-btn"
                        onClick={() => dispatch({ type: 'revert_to_default' })}
                      >
                        <RotateCcw size={12} />
                        Use &ldquo;{defaultName}&rdquo;
                      </button>
                    </div>
                    {titleState.transcript && (
                      <p
                        className="save-rec-ai-quote"
                        data-testid="chapter-title-ai-transcript"
                      >
                        &ldquo;{titleState.transcript}&rdquo;
                      </p>
                    )}
                  </div>
                )}

                {titleState.aiPhase === 'suggested' &&
                  titleState.pendingSuggestion && (
                    <div
                      className="save-rec-ai-card save-rec-ai-card--suggested"
                      data-testid="chapter-title-ai-suggestion"
                    >
                      <div className="save-rec-ai-card__row">
                        <span className="save-rec-ai-card__text">
                          <Sparkles size={12} /> Heard:{' '}
                          <strong>{titleState.pendingSuggestion}</strong>
                        </span>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm save-rec-ai-apply-btn"
                          data-testid="chapter-title-apply-suggestion-btn"
                          onClick={() => dispatch({ type: 'apply_suggestion' })}
                        >
                          Use title
                        </button>
                      </div>
                    </div>
                  )}

                {(titleState.aiPhase === 'no_title' ||
                  titleState.aiPhase === 'no_speech') && (
                  <div
                    className="save-rec-ai-card"
                    data-testid="chapter-title-ai-empty"
                  >
                    <div className="save-rec-ai-card__row">
                      <span className="save-rec-ai-card__text">
                        {titleState.aiPhase === 'no_speech'
                          ? 'No spoken title detected in opening audio.'
                          : `Kept "${defaultName}" — no spoken chapter heading found.`}
                      </span>
                      <button
                        type="button"
                        className="save-rec-ai-link"
                        data-testid="chapter-title-retry-btn"
                        onClick={handleManualDetect}
                      >
                        Retry
                      </button>
                    </div>
                    {titleState.transcript && (
                      <p className="save-rec-ai-quote">
                        &ldquo;{titleState.transcript}&rdquo;
                      </p>
                    )}
                  </div>
                )}

                {titleState.aiPhase === 'error' && titleState.errorMessage && (
                  <div
                    className="save-rec-ai-card save-rec-ai-card--error"
                    data-testid="chapter-title-ai-error"
                  >
                    <div className="save-rec-ai-card__row">
                      <span className="save-rec-ai-card__text">
                        {titleState.errorMessage}
                      </span>
                      <button
                        type="button"
                        className="save-rec-ai-link"
                        data-testid="chapter-title-retry-btn"
                        onClick={handleManualDetect}
                      >
                        Retry
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="field">
            <label htmlFor="recording-notes-input" className="field-label">
              Chapter Notes (optional)
            </label>
            <textarea
              id="recording-notes-input"
              className="textarea"
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Pages 1–14, bedtime voices..."
              disabled={isSaving}
            />
          </div>

          {onToggleKeepLocalMaster && (
            <div className="save-rec-master-row">
              <div className="save-rec-master-row__text">
                <span className="save-rec-master-row__title">
                  Keep local lossless master (32-bit Float WAV)
                </span>
                <span className="save-rec-master-row__desc">
                  Device-only
                  {estimatedMasterBytes > 0
                    ? ` · ~${formatBytes(estimatedMasterBytes)}`
                    : ''}{' '}
                  for Quality Lab &amp; re-export
                </span>
              </div>
              <button
                type="button"
                role="switch"
                className="switch"
                aria-checked={keepLocalMaster}
                aria-label="Keep local lossless master"
                disabled={isSaving}
                onClick={() => onToggleKeepLocalMaster(!keepLocalMaster)}
              >
                <span className="switch-thumb" />
              </button>
            </div>
          )}

          {isSaving && (
            <div className="save-rec-progress" aria-live="polite">
              <div className="save-rec-progress__label">
                <span>Encoding audio…</span>
                <span className="font-mono">
                  {Math.round(encodeProgress * 100)}%
                </span>
              </div>
              <div className="save-rec-progress__bar">
                <div
                  className="save-rec-progress__fill"
                  style={{ width: `${Math.round(encodeProgress * 100)}%` }}
                />
              </div>
            </div>
          )}

          {errorMessage && (
            <div className="save-rec-error" role="alert">
              {errorMessage}
            </div>
          )}
        </div>

        <div className="sheet-footer">
          <button
            type="button"
            className="btn btn-ghost"
            onClick={onBackToRecording}
            disabled={isSaving}
          >
            Back to Recording
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={isSaving || !titleState.nameValue.trim()}
            id="confirm-save-recording-btn"
          >
            {isSaving ? (
              <>
                <Loader2 size={16} className="spin" />
                Saving…
              </>
            ) : (
              <>
                <Check size={16} />
                Save Recording
              </>
            )}
          </button>
        </div>
      </form>
    </div>
  );
};
