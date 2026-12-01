import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  GripVertical,
  Loader2,
  X,
} from 'lucide-react';
import type { Recording } from '../types/models';
import { formatDurationMs } from '../utils/format';
import './ChapterReorderList.css';

interface ChapterReorderListProps {
  recordings: Recording[];
  onCancel: () => void;
  onSaveOrder: (orderedIds: string[]) => Promise<void>;
}

interface ActiveDragState {
  id: string;
  pointerId: number;
  anchorClientY: number;
}

export const ChapterReorderList: React.FC<ChapterReorderListProps> = ({
  recordings,
  onCancel,
  onSaveOrder,
}) => {
  const originalIds = useMemo(
    () => recordings.map((r) => r.id),
    [recordings],
  );
  const byId = useMemo(
    () => new Map(recordings.map((r) => [r.id, r])),
    [recordings],
  );

  const [draftIds, setDraftIds] = useState<string[]>(() => originalIds);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOffsetY, setDragOffsetY] = useState(0);
  const [isSaving, setIsSaving] = useState(false);

  const draftIdsRef = useRef<string[]>(draftIds);
  draftIdsRef.current = draftIds;

  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const dragRef = useRef<ActiveDragState | null>(null);

  // Keep draft synchronized if recordings list changes externally while not dragging
  useEffect(() => {
    if (dragRef.current) return;
    setDraftIds((prev) => {
      const validSet = new Set(originalIds);
      const kept = prev.filter((id) => validSet.has(id));
      const missing = originalIds.filter((id) => !kept.includes(id));
      return [...kept, ...missing];
    });
  }, [originalIds]);

  const hasChanges = useMemo(() => {
    if (draftIds.length !== originalIds.length) return true;
    return draftIds.some((id, idx) => id !== originalIds[idx]);
  }, [draftIds, originalIds]);

  const movedCount = useMemo(() => {
    let count = 0;
    draftIds.forEach((id, idx) => {
      if (originalIds[idx] !== id) count += 1;
    });
    return count;
  }, [draftIds, originalIds]);

  const moveByIndex = (fromIdx: number, toIdx: number) => {
    if (fromIdx === toIdx || toIdx < 0 || toIdx >= draftIdsRef.current.length) {
      return;
    }
    setDraftIds((prev) => {
      const next = prev.slice();
      const [moved] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, moved);
      return next;
    });
  };

  const handlePointerDown = (
    id: string,
    e: React.PointerEvent<HTMLButtonElement>,
  ) => {
    if (isSaving) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic pointer events in tests may not support capture
    }
    dragRef.current = {
      id,
      pointerId: e.pointerId,
      anchorClientY: e.clientY,
    };
    setDraggingId(id);
    setDragOffsetY(0);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== e.pointerId) return;
    e.preventDefault();

    const ids = draftIdsRef.current;
    const currentIndex = ids.indexOf(active.id);
    if (currentIndex < 0) return;

    // Gentle viewport edge auto-scroll for long chapter lists
    const edgeThreshold = 72;
    if (e.clientY < edgeThreshold) {
      window.scrollBy(0, -10);
    } else if (e.clientY > window.innerHeight - edgeThreshold) {
      window.scrollBy(0, 10);
    }

    // Find target index by comparing pointer Y against sibling row midpoints
    let targetIndex = currentIndex;
    for (let i = 0; i < ids.length; i += 1) {
      if (i === currentIndex) continue;
      const el = rowRefs.current.get(ids[i]);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      const midY = rect.top + rect.height / 2;
      if (i < currentIndex && e.clientY < midY) {
        targetIndex = i;
        break;
      }
      if (i > currentIndex && e.clientY > midY) {
        targetIndex = i;
      }
    }

    if (targetIndex !== currentIndex) {
      const currentEl = rowRefs.current.get(active.id);
      const targetEl = rowRefs.current.get(ids[targetIndex]);
      if (currentEl && targetEl) {
        const currentRect = currentEl.getBoundingClientRect();
        const targetRect = targetEl.getBoundingClientRect();
        // Keep the lifted card smoothly anchored under the pointer across swaps
        const visualShift =
          targetIndex > currentIndex
            ? targetRect.bottom - currentRect.bottom
            : targetRect.top - currentRect.top;
        active.anchorClientY += visualShift;
      }
      const next = ids.slice();
      const [moved] = next.splice(currentIndex, 1);
      next.splice(targetIndex, 0, moved);
      draftIdsRef.current = next;
      setDraftIds(next);
    }

    setDragOffsetY(e.clientY - active.anchorClientY);
  };

  const finishDrag = (e: React.PointerEvent<HTMLButtonElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== e.pointerId) return;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore synthetic events
    }
    dragRef.current = null;
    setDraggingId(null);
    setDragOffsetY(0);
  };

  const handleKeyDown = (
    idx: number,
    e: React.KeyboardEvent<HTMLButtonElement>,
  ) => {
    if (isSaving) return;
    if (e.key === 'ArrowUp' && idx > 0) {
      e.preventDefault();
      moveByIndex(idx, idx - 1);
    } else if (e.key === 'ArrowDown' && idx < draftIds.length - 1) {
      e.preventDefault();
      moveByIndex(idx, idx + 1);
    } else if (e.key === 'Home' && idx > 0) {
      e.preventDefault();
      moveByIndex(idx, 0);
    } else if (e.key === 'End' && idx < draftIds.length - 1) {
      e.preventDefault();
      moveByIndex(idx, draftIds.length - 1);
    }
  };

  const handleSave = async () => {
    if (isSaving) return;
    if (!hasChanges) {
      onCancel();
      return;
    }
    setIsSaving(true);
    try {
      await onSaveOrder(draftIds);
      onCancel();
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="reorder-mode" data-testid="chapter-reorder-mode">
      <div className="reorder-mode__bar">
        <div className="reorder-mode__status">
          <span className="reorder-mode__title">Reorder Chapters</span>
          <span className="reorder-mode__hint">
            {hasChanges
              ? `${movedCount} ${movedCount === 1 ? 'position' : 'positions'} updated`
              : 'Drag handles to rearrange chapters'}
          </span>
        </div>
        <div className="reorder-mode__actions">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            id="cancel-chapter-order-btn"
            onClick={onCancel}
            disabled={isSaving}
          >
            <X size={14} />
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            id="save-chapter-order-btn"
            onClick={() => void handleSave()}
            disabled={isSaving}
          >
            {isSaving ? (
              <>
                <Loader2 size={14} className="spin" />
                Saving…
              </>
            ) : (
              <>
                <Check size={14} />
                Save Order
              </>
            )}
          </button>
        </div>
      </div>

      <div
        className="reorder-list"
        role="list"
        aria-label="Drag chapters to reorder"
      >
        {draftIds.map((id, idx) => {
          const rec = byId.get(id);
          if (!rec) return null;
          const isDragging = draggingId === id;
          const origIdx = originalIds.indexOf(id);
          const shifted = origIdx >= 0 && origIdx !== idx;

          return (
            <div
              key={id}
              ref={(el) => {
                if (el) rowRefs.current.set(id, el);
                else rowRefs.current.delete(id);
              }}
              role="listitem"
              data-testid={`reorder-row-${id}`}
              data-index={idx}
              className={`reorder-row ${isDragging ? 'reorder-row--dragging' : ''} ${
                shifted ? 'reorder-row--shifted' : ''
              }`}
              style={
                isDragging
                  ? { transform: `translate3d(0, ${dragOffsetY}px, 0)` }
                  : undefined
              }
            >
              <button
                type="button"
                className="reorder-row__handle"
                data-testid={`drag-handle-${id}`}
                aria-label={`Drag to reorder ${rec.name}`}
                aria-roledescription="draggable handle"
                onPointerDown={(e) => handlePointerDown(id, e)}
                onPointerMove={handlePointerMove}
                onPointerUp={finishDrag}
                onPointerCancel={finishDrag}
                onKeyDown={(e) => handleKeyDown(idx, e)}
                disabled={isSaving}
              >
                <GripVertical size={18} aria-hidden="true" />
              </button>

              <span className="reorder-row__index font-mono">
                {String(idx + 1).padStart(2, '0')}
              </span>

              <div className="reorder-row__info">
                <span className="reorder-row__title">{rec.name}</span>
                <span className="reorder-row__meta">
                  {rec.durationMs > 0 ? formatDurationMs(rec.durationMs) : ''}
                  {shifted ? `${rec.durationMs > 0 ? ' · ' : ''}was #${origIdx + 1}` : ''}
                </span>
              </div>

              <div className="reorder-row__nudges">
                <button
                  type="button"
                  className="icon-btn reorder-row__nudge-btn"
                  onClick={() => moveByIndex(idx, idx - 1)}
                  disabled={isSaving || idx === 0}
                  aria-label={`Move ${rec.name} up`}
                >
                  <ArrowUp size={15} />
                </button>
                <button
                  type="button"
                  className="icon-btn reorder-row__nudge-btn"
                  onClick={() => moveByIndex(idx, idx + 1)}
                  disabled={isSaving || idx === draftIds.length - 1}
                  aria-label={`Move ${rec.name} down`}
                >
                  <ArrowDown size={15} />
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
