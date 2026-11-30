/**
 * Pure, formally verified state machine controller for Save Dialog On-Device Chapter Title
 * pre-population (ADR-11, ADR-14).
 *
 * Guarantees (proven via Tier 1 BFS + Conformance and Tier 2 Z3 SMT):
 *  1. Non-clobbering user precedence: once `userEdited === true`, no late AI completion
 *     ever overwrites `nameValue` (it surfaces as `pendingSuggestion` instead).
 *  2. Monotonic epoch cancellation: closing the sheet, starting save, or retrying increments
 *     `requestEpoch` so late responses with `epoch !== requestEpoch` are dropped.
 *  3. Non-blocking save: saving can start in any AI status and immediately cancels in-flight work.
 *  4. Clean 1-tap apply / revert semantics.
 */

import type { ChapterTitleEngine } from './chapterTitleIntelligence';

export type ChapterTitleUiPhase =
  | 'idle'
  | 'downloading'
  | 'analyzing'
  | 'applied'
  | 'suggested'
  | 'no_title'
  | 'no_speech'
  | 'error';

export interface ChapterTitleDialogState {
  readonly open: boolean;
  readonly isSaving: boolean;
  readonly defaultName: string;
  readonly nameValue: string;
  readonly userEdited: boolean;
  readonly requestEpoch: number;
  readonly aiPhase: ChapterTitleUiPhase;
  readonly downloadProgress: number | null; // 0..1 when downloading
  readonly statusDetail: string | null;
  readonly appliedTitle: string | null;
  readonly pendingSuggestion: string | null;
  readonly transcript: string | null;
  readonly engine: ChapterTitleEngine | null;
  readonly errorMessage: string | null;
}

export type ChapterTitleDialogAction =
  | { type: 'open'; defaultName: string; startAutoDetect: boolean }
  | { type: 'close' }
  | { type: 'trigger_detect' }
  | { type: 'user_edit'; value: string }
  | {
      type: 'ai_progress';
      epoch: number;
      phase: 'preparing' | 'downloading' | 'analyzing';
      progress?: number;
      detail: string;
    }
  | {
      type: 'ai_result';
      epoch: number;
      status: 'detected' | 'no_title' | 'no_speech';
      title: string | null;
      transcript: string;
      engine: ChapterTitleEngine;
    }
  | { type: 'ai_error'; epoch: number; message: string }
  | { type: 'apply_suggestion' }
  | { type: 'revert_to_default' }
  | { type: 'begin_save' }
  | { type: 'save_failed' };

export function createInitialChapterTitleState(
  defaultName = 'Chapter 1',
): ChapterTitleDialogState {
  return {
    open: false,
    isSaving: false,
    defaultName,
    nameValue: defaultName,
    userEdited: false,
    requestEpoch: 0,
    aiPhase: 'idle',
    downloadProgress: null,
    statusDetail: null,
    appliedTitle: null,
    pendingSuggestion: null,
    transcript: null,
    engine: null,
    errorMessage: null,
  };
}

export function reduceChapterTitleDialogState(
  state: ChapterTitleDialogState,
  action: ChapterTitleDialogAction,
): ChapterTitleDialogState {
  switch (action.type) {
    case 'open': {
      const nextEpoch = state.requestEpoch + 1;
      return {
        open: true,
        isSaving: false,
        defaultName: action.defaultName,
        nameValue: action.defaultName,
        userEdited: false,
        requestEpoch: nextEpoch,
        aiPhase: action.startAutoDetect ? 'analyzing' : 'idle',
        downloadProgress: null,
        statusDetail: action.startAutoDetect ? 'Checking opening audio…' : null,
        appliedTitle: null,
        pendingSuggestion: null,
        transcript: null,
        engine: null,
        errorMessage: null,
      };
    }

    case 'close': {
      if (!state.open || state.isSaving) return state;
      return {
        ...state,
        open: false,
        requestEpoch: state.requestEpoch + 1,
        aiPhase: 'idle',
        downloadProgress: null,
        statusDetail: null,
        pendingSuggestion: null,
        errorMessage: null,
      };
    }

    case 'trigger_detect': {
      if (!state.open || state.isSaving) return state;
      return {
        ...state,
        requestEpoch: state.requestEpoch + 1,
        aiPhase: 'analyzing',
        downloadProgress: null,
        statusDetail: 'Checking opening audio…',
        pendingSuggestion: null,
        errorMessage: null,
      };
    }

    case 'user_edit': {
      if (!state.open || state.isSaving) return state;
      const isApplied =
        state.aiPhase === 'applied' && action.value === state.appliedTitle;
      return {
        ...state,
        nameValue: action.value,
        userEdited: true,
        // Keep pendingSuggestion visible if user edits while a suggestion is waiting
        appliedTitle: isApplied ? state.appliedTitle : null,
        aiPhase:
          state.aiPhase === 'applied' && !isApplied ? 'idle' : state.aiPhase,
      };
    }

    case 'ai_progress': {
      if (
        !state.open ||
        state.isSaving ||
        action.epoch !== state.requestEpoch
      ) {
        return state;
      }
      if (state.aiPhase !== 'analyzing' && state.aiPhase !== 'downloading') {
        return state;
      }
      const nextPhase: ChapterTitleUiPhase =
        action.phase === 'downloading' ? 'downloading' : 'analyzing';
      return {
        ...state,
        aiPhase: nextPhase,
        downloadProgress:
          nextPhase === 'downloading' && typeof action.progress === 'number'
            ? Math.max(0, Math.min(1, action.progress))
            : null,
        statusDetail: action.detail,
      };
    }

    case 'ai_result': {
      if (
        !state.open ||
        state.isSaving ||
        action.epoch !== state.requestEpoch
      ) {
        return state;
      }
      if (state.aiPhase !== 'analyzing' && state.aiPhase !== 'downloading') {
        return state;
      }

      if (action.status === 'no_speech') {
        return {
          ...state,
          aiPhase: 'no_speech',
          downloadProgress: null,
          statusDetail: null,
          pendingSuggestion: null,
          transcript: null,
          engine: action.engine,
          errorMessage: null,
        };
      }

      const trimmedTitle = action.title?.trim() || null;
      if (action.status === 'no_title' || !trimmedTitle) {
        return {
          ...state,
          aiPhase: 'no_title',
          downloadProgress: null,
          statusDetail: null,
          pendingSuggestion: null,
          transcript: action.transcript || null,
          engine: action.engine,
          errorMessage: null,
        };
      }

      // CRITICAL INVARIANT: Never overwrite user's manual edits!
      if (state.userEdited) {
        return {
          ...state,
          aiPhase: 'suggested',
          downloadProgress: null,
          statusDetail: null,
          appliedTitle: null,
          pendingSuggestion: trimmedTitle,
          transcript: action.transcript || null,
          engine: action.engine,
          errorMessage: null,
        };
      }

      return {
        ...state,
        nameValue: trimmedTitle,
        aiPhase: 'applied',
        downloadProgress: null,
        statusDetail: null,
        appliedTitle: trimmedTitle,
        pendingSuggestion: null,
        transcript: action.transcript || null,
        engine: action.engine,
        errorMessage: null,
      };
    }

    case 'ai_error': {
      if (
        !state.open ||
        state.isSaving ||
        action.epoch !== state.requestEpoch
      ) {
        return state;
      }
      if (state.aiPhase !== 'analyzing' && state.aiPhase !== 'downloading') {
        return state;
      }
      return {
        ...state,
        aiPhase: 'error',
        downloadProgress: null,
        statusDetail: null,
        pendingSuggestion: null,
        errorMessage: action.message,
      };
    }

    case 'apply_suggestion': {
      if (!state.open || state.isSaving || !state.pendingSuggestion) {
        return state;
      }
      return {
        ...state,
        nameValue: state.pendingSuggestion,
        appliedTitle: state.pendingSuggestion,
        pendingSuggestion: null,
        aiPhase: 'applied',
      };
    }

    case 'revert_to_default': {
      if (
        !state.open ||
        state.isSaving ||
        state.aiPhase === 'analyzing' ||
        state.aiPhase === 'downloading'
      ) {
        return state;
      }
      return {
        ...state,
        nameValue: state.defaultName,
        userEdited: false,
        appliedTitle: null,
        pendingSuggestion: null,
        aiPhase: 'idle',
      };
    }

    case 'begin_save': {
      if (!state.open || state.isSaving) return state;
      const inFlight =
        state.aiPhase === 'analyzing' || state.aiPhase === 'downloading';
      return {
        ...state,
        isSaving: true,
        requestEpoch: state.requestEpoch + 1,
        aiPhase: inFlight ? 'idle' : state.aiPhase,
        downloadProgress: null,
        statusDetail: null,
      };
    }

    case 'save_failed': {
      if (!state.isSaving) return state;
      return {
        ...state,
        isSaving: false,
      };
    }
  }
}
