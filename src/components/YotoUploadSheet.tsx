import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  ListMusic,
  Loader2,
  Play,
  Radio,
  RefreshCw,
  Speaker,
  Square,
  Upload,
  X,
} from 'lucide-react';
import type { BookProject, Recording } from '../types/models';
import { formatBytes, formatHumanDuration } from '../utils/format';
import { type YotoAuthState, yotoAuth } from '../yoto/yotoAuth';
import {
  YotoApiError,
  type YotoCardSummary,
  type YotoDeviceSummary,
  listMyDevices,
  listMyPlaylists,
  playCardOnDevice,
  stopDevicePlayback,
} from '../yoto/yotoClient';
import {
  type UploadBookToYotoResult,
  type YotoUploadProgress,
  isChapterCachedForYoto,
  uploadBookToYoto,
  validateYotoMyoLimits,
} from '../yoto/yotoUploadService';
import './YotoUploadSheet.css';

interface YotoUploadSheetProps {
  open: boolean;
  project: BookProject | null;
  recordings: Recording[];
  yotoAuthState: YotoAuthState;
  ensureRecordingBlob: (recording: Recording) => Promise<Blob | null>;
  onClose: () => void;
  onUploadComplete: (result: UploadBookToYotoResult) => Promise<void>;
  onPartialProgressSaved?: () => Promise<void> | void;
}

const YOTO_PLAYLISTS_URL = 'https://my.yotoplay.com/my-cards/playlists';

function describeProgress(progress: YotoUploadProgress): string {
  const stepNum = Math.min(progress.currentChapterIndex + 1, progress.totalChapters);
  switch (progress.phase) {
    case 'preparing':
      return 'Preparing audiobook for Yoto…';
    case 'uploading_cover':
      return 'Uploading book cover artwork & 16×16 pixel icon…';
    case 'downloading_chapter':
      return `Downloading chapter ${stepNum}/${progress.totalChapters} from Drive: ${progress.currentChapterName}`;
    case 'uploading_chapter':
      return `Uploading chapter ${stepNum}/${progress.totalChapters}: ${progress.currentChapterName}`;
    case 'transcoding_chapter':
      return `Transcoding chapter ${stepNum}/${progress.totalChapters} on Yoto: ${progress.currentChapterName}`;
    case 'saving_playlist':
      return 'Saving Yoto Make Your Own playlist…';
    case 'complete':
      return 'Playlist saved to your Yoto account.';
  }
}

function progressPercent(progress: YotoUploadProgress | null): number {
  if (!progress) return 0;
  if (progress.phase === 'complete') return 100;
  if (progress.phase === 'saving_playlist') return 94;
  if (progress.phase === 'preparing') return 4;
  if (progress.phase === 'uploading_cover') return 10;
  const total = Math.max(1, progress.totalChapters);
  const doneFraction = progress.currentChapterIndex / total;
  const subStep =
    progress.phase === 'downloading_chapter'
      ? 0.2
      : progress.phase === 'uploading_chapter'
        ? 0.5
        : 0.8;
  return Math.min(92, Math.round(12 + (doneFraction + subStep / total) * 80));
}

export const YotoUploadSheet: React.FC<YotoUploadSheetProps> = ({
  open,
  project,
  recordings,
  yotoAuthState,
  ensureRecordingBlob,
  onClose,
  onUploadComplete,
  onPartialProgressSaved,
}) => {
  const [mode, setMode] = useState<'update' | 'create' | 'existing'>('create');
  const [selectedExistingCardId, setSelectedExistingCardId] = useState<string>('');
  const [loudnorm, setLoudnorm] = useState(false);
  const [myPlaylists, setMyPlaylists] = useState<YotoCardSummary[]>([]);
  const [devices, setDevices] = useState<YotoDeviceSummary[]>([]);
  const [activeDeviceId, setActiveDeviceId] = useState<string | null>(null);
  const [deviceStatusMsg, setDeviceStatusMsg] = useState<string | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [progress, setProgress] = useState<YotoUploadProgress | null>(null);
  const [result, setResult] = useState<UploadBookToYotoResult | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [needsReconnect, setNeedsReconnect] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const uploadingRef = useRef(false);

  const isConnected = yotoAuthState.status === 'connected';

  useEffect(() => {
    if (!open || !project) {
      abortRef.current?.abort();
      abortRef.current = null;
      uploadingRef.current = false;
      setIsUploading(false);
      setProgress(null);
      setResult(null);
      setErrorMessage(null);
      setNeedsReconnect(false);
      setDeviceStatusMsg(null);
      setActiveDeviceId(null);
      return;
    }
    setMode(project.yotoCardId ? 'update' : 'create');
    setResult(null);
    setErrorMessage(null);
    setNeedsReconnect(false);
    setDeviceStatusMsg(null);
    // Intentionally omit project.yotoCardId so saving yotoCardId on completion
    // does not clear the upload success screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, project?.id]);

  // Fetch existing MYO playlists + family Yoto Players when connected
  useEffect(() => {
    if (!open || !project || !isConnected) {
      return;
    }
    const controller = new AbortController();
    void listMyPlaylists(controller.signal)
      .then((cards) => {
        if (controller.signal.aborted) return;
        setMyPlaylists(cards);
        const firstOther = cards.find((c) => c.cardId !== project.yotoCardId);
        if (firstOther && !selectedExistingCardId) {
          setSelectedExistingCardId(firstOther.cardId);
        }
      })
      .catch(() => {
        // Non-blocking: user can still create or update linked playlist
      });

    void listMyDevices(controller.signal)
      .then((list) => {
        if (controller.signal.aborted) return;
        setDevices(list);
      })
      .catch(() => {
        // Non-blocking: device playback controls simply hide if unavailable
      });

    return () => {
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, project?.id, isConnected]);

  const ordered = useMemo(
    () => [...recordings].sort((a, b) => a.orderIndex - b.orderIndex),
    [recordings],
  );

  const summary = useMemo(() => {
    let totalMs = 0;
    let totalBytes = 0;
    let cachedCount = 0;
    for (const rec of ordered) {
      totalMs += rec.durationMs;
      totalBytes += rec.fileSizeBytes;
      if (isChapterCachedForYoto(rec, loudnorm)) {
        cachedCount += 1;
      }
    }
    return {
      totalMs,
      totalBytes,
      cachedCount,
      freshCount: ordered.length - cachedCount,
    };
  }, [ordered, loudnorm]);

  const warnings = useMemo(() => validateYotoMyoLimits(ordered), [ordered]);

  if (!open || !project) return null;

  const hasLinkedCard = Boolean(project.yotoCardId);
  const otherPlaylists = myPlaylists.filter((c) => c.cardId !== project.yotoCardId);
  const playableCardId = result?.cardId ?? project.yotoCardId ?? null;

  const handleConnect = () => {
    void yotoAuth.startSignIn({ returnProjectId: project.id });
  };

  const handleCancelUpload = () => {
    abortRef.current?.abort();
  };

  const handlePlayOnDevice = async (device: YotoDeviceSummary, cardId: string) => {
    setActiveDeviceId(device.deviceId);
    setDeviceStatusMsg(null);
    try {
      await playCardOnDevice(device.deviceId, cardId);
      setDeviceStatusMsg(`Started playback on ${device.name}.`);
    } catch (err) {
      setDeviceStatusMsg(
        err instanceof Error
          ? err.message
          : `Could not start playback on ${device.name}.`,
      );
    } finally {
      setActiveDeviceId(null);
    }
  };

  const handleStopOnDevice = async (device: YotoDeviceSummary) => {
    setActiveDeviceId(device.deviceId);
    setDeviceStatusMsg(null);
    try {
      await stopDevicePlayback(device.deviceId);
      setDeviceStatusMsg(`Stopped playback on ${device.name}.`);
    } catch (err) {
      setDeviceStatusMsg(
        err instanceof Error
          ? err.message
          : `Could not stop playback on ${device.name}.`,
      );
    } finally {
      setActiveDeviceId(null);
    }
  };

  const handleStartUpload = async () => {
    if (uploadingRef.current || isUploading || ordered.length === 0) return;
    uploadingRef.current = true;
    const controller = new AbortController();
    abortRef.current = controller;
    setIsUploading(true);
    setErrorMessage(null);
    setNeedsReconnect(false);
    setResult(null);

    const targetCardId =
      mode === 'update' && project.yotoCardId
        ? project.yotoCardId
        : mode === 'existing' && selectedExistingCardId
          ? selectedExistingCardId
          : null;

    let completedAll = false;
    try {
      const uploadResult = await uploadBookToYoto({
        project,
        recordings: ordered,
        targetCardId,
        loudnorm,
        ensureRecordingBlob,
        onProgress: setProgress,
        signal: controller.signal,
      });
      completedAll = true;
      setResult(uploadResult);
      await onUploadComplete(uploadResult);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setErrorMessage('Upload cancelled.');
      } else if (
        err instanceof YotoApiError &&
        (err.status === 401 || (err.status === 403 && err.code === 'unauthorized'))
      ) {
        setNeedsReconnect(true);
        setErrorMessage(
          'Your Yoto session expired. Reconnect your Yoto account to continue.',
        );
      } else {
        setErrorMessage(
          err instanceof Error
            ? err.message
            : 'Unable to upload playlist to Yoto.',
        );
      }
    } finally {
      abortRef.current = null;
      uploadingRef.current = false;
      setIsUploading(false);
      // Reload IndexedDB state even on partial failure/cancel so chapters already
      // checkpointed with `yotoTranscodedSha256` show as cached immediately on retry.
      if (!completedAll) {
        await onPartialProgressSaved?.();
      }
    }
  };

  const renderDevicePlayersSection = (cardId: string) => {
    if (devices.length === 0) return null;
    return (
      <div className="yoto-card" data-testid="yoto-devices-card">
        <div className="yoto-card__title">
          <Speaker size={16} />
          <span>Play directly on a Yoto Player</span>
        </div>
        <div className="yoto-devices">
          {devices.map((device) => {
            const busy = activeDeviceId === device.deviceId;
            return (
              <div
                key={device.deviceId}
                className="yoto-device-row"
                data-testid={`yoto-device-${device.deviceId}`}
              >
                <div className="yoto-device-row__info">
                  <span
                    className={`yoto-device-dot ${device.online ? 'yoto-device-dot--online' : ''}`}
                    aria-hidden="true"
                  />
                  <span className="yoto-device-row__name">
                    {device.name}
                    {!device.online ? ' (Offline)' : ''}
                  </span>
                </div>
                <div className="yoto-device-row__actions">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busy || !device.online}
                    data-testid={`yoto-play-device-${device.deviceId}`}
                    onClick={() => void handlePlayOnDevice(device, cardId)}
                  >
                    {busy ? (
                      <Loader2 size={13} className="spin" />
                    ) : (
                      <Play size={13} />
                    )}
                    Play
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={busy || !device.online}
                    aria-label={`Stop playback on ${device.name}`}
                    onClick={() => void handleStopOnDevice(device)}
                  >
                    <Square size={13} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
        {deviceStatusMsg && (
          <p className="yoto-card__copy" role="status" data-testid="yoto-device-status">
            {deviceStatusMsg}
          </p>
        )}
      </div>
    );
  };

  return (
    <div
      className="sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="yoto-sheet-title"
      data-testid="yoto-upload-sheet"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isUploading) {
          onClose();
        }
      }}
    >
      <div className="sheet-panel yoto-sheet-panel">
        <div className="sheet-header">
          <div className="yoto-sheet-header-text">
            <h2 id="yoto-sheet-title" className="sheet-title">
              Send to Yoto MYO
            </h2>
            <span className="yoto-sheet-subtitle">{project.title}</span>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={isUploading ? handleCancelUpload : onClose}
            aria-label={isUploading ? 'Cancel Yoto upload' : 'Close Yoto upload sheet'}
          >
            <X size={20} />
          </button>
        </div>

        <div className="sheet-body">
          {!isConnected || needsReconnect ? (
            <div className="yoto-card" data-testid="yoto-connect-card">
              <div className="yoto-card__title">
                <Radio size={17} />
                <span>Connect your Yoto account</span>
              </div>
              <p className="yoto-card__copy">
                Sign in directly with Yoto to create Make Your Own playlists,
                generate 16×16 cover icons, and start playback on your Yoto
                Players—straight from this device with no intermediary server.
              </p>
              {errorMessage && (
                <p className="yoto-card__copy" role="alert">
                  {errorMessage}
                </p>
              )}
              <button
                type="button"
                id="yoto-connect-btn"
                className="btn btn-primary"
                onClick={handleConnect}
              >
                <Radio size={16} />
                {yotoAuthState.status === 'expired' || needsReconnect
                  ? 'Reconnect Yoto Account'
                  : 'Connect Yoto Account'}
              </button>
            </div>
          ) : result ? (
            <>
              <div
                className="yoto-card yoto-card--success"
                data-testid="yoto-upload-success"
              >
                <div className="yoto-card__row">
                  <div className="yoto-card__title">
                    <CheckCircle2 size={18} />
                    <span>
                      {result.updatedExisting
                        ? 'Yoto playlist updated'
                        : 'Yoto playlist created'}
                    </span>
                  </div>
                  <span className="badge badge-sage" data-testid="yoto-card-id-badge">
                    ID: {result.cardId}
                  </span>
                </div>

                <p className="yoto-card__copy">
                  {result.totalChapters}{' '}
                  {result.totalChapters === 1 ? 'chapter' : 'chapters'} synced (
                  {result.uploadedChapters} uploaded
                  {result.reusedChapters > 0
                    ? `, ${result.reusedChapters} unchanged reused`
                    : ''}
                  ).
                </p>

                <ol className="yoto-next-steps">
                  <li>
                    Open the <strong>Yoto app</strong> on your phone →{' '}
                    <strong>Library → My Playlists</strong>.
                  </li>
                  <li>
                    {result.updatedExisting
                      ? 'Any MYO card already linked to this playlist will sync automatically over Wi-Fi.'
                      : 'Tap the playlist → Link to a Card → tap your blank MYO card to your phone.'}
                  </li>
                </ol>

                <div className="yoto-actions__row">
                  <a
                    href={YOTO_PLAYLISTS_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn-secondary"
                  >
                    <ExternalLink size={15} />
                    Open Yoto Playlists
                  </a>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={onClose}
                  >
                    Done
                  </button>
                </div>
              </div>

              {renderDevicePlayersSection(result.cardId)}
            </>
          ) : (
            <>
              <div className="yoto-card" data-testid="yoto-summary-card">
                <div className="yoto-card__row">
                  <div className="yoto-card__title">
                    <Radio size={17} />
                    <span>{project.title}</span>
                  </div>
                  <span className="badge badge-sage">Yoto connected</span>
                </div>
                <div className="yoto-stats">
                  <span>
                    {ordered.length}{' '}
                    {ordered.length === 1 ? 'chapter' : 'chapters'}
                  </span>
                  {summary.totalMs > 0 && (
                    <span>{formatHumanDuration(summary.totalMs)}</span>
                  )}
                  <span>{formatBytes(summary.totalBytes)}</span>
                  {project.hasCover && <span>Cover + 16×16 icon</span>}
                </div>
                {summary.cachedCount > 0 && (
                  <p className="yoto-card__copy" data-testid="yoto-incremental-hint">
                    {summary.freshCount === 0
                      ? 'All chapters are already cached on Yoto—only playlist metadata and order will be updated.'
                      : `${summary.cachedCount} unchanged ${summary.cachedCount === 1 ? 'chapter' : 'chapters'} will be reused; ${summary.freshCount} new ${summary.freshCount === 1 ? 'chapter' : 'chapters'} will upload.`}
                  </p>
                )}
              </div>

              {(hasLinkedCard || otherPlaylists.length > 0) && (
                <div
                  className="yoto-mode-group"
                  role="radiogroup"
                  aria-label="Yoto playlist target"
                >
                  {hasLinkedCard && (
                    <button
                      type="button"
                      role="radio"
                      aria-checked={mode === 'update'}
                      disabled={isUploading}
                      className={`yoto-mode-option ${mode === 'update' ? 'yoto-mode-option--active' : ''}`}
                      data-testid="yoto-mode-update"
                      onClick={() => setMode('update')}
                    >
                      <RefreshCw size={16} />
                      <span className="yoto-mode-option__body">
                        <span className="yoto-mode-option__label">
                          Update linked playlist ({project.yotoCardId})
                        </span>
                        <span className="yoto-mode-option__hint">
                          Updates in place—already linked MYO cards sync
                          automatically without re-tapping NFC.
                        </span>
                      </span>
                    </button>
                  )}

                  <button
                    type="button"
                    role="radio"
                    aria-checked={mode === 'create'}
                    disabled={isUploading}
                    className={`yoto-mode-option ${mode === 'create' ? 'yoto-mode-option--active' : ''}`}
                    data-testid="yoto-mode-create"
                    onClick={() => setMode('create')}
                  >
                    <Upload size={16} />
                    <span className="yoto-mode-option__body">
                      <span className="yoto-mode-option__label">
                        Create a new MYO playlist
                      </span>
                      <span className="yoto-mode-option__hint">
                        Creates a new playlist in your Yoto library and links
                        this book to it.
                      </span>
                    </span>
                  </button>

                  {otherPlaylists.length > 0 && (
                    <div
                      role="radio"
                      aria-checked={mode === 'existing'}
                      tabIndex={0}
                      className={`yoto-mode-option ${mode === 'existing' ? 'yoto-mode-option--active' : ''}`}
                      data-testid="yoto-mode-existing"
                      onClick={() => {
                        if (!isUploading) setMode('existing');
                      }}
                      onKeyDown={(e) => {
                        if ((e.key === 'Enter' || e.key === ' ') && !isUploading) {
                          e.preventDefault();
                          setMode('existing');
                        }
                      }}
                    >
                      <ListMusic size={16} />
                      <span className="yoto-mode-option__body">
                        <span className="yoto-mode-option__label">
                          Replace an existing MYO playlist
                        </span>
                        <span className="yoto-mode-option__hint">
                          Overwrite another playlist in your Yoto library in place.
                        </span>
                        {mode === 'existing' && (
                          <select
                            aria-label="Choose existing Yoto playlist"
                            className="yoto-select"
                            data-testid="yoto-existing-select"
                            value={selectedExistingCardId}
                            disabled={isUploading}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) =>
                              setSelectedExistingCardId(e.target.value)
                            }
                          >
                            {otherPlaylists.map((card) => (
                              <option key={card.cardId} value={card.cardId}>
                                {card.title} ({card.cardId})
                              </option>
                            ))}
                          </select>
                        )}
                      </span>
                    </div>
                  )}
                </div>
              )}

              <label className="yoto-toggle-row">
                <span className="yoto-toggle-row__text">
                  <span className="yoto-toggle-row__label">
                    Normalize volume for Yoto Player
                  </span>
                  <span className="yoto-toggle-row__hint">
                    Evens out quiet voice recordings to match standard Yoto cards.
                  </span>
                </span>
                <input
                  type="checkbox"
                  checked={loudnorm}
                  disabled={isUploading}
                  onChange={(e) => setLoudnorm(e.target.checked)}
                />
              </label>

              {warnings.length > 0 && (
                <div
                  className="yoto-card yoto-card--warning"
                  role="alert"
                  data-testid="yoto-limit-warnings"
                >
                  <div className="yoto-card__title">
                    <AlertTriangle size={16} />
                    <span>Yoto MYO limit warning</span>
                  </div>
                  <ul className="yoto-warnings">
                    {warnings.map((w) => (
                      <li key={`${w.code}:${w.message}`}>{w.message}</li>
                    ))}
                  </ul>
                </div>
              )}

              {isUploading && progress && (
                <div className="yoto-card" data-testid="yoto-upload-progress">
                  <div className="yoto-card__title">
                    <Loader2 size={16} className="spin" />
                    <span>Uploading to Yoto…</span>
                  </div>
                  <div
                    className="yoto-progress-bar"
                    role="progressbar"
                    aria-valuenow={progressPercent(progress)}
                    aria-valuemin={0}
                    aria-valuemax={100}
                  >
                    <div
                      className="yoto-progress-bar__fill"
                      style={{ width: `${progressPercent(progress)}%` }}
                    />
                  </div>
                  <p className="yoto-progress-detail">
                    {describeProgress(progress)}
                  </p>
                </div>
              )}

              {errorMessage && !isUploading && (
                <div
                  className="yoto-card yoto-card--error"
                  role="alert"
                  data-testid="yoto-upload-error"
                >
                  <p className="yoto-card__copy">{errorMessage}</p>
                </div>
              )}

              <div className="yoto-actions">
                {isUploading ? (
                  <button
                    type="button"
                    id="yoto-cancel-upload-btn"
                    className="btn btn-secondary"
                    onClick={handleCancelUpload}
                  >
                    Cancel Upload
                  </button>
                ) : (
                  <button
                    type="button"
                    id="yoto-start-upload-btn"
                    className="btn btn-primary"
                    disabled={
                      ordered.length === 0 ||
                      (mode === 'existing' && !selectedExistingCardId)
                    }
                    onClick={() => void handleStartUpload()}
                  >
                    <Upload size={16} />
                    {mode === 'update' && hasLinkedCard
                      ? 'Update Yoto Playlist'
                      : mode === 'existing'
                        ? 'Replace Yoto Playlist'
                        : 'Upload to Yoto'}
                  </button>
                )}
              </div>

              {playableCardId && renderDevicePlayersSection(playableCardId)}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
