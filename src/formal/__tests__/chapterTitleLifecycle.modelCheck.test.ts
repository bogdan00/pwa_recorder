/**
 * Tier 1 Formal Verification: Save Dialog On-Device Chapter Title Lifecycle
 * Explicit-State BFS Model Check + Automated Positive/Negative Conformance +
 * Real `<SaveRecordingSheet>` Async Cancellation & Non-Clobbering Proofs (ADR-11, ADR-14).
 */

import React from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type ChapterTitleDialogState,
  createInitialChapterTitleState,
  reduceChapterTitleDialogState,
} from '../../ai/chapterTitleController';
import type { ChapterTitleDetectionResult } from '../../ai/chapterTitleIntelligence';
import { SaveRecordingSheet } from '../../components/SaveRecordingSheet';
import { modelCheck, verifyConformance } from '../core/modelChecker';
import {
  createChapterTitleLifecycleLts,
  type ChapterTitleFormalAction,
  type ChapterTitleFormalState,
} from '../specs/chapterTitleLifecycleSpec';

const DEFAULT_NAME = 'Chapter 3';
const USER_CUSTOM_NAME = 'Bedtime Special';
const AI_DETECTED_NAME = 'Chapter 3 — The Lantern on the Pier';

function abstractDialogState(
  s: ChapterTitleDialogState,
): ChapterTitleFormalState {
  const aiActive = s.aiPhase === 'analyzing' || s.aiPhase === 'downloading';
  const nameSource: ChapterTitleFormalState['nameSource'] =
    s.nameValue === AI_DETECTED_NAME
      ? 'ai'
      : s.nameValue === USER_CUSTOM_NAME
        ? 'user'
        : 'default';

  return {
    open: s.open,
    isSaving: s.isSaving,
    userEdited: s.userEdited,
    nameSource,
    aiActive,
    hasPendingSuggestion: s.pendingSuggestion !== null,
    requestEpoch: s.requestEpoch,
    inFlightEpoch: aiActive ? s.requestEpoch : 0,
  };
}

describe('Tier 1 Formal Verification: Chapter Title Dialog Lifecycle (BFS + Conformance)', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('exhaustively model-checks all reachable states, safety invariants, and reachability goals', () => {
    const lts = createChapterTitleLifecycleLts(4);
    const cert = modelCheck(lts);

    expect(cert.statesExplored).toBeGreaterThan(30);
    expect(cert.transitionsExplored).toBeGreaterThan(80);
    expect(cert.reachedGoals).toHaveLength(5);
  });

  it('proves positive + negative conformance of production reduceChapterTitleDialogState against BFS traces', async () => {
    const lts = createChapterTitleLifecycleLts(3);
    const cert = modelCheck(lts);
    const report = await verifyConformance<
      ChapterTitleFormalState,
      ChapterTitleFormalAction,
      { state: ChapterTitleDialogState }
    >(
      lts,
      cert,
      {
        createImpl: () => ({
          state: createInitialChapterTitleState(DEFAULT_NAME),
        }),
        execute: (impl, action) => {
          switch (action) {
            case 'open_idle':
              impl.state = reduceChapterTitleDialogState(impl.state, {
                type: 'open',
                defaultName: DEFAULT_NAME,
                startAutoDetect: false,
              });
              break;
            case 'open_auto':
              impl.state = reduceChapterTitleDialogState(impl.state, {
                type: 'open',
                defaultName: DEFAULT_NAME,
                startAutoDetect: true,
              });
              break;
            case 'trigger_detect':
              impl.state = reduceChapterTitleDialogState(impl.state, {
                type: 'trigger_detect',
              });
              break;
            case 'user_edit':
              impl.state = reduceChapterTitleDialogState(impl.state, {
                type: 'user_edit',
                value: USER_CUSTOM_NAME,
              });
              break;
            case 'ai_result_current':
              impl.state = reduceChapterTitleDialogState(impl.state, {
                type: 'ai_result',
                epoch: impl.state.requestEpoch,
                status: 'detected',
                title: AI_DETECTED_NAME,
                transcript: 'Chapter three, the lantern on the pier.',
                engine: 'whisper-on-device',
              });
              break;
            case 'ai_result_stale':
              impl.state = reduceChapterTitleDialogState(impl.state, {
                type: 'ai_result',
                epoch: Math.max(0, impl.state.requestEpoch - 1),
                status: 'detected',
                title: 'Stale Wrong Chapter',
                transcript: 'Stale transcript.',
                engine: 'whisper-on-device',
              });
              break;
            case 'ai_error_current':
              impl.state = reduceChapterTitleDialogState(impl.state, {
                type: 'ai_error',
                epoch: impl.state.requestEpoch,
                message: 'Offline before model cached',
              });
              break;
            case 'apply_suggestion':
              impl.state = reduceChapterTitleDialogState(impl.state, {
                type: 'apply_suggestion',
              });
              break;
            case 'revert_to_default':
              impl.state = reduceChapterTitleDialogState(impl.state, {
                type: 'revert_to_default',
              });
              break;
            case 'begin_save':
              impl.state = reduceChapterTitleDialogState(impl.state, {
                type: 'begin_save',
              });
              break;
            case 'save_failed':
              impl.state = reduceChapterTitleDialogState(impl.state, {
                type: 'save_failed',
              });
              break;
            case 'close':
              impl.state = reduceChapterTitleDialogState(impl.state, {
                type: 'close',
              });
              break;
          }
        },
        observe: (impl) => abstractDialogState(impl.state),
        // Exclude actions whose spec guard is only our BFS maxEpoch bound from negative probing
        // so real unbounded epoch transitions aren't misclassified as disabled at epoch === 3.
        negativeProbeActions: [
          'user_edit',
          'ai_result_current',
          'ai_result_stale',
          'ai_error_current',
          'apply_suggestion',
          'revert_to_default',
          'save_failed',
        ],
      },
      { maxTraces: 120 },
    );

    expect(report.tracesReplayed).toBeGreaterThan(20);
    expect(report.enabledStepsVerified).toBeGreaterThan(50);
    expect(report.disabledGuardsVerified).toBeGreaterThan(20);
  });

  it('proves real <SaveRecordingSheet> never clobbers user typing, cancels stale epochs on reopen, and never blocks Save', async () => {
    let resolveFirst!: (res: ChapterTitleDetectionResult) => void;
    let firstSignal!: AbortSignal;
    let callCount = 0;

    const onDetect = vi.fn(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise<ChapterTitleDetectionResult>((resolve) => {
          callCount += 1;
          if (callCount === 1) {
            firstSignal = signal;
            resolveFirst = resolve;
          } else {
            resolve({
              status: 'detected',
              title: 'Chapter 3 — The Silver Compass',
              transcript: 'Chapter three, the silver compass.',
              engine: 'builtin-audio-ai',
            });
          }
        }),
    );

    const onConfirmSave = vi.fn();

    const { rerender } = render(
      React.createElement(SaveRecordingSheet, {
        open: true,
        defaultName: DEFAULT_NAME,
        durationMs: 12_000,
        specLabel: '128k · Mic',
        isPreviewPlaying: false,
        isSaving: false,
        encodeProgress: 0,
        errorMessage: null,
        autoChapterTitleMode: 'on',
        onDetectChapterTitle: onDetect,
        onTogglePreview: vi.fn(),
        onBackToRecording: vi.fn(),
        onConfirmSave,
      }),
    );

    await waitFor(() => expect(onDetect).toHaveBeenCalledTimes(1));

    // User immediately edits input while AI is still running
    const input = screen.getByLabelText('Recording Name') as HTMLInputElement;
    fireEvent.change(input, { target: { value: USER_CUSTOM_NAME } });
    expect(input.value).toBe(USER_CUSTOM_NAME);

    // Save button must remain enabled while AI is in flight
    const saveBtn = screen.getByRole('button', { name: /save recording/i });
    expect(saveBtn).not.toBeDisabled();

    // Late AI result arrives -> MUST NOT overwrite user's text; shows 1-tap suggestion instead
    await act(async () => {
      resolveFirst({
        status: 'detected',
        title: AI_DETECTED_NAME,
        transcript: 'Chapter three, the lantern on the pier.',
        engine: 'whisper-on-device',
      });
    });

    expect(input.value).toBe(USER_CUSTOM_NAME);
    expect(screen.getByTestId('chapter-title-ai-suggestion')).toHaveTextContent(
      AI_DETECTED_NAME,
    );

    // Explicit 1-tap "Use title" applies suggestion
    fireEvent.click(screen.getByTestId('chapter-title-apply-suggestion-btn'));
    expect(input.value).toBe(AI_DETECTED_NAME);

    // Closing dialog aborts any active controller & reopening starts fresh epoch
    rerender(
      React.createElement(SaveRecordingSheet, {
        open: false,
        defaultName: DEFAULT_NAME,
        durationMs: 12_000,
        specLabel: '128k · Mic',
        isPreviewPlaying: false,
        isSaving: false,
        encodeProgress: 0,
        errorMessage: null,
        autoChapterTitleMode: 'on',
        onDetectChapterTitle: onDetect,
        onTogglePreview: vi.fn(),
        onBackToRecording: vi.fn(),
        onConfirmSave,
      }),
    );
    expect(firstSignal.aborted).toBe(true);

    rerender(
      React.createElement(SaveRecordingSheet, {
        open: true,
        defaultName: DEFAULT_NAME,
        durationMs: 15_000,
        specLabel: '128k · Mic',
        isPreviewPlaying: false,
        isSaving: false,
        encodeProgress: 0,
        errorMessage: null,
        autoChapterTitleMode: 'on',
        onDetectChapterTitle: onDetect,
        onTogglePreview: vi.fn(),
        onBackToRecording: vi.fn(),
        onConfirmSave,
      }),
    );

    await waitFor(() => {
      expect(
        (screen.getByLabelText('Recording Name') as HTMLInputElement).value,
      ).toBe('Chapter 3 — The Silver Compass');
    });
  });
});
