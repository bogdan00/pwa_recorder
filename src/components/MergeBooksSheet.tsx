import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpDown,
  GitMerge,
  Loader2,
  Radio,
  X,
} from 'lucide-react';
import type { ActiveDraft, BookProject, Recording } from '../types/models';
import {
  combineMergedChapters,
  type MergeChapterOrder,
} from '../storage/bookMerge';
import { formatDurationMs, formatHumanDuration } from '../utils/format';
import { BookCover } from './BookCover';
import './MergeBooksSheet.css';

export interface MergeBooksSubmission {
  primaryId: string;
  secondaryId: string;
  chapterOrder: MergeChapterOrder;
  coverSource: 'primary' | 'secondary';
  yotoLinkSource: 'primary' | 'secondary';
}

interface MergeBooksSheetProps {
  open: boolean;
  initialPrimary: BookProject | null;
  initialSecondary: BookProject | null;
  recordingsByProject: ReadonlyMap<string, Recording[]>;
  drafts: readonly ActiveDraft[];
  onClose: () => void;
  onConfirmMerge: (submission: MergeBooksSubmission) => Promise<void>;
}

export const MergeBooksSheet: React.FC<MergeBooksSheetProps> = ({
  open,
  initialPrimary,
  initialSecondary,
  recordingsByProject,
  drafts,
  onClose,
  onConfirmMerge,
}) => {
  const [swapped, setSwapped] = useState(false);
  const [chapterOrder, setChapterOrder] = useState<MergeChapterOrder>('append');
  const [coverSource, setCoverSource] = useState<'primary' | 'secondary'>('primary');
  const [yotoLinkSource, setYotoLinkSource] = useState<'primary' | 'secondary'>('primary');
  const [merging, setMerging] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setSwapped(false);
    setChapterOrder('append');
    setMerging(false);
    setError(null);
    if (initialPrimary && initialSecondary) {
      setCoverSource(
        !initialPrimary.hasCover && initialSecondary.hasCover
          ? 'secondary'
          : 'primary',
      );
      setYotoLinkSource(
        !initialPrimary.yotoCardId && initialSecondary.yotoCardId
          ? 'secondary'
          : 'primary',
      );
    } else {
      setCoverSource('primary');
      setYotoLinkSource('primary');
    }
  }, [open, initialPrimary, initialSecondary]);

  const primary = swapped ? initialSecondary : initialPrimary;
  const secondary = swapped ? initialPrimary : initialSecondary;

  const primaryRecs = useMemo(
    () => (primary ? (recordingsByProject.get(primary.id) ?? []) : []),
    [primary, recordingsByProject],
  );
  const secondaryRecs = useMemo(
    () => (secondary ? (recordingsByProject.get(secondary.id) ?? []) : []),
    [secondary, recordingsByProject],
  );

  const previewChapters = useMemo(() => {
    if (!primary || !secondary) return [];
    return combineMergedChapters(
      primary.id,
      primaryRecs,
      secondaryRecs,
      chapterOrder,
      0,
    );
  }, [chapterOrder, primary, primaryRecs, secondary, secondaryRecs]);

  const secondaryDraftCount = useMemo(() => {
    if (!secondary) return 0;
    return drafts.filter((d) => d.projectId === secondary.id).length;
  }, [drafts, secondary]);

  if (!open || !primary || !secondary) return null;

  const primaryTotalMs = primaryRecs.reduce((sum, r) => sum + r.durationMs, 0);
  const secondaryTotalMs = secondaryRecs.reduce((sum, r) => sum + r.durationMs, 0);
  const bothHaveCovers = Boolean(primary.hasCover && secondary.hasCover);
  const bothHaveDifferentYoto = Boolean(
    primary.yotoCardId &&
      secondary.yotoCardId &&
      primary.yotoCardId !== secondary.yotoCardId,
  );
  const singleYotoCardId = !bothHaveDifferentYoto
    ? (primary.yotoCardId ?? secondary.yotoCardId ?? null)
    : null;

  const handleSwap = () => {
    const nextPrimary = secondary;
    const nextSecondary = primary;
    setSwapped((prev) => !prev);
    setCoverSource(
      !nextPrimary.hasCover && nextSecondary.hasCover ? 'secondary' : 'primary',
    );
    setYotoLinkSource(
      !nextPrimary.yotoCardId && nextSecondary.yotoCardId
        ? 'secondary'
        : 'primary',
    );
  };

  const handleConfirm = async () => {
    if (merging) return;
    setMerging(true);
    setError(null);
    try {
      await onConfirmMerge({
        primaryId: primary.id,
        secondaryId: secondary.id,
        chapterOrder,
        coverSource,
        yotoLinkSource,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not merge books.');
      setMerging(false);
    }
  };

  return (
    <div
      className="sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="merge-books-title"
      data-testid="merge-books-sheet"
      onClick={(e) => {
        if (e.target === e.currentTarget && !merging) onClose();
      }}
    >
      <div className="sheet-panel">
        <div className="sheet-header">
          <h2 id="merge-books-title" className="sheet-title">
            Merge Books
          </h2>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            disabled={merging}
            aria-label="Close"
          >
            <X size={20} />
          </button>
        </div>

        <div className="sheet-body">
          <div className="merge-books-pair">
            <div
              className="merge-book-slot merge-book-slot--primary"
              data-testid="merge-primary-slot"
            >
              <BookCover
                projectId={primary.id}
                title={primary.title}
                author={primary.author}
                coverColor={primary.coverColor}
                hasCover={primary.hasCover}
                coverUpdatedAt={primary.coverUpdatedAt}
                className="merge-book-slot__cover"
              />
              <div className="merge-book-slot__info">
                <span className="merge-book-slot__role">Keep (Primary)</span>
                <span className="merge-book-slot__title">{primary.title}</span>
                <span className="merge-book-slot__meta">
                  {primaryRecs.length}{' '}
                  {primaryRecs.length === 1 ? 'chapter' : 'chapters'}
                  {primaryTotalMs > 0
                    ? ` · ${formatHumanDuration(primaryTotalMs)}`
                    : ''}
                </span>
              </div>
            </div>

            <div className="merge-swap-row">
              <button
                type="button"
                id="merge-swap-books-btn"
                className="btn btn-secondary btn-sm"
                onClick={handleSwap}
                disabled={merging}
              >
                <ArrowUpDown size={14} />
                Swap Primary
              </button>
            </div>

            <div
              className="merge-book-slot"
              data-testid="merge-secondary-slot"
            >
              <BookCover
                projectId={secondary.id}
                title={secondary.title}
                author={secondary.author}
                coverColor={secondary.coverColor}
                hasCover={secondary.hasCover}
                coverUpdatedAt={secondary.coverUpdatedAt}
                className="merge-book-slot__cover"
              />
              <div className="merge-book-slot__info">
                <span className="merge-book-slot__role">Merge &amp; Remove</span>
                <span className="merge-book-slot__title">{secondary.title}</span>
                <span className="merge-book-slot__meta">
                  {secondaryRecs.length}{' '}
                  {secondaryRecs.length === 1 ? 'chapter' : 'chapters'}
                  {secondaryTotalMs > 0
                    ? ` · ${formatHumanDuration(secondaryTotalMs)}`
                    : ''}
                </span>
              </div>
            </div>
          </div>

          {/* Chapter ordering toggle */}
          <div className="merge-option-group">
            <span className="field-label">Chapter Order</span>
            <div className="merge-segmented" role="radiogroup" aria-label="Chapter order">
              <button
                type="button"
                role="radio"
                aria-checked={chapterOrder === 'append'}
                className={`merge-segmented__btn ${chapterOrder === 'append' ? 'merge-segmented__btn--active' : ''}`}
                data-testid="merge-order-append"
                onClick={() => setChapterOrder('append')}
                disabled={merging}
              >
                <span className="merge-segmented__label">Keep grouped</span>
                <span className="merge-segmented__sub">Primary, then merged</span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={chapterOrder === 'chronological'}
                className={`merge-segmented__btn ${chapterOrder === 'chronological' ? 'merge-segmented__btn--active' : ''}`}
                data-testid="merge-order-chronological"
                onClick={() => setChapterOrder('chronological')}
                disabled={merging}
              >
                <span className="merge-segmented__label">Chronological</span>
                <span className="merge-segmented__sub">By recorded date</span>
              </button>
            </div>
          </div>

          {/* Cover conflict selector when both books have custom cover photos */}
          {bothHaveCovers && (
            <div className="merge-option-group">
              <span className="field-label">Cover Photo to Keep</span>
              <div className="merge-segmented" role="radiogroup" aria-label="Cover photo to keep">
                <button
                  type="button"
                  role="radio"
                  aria-checked={coverSource === 'primary'}
                  className={`merge-segmented__btn ${coverSource === 'primary' ? 'merge-segmented__btn--active' : ''}`}
                  data-testid="merge-cover-primary"
                  onClick={() => setCoverSource('primary')}
                  disabled={merging}
                >
                  <span className="merge-segmented__label">{primary.title}</span>
                  <span className="merge-segmented__sub">Primary cover</span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={coverSource === 'secondary'}
                  className={`merge-segmented__btn ${coverSource === 'secondary' ? 'merge-segmented__btn--active' : ''}`}
                  data-testid="merge-cover-secondary"
                  onClick={() => setCoverSource('secondary')}
                  disabled={merging}
                >
                  <span className="merge-segmented__label">{secondary.title}</span>
                  <span className="merge-segmented__sub">Secondary cover</span>
                </button>
              </div>
            </div>
          )}

          {/* Yoto link selector when both books link to different Yoto playlists */}
          {bothHaveDifferentYoto ? (
            <div className="merge-option-group">
              <span className="field-label">Yoto MYO Playlist Link</span>
              <div className="merge-segmented" role="radiogroup" aria-label="Yoto playlist link to keep">
                <button
                  type="button"
                  role="radio"
                  aria-checked={yotoLinkSource === 'primary'}
                  className={`merge-segmented__btn ${yotoLinkSource === 'primary' ? 'merge-segmented__btn--active' : ''}`}
                  data-testid="merge-yoto-primary"
                  onClick={() => setYotoLinkSource('primary')}
                  disabled={merging}
                >
                  <span className="merge-segmented__label">Yoto · {primary.yotoCardId}</span>
                  <span className="merge-segmented__sub">{primary.title}</span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={yotoLinkSource === 'secondary'}
                  className={`merge-segmented__btn ${yotoLinkSource === 'secondary' ? 'merge-segmented__btn--active' : ''}`}
                  data-testid="merge-yoto-secondary"
                  onClick={() => setYotoLinkSource('secondary')}
                  disabled={merging}
                >
                  <span className="merge-segmented__label">Yoto · {secondary.yotoCardId}</span>
                  <span className="merge-segmented__sub">{secondary.title}</span>
                </button>
              </div>
            </div>
          ) : (
            singleYotoCardId && (
              <div className="merge-notice" role="status">
                <Radio size={15} className="merge-notice__icon" />
                <span>
                  Linked Yoto playlist <strong>{singleYotoCardId}</strong> will be
                  kept on <strong>{primary.title}</strong>. Tap{' '}
                  <strong>Update Yoto</strong> afterwards to push the merged
                  chapters.
                </span>
              </div>
            )
          )}

          {secondaryDraftCount > 0 && (
            <div className="merge-notice merge-notice--amber" role="status">
              <AlertTriangle size={15} className="merge-notice__icon" />
              <span>
                {secondaryDraftCount === 1
                  ? 'An unfinished recording draft'
                  : `${secondaryDraftCount} unfinished recording drafts`}{' '}
                from <strong>{secondary.title}</strong> will move to{' '}
                <strong>{primary.title}</strong>.
              </span>
            </div>
          )}

          {/* Combined chapter preview */}
          <div className="merge-preview">
            <span className="field-label">
              Resulting Chapters ({previewChapters.length})
            </span>
            <div className="merge-preview__list" data-testid="merge-chapter-preview">
              {previewChapters.length === 0 ? (
                <div className="merge-preview__empty">
                  No chapters yet — both books are currently empty.
                </div>
              ) : (
                previewChapters.map((rec, idx) => (
                  <div key={rec.id} className="merge-preview__row">
                    <span className="merge-preview__num">
                      {String(idx + 1).padStart(2, '0')}
                    </span>
                    <span className="merge-preview__name">{rec.name}</span>
                    {rec.recordedBy && (
                      <span className="merge-preview__narrator">
                        {rec.recordedBy}
                      </span>
                    )}
                    {rec.durationMs > 0 && (
                      <span className="merge-preview__dur">
                        {formatDurationMs(rec.durationMs)}
                      </span>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>

          {error && (
            <div className="merge-error" role="alert">
              {error}
            </div>
          )}
        </div>

        <div className="sheet-footer">
          <button
            type="button"
            className="btn btn-ghost"
            onClick={onClose}
            disabled={merging}
          >
            Cancel
          </button>
          <button
            type="button"
            id="confirm-merge-books-btn"
            className="btn btn-primary"
            onClick={() => void handleConfirm()}
            disabled={merging}
          >
            {merging ? (
              <>
                <Loader2 size={16} className="spin" />
                Merging…
              </>
            ) : (
              <>
                <GitMerge size={16} />
                Merge Books
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
