import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Loader2,
  Radio,
  RefreshCw,
  Upload,
  X,
} from 'lucide-react';
import type { BookProject, Recording } from '../types/models';
import { formatBytes, formatHumanDuration } from '../utils/format';
import { type YotoAuthState, yotoAuth } from '../yoto/yotoAuth';
import { YotoApiError } from '../yoto/yotoClient';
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
}

const YOTO_PLAYLISTS_URL = 'https://my.yotoplay.com/my-cards/playlists';

function describeProgress(progress: YotoUploadProgress): string {
  const stepNum = Math.min(progress.currentChapterIndex + 1, progress.totalChapters);
  switch (progress.phase) {
    case 'preparing':
      return 'Preparing audiobook for Yoto…';
    case 'uploading_cover':
      return 'Uploading book cover artwork…';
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
  return Math.min(92, Math.round(12 + ((doneFraction + subStep / total) * 80)));
}

export const YotoUploadSheet: React.FC<YotoUploadSheetProps> = ({
  open,
  project,
  recordings,
  yotoAuthState,
  ensureRecordingBlob,
  onClose,
  onUploadComplete,
}) => {
  const [mode, setMode] = useState<'update' | 'create'>('create');
  const [isUploading, setIsUploading] = useState(false);
  const [progress, setProgress] = useState<YotoUploadProgress | null>(null);
  const [result, setResult] = useState<UploadBookToYotoResult | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [needsReconnect, setNeedsReconnect] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!open || !project) {
      abortRef.current?.abort();
      abortRef.current = null;
      setIsUploading(false);
      setProgress(null);
      setResult(null);
      setErrorMessage(null);
      setNeedsReconnect(false);
      return;
    }
    setMode(project.yotoCardId ? 'update' : 'create');
    setResult(null);
    setErrorMessage(null);
    setNeedsReconnect(false);
    // Intentionally omit project.yotoCardId so saving yotoCardId on completion
    // does not clear the upload success screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, project?.id]);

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
      if (isChapterCachedForYoto(rec)) {
        cachedCount += 1;
      }
    }
    return {
      totalMs,
      totalBytes,
      cachedCount,
      freshCount: ordered.length - cachedCount,
    };
  }, [ordered]);

  const warnings = useMemo(() => validateYotoMyoLimits(ordered), [ordered]);

  if (!open || !project) return null;

  const isConnected = yotoAuthState.status === 'connected';
  const hasLinkedCard = Boolean(project.yotoCardId);

  const handleConnect = () => {
    void yotoAuth.startSignIn({ returnProjectId: project.id });
  };

  const handleCancelUpload = () => {
    abortRef.current?.abort();
  };

  const handleStartUpload = async () => {
    if (isUploading || ordered.length === 0) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setIsUploading(true);
    setErrorMessage(null);
    setNeedsReconnect(false);
    setResult(null);

    try {
      const uploadResult = await uploadBookToYoto({
        project,
        recordings: ordered,
        targetCardId: mode === 'update' && project.yotoCardId ? project.yotoCardId : null,
        ensureRecordingBlob,
        onProgress: setProgress,
        signal: controller.signal,
      });
      setResult(uploadResult);
      await onUploadComplete(uploadResult);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setErrorMessage('Upload cancelled.');
      } else if (err instanceof YotoApiError && err.status === 401) {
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
      setIsUploading(false);
    }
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
                Sign in directly with Yoto to create a Make Your Own playlist from
                this audiobook&apos;s chapters and cover art. Your audio uploads
                straight from this device to Yoto—no intermediary server.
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
                  {project.hasCover && <span>Includes cover art</span>}
                </div>
                {summary.cachedCount > 0 && (
                  <p className="yoto-card__copy" data-testid="yoto-incremental-hint">
                    {summary.freshCount === 0
                      ? 'All chapters are already cached on Yoto—only playlist metadata and order will be updated.'
                      : `${summary.cachedCount} unchanged ${summary.cachedCount === 1 ? 'chapter' : 'chapters'} will be reused; ${summary.freshCount} new ${summary.freshCount === 1 ? 'chapter' : 'chapters'} will upload.`}
                  </p>
                )}
              </div>

              {hasLinkedCard && (
                <div className="yoto-mode-group" role="radiogroup" aria-label="Yoto playlist target">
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
                        Updates in place—already linked MYO cards sync automatically
                        without re-tapping NFC.
                      </span>
                    </span>
                  </button>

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
                        Creates a separate playlist in your Yoto library and links
                        this book to the new ID.
                      </span>
                    </span>
                  </button>
                </div>
              )}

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
                    disabled={ordered.length === 0}
                    onClick={() => void handleStartUpload()}
                  >
                    <Upload size={16} />
                    {mode === 'update' && hasLinkedCard
                      ? 'Update Yoto Playlist'
                      : 'Upload to Yoto'}
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
