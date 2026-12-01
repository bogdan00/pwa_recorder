/**
 * Three-Tier On-Device Chapter Title Intelligence Orchestrator (ADR-14).
 *
 * Cascade:
 *   Tier 1: Browser Built-in Multimodal Audio LLM (`LanguageModel` / Gemini Nano)
 *           when `'available'` locally -> zero download, single pass.
 *   Tier 2: Dedicated Web Worker On-Device Whisper ASR (`whisper-base` default,
 *           or `compact` / `accurate` / `turbo`) with WebGPU acceleration,
 *           native 1-step acoustic language detection, and chunk timestamps.
 *   Tier 3: Transcript -> Title Refinement
 *           - 3a: Browser Built-in Text LLM (`LanguageModel`) when `'available'`
 *           - 3b: Deterministic Audiobook Chapter Title Extractor (always available, 0 ms)
 */

import type { OnDeviceAsrModelTier } from '../types/models';
import {
  detectTitleWithBuiltInAudioAi,
  probeBuiltInAudioAiAvailability,
  refineTitleWithBuiltInTextAi,
} from './browserLanguageModel';
import {
  extractChapterTitleFromTranscript,
  inferBookLanguageFromMetadata,
  sanitizeChapterTitle,
  type TranscriptChunk,
} from './chapterTitleExtractor';
import {
  encodeMonoWav16k,
  extractOpeningSpeechSnippet,
} from './openingAudioSnippet';
import {
  transcribeOpeningWithWhisperWorker,
  type WhisperProgressEvent,
  type WhisperTranscriptionOutput,
} from './whisperWorkerClient';

export type ChapterTitleEngine =
  | 'builtin-audio-ai'
  | 'whisper-plus-builtin-ai'
  | 'whisper-on-device';

export interface ChapterTitleProgress {
  phase: 'preparing' | 'downloading' | 'analyzing';
  progress?: number; // 0..1
  detail: string;
}

export interface ChapterTitleDetectionInput {
  channels: readonly Float32Array[];
  sampleRate: number;
  bookTitle: string;
  bookLanguage?: string;
  nextChapterNumber: number;
  modelTier?: OnDeviceAsrModelTier;
}

export interface ChapterTitleDetectionResult {
  status: 'detected' | 'no_title' | 'no_speech';
  title: string | null;
  transcript: string;
  engine: ChapterTitleEngine;
}

export type TranscriberFn = (
  pcm16k: Float32Array,
  opts: {
    language?: string;
    modelTier?: OnDeviceAsrModelTier;
    signal?: AbortSignal;
    onProgress?: (event: WhisperProgressEvent) => void;
  },
) => Promise<string | WhisperTranscriptionOutput>;

export interface ChapterTitleDetectOptions {
  signal?: AbortSignal;
  onProgress?: (update: ChapterTitleProgress) => void;
  /** Optional dependency injection for unit/E2E tests. */
  transcribeAudio?: TranscriberFn;
}

/**
 * Minimum recorded duration before spawning background chapter-title
 * recognition while recording (12s captures speech onset + opening sentence +
 * pause while keeping short takes and perf benchmarks completely untouched).
 */
export const EARLY_CHAPTER_TITLE_TRIGGER_MS = 12_000;

/**
 * Opening-audio boundary (ms): punching in or trimming before this timestamp
 * invalidates any early-detected chapter title for the current take.
 */
export const EARLY_CHAPTER_TITLE_OPENING_WINDOW_MS = 15_000;

interface StoryTapeChapterTitleTestHook {
  transcribeAudio?: TranscriberFn;
  /** Optional override (ms) for deterministic zero-sleep E2E testing of live early recognition. */
  earlyTriggerMinMs?: number;
}

function getChapterTitleTestHook(): StoryTapeChapterTitleTestHook | undefined {
  if (typeof window === 'undefined') return undefined;
  return (
    window as unknown as {
      __STORYTAPE_CHAPTER_TITLE_TEST_HOOK__?: StoryTapeChapterTitleTestHook;
    }
  ).__STORYTAPE_CHAPTER_TITLE_TEST_HOOK__;
}

function getTestTranscriberHook(): TranscriberFn | undefined {
  const hook = getChapterTitleTestHook();
  return typeof hook?.transcribeAudio === 'function'
    ? hook.transcribeAudio
    : undefined;
}

export function getEarlyTitleTriggerMs(): number {
  const override = getChapterTitleTestHook()?.earlyTriggerMinMs;
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return override;
  }
  return EARLY_CHAPTER_TITLE_TRIGGER_MS;
}

export function hasChapterTitleTestHook(): boolean {
  return Boolean(getTestTranscriberHook());
}

function normalizeTranscriberResult(
  raw: string | WhisperTranscriptionOutput,
): WhisperTranscriptionOutput {
  if (typeof raw === 'string') {
    return { transcript: raw, chunks: [] };
  }
  return {
    transcript: raw?.transcript ?? '',
    chunks: Array.isArray(raw?.chunks) ? raw.chunks : [],
    detectedLanguage: raw?.detectedLanguage,
  };
}

export function formatEngineBadgeLabel(engine: ChapterTitleEngine): string {
  switch (engine) {
    case 'builtin-audio-ai':
      return 'Built-in AI';
    case 'whisper-plus-builtin-ai':
      return 'On-device AI + LLM';
    case 'whisper-on-device':
      return 'On-device AI';
  }
}

export async function isZeroDownloadBuiltInAudioAiReady(
  bookLanguage?: string,
): Promise<boolean> {
  const status = await probeBuiltInAudioAiAvailability(bookLanguage);
  return status === 'available';
}

export async function detectChapterTitleFromPcm(
  input: ChapterTitleDetectionInput,
  options: ChapterTitleDetectOptions = {},
): Promise<ChapterTitleDetectionResult> {
  const { signal, onProgress } = options;

  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  onProgress?.({
    phase: 'preparing',
    detail: 'Checking opening audio…',
  });

  const snippet = extractOpeningSpeechSnippet(input.channels, input.sampleRate);
  if (!snippet.hasSpeech) {
    return {
      status: 'no_speech',
      title: null,
      transcript: '',
      engine: 'whisper-on-device',
    };
  }

  const inferredLang = inferBookLanguageFromMetadata(
    input.bookLanguage,
    input.bookTitle,
  );
  const aiContext = {
    bookTitle: input.bookTitle,
    bookLanguage: input.bookLanguage || inferredLang.whisper,
    nextChapterNumber: input.nextChapterNumber,
  };

  // Tier 1: Chrome Built-in Multimodal Audio LLM (zero download when available)
  const builtInAudioStatus = await probeBuiltInAudioAiAvailability(
    aiContext.bookLanguage,
  );
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  if (builtInAudioStatus === 'available') {
    onProgress?.({
      phase: 'analyzing',
      detail: 'Listening with on-device Built-in AI…',
    });
    const wavBlob = encodeMonoWav16k(snippet.pcm16k);
    const builtInResult = await detectTitleWithBuiltInAudioAi(
      wavBlob,
      aiContext,
      signal,
    );
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (builtInResult) {
      let finalTitle = sanitizeChapterTitle(builtInResult.title);
      if (!finalTitle && builtInResult.transcript) {
        const heuristic = extractChapterTitleFromTranscript(
          builtInResult.transcript,
          {
            bookTitle: input.bookTitle,
            nextChapterNumber: input.nextChapterNumber,
            language: aiContext.bookLanguage,
          },
        );
        if (heuristic.confidence === 'high') {
          finalTitle = heuristic.title;
        }
      }
      return {
        status: finalTitle ? 'detected' : 'no_title',
        title: finalTitle,
        transcript: builtInResult.transcript,
        engine: 'builtin-audio-ai',
      };
    }
  }

  // Tier 2: Dedicated Web Worker On-Device Whisper ASR
  const transcriber =
    options.transcribeAudio ??
    getTestTranscriberHook() ??
    transcribeOpeningWithWhisperWorker;

  const rawOut = await transcriber(snippet.pcm16k, {
    language: inferredLang.whisper,
    modelTier: input.modelTier ?? 'balanced',
    signal,
    onProgress: (ev) => {
      if (signal?.aborted) return;
      if (ev.phase === 'downloading') {
        onProgress?.({
          phase: 'downloading',
          progress: ev.progress,
          detail: ev.detail ?? 'Downloading on-device voice model…',
        });
      } else {
        onProgress?.({
          phase: 'analyzing',
          progress: ev.progress,
          detail: ev.detail ?? 'Listening to opening sentence…',
        });
      }
    },
  });

  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const normalized = normalizeTranscriberResult(rawOut);
  const effectiveLang =
    normalized.detectedLanguage ||
    inferredLang.iso ||
    inferredLang.whisper ||
    input.bookLanguage;

  // Tier 3a: Optional Chrome Built-in Text LLM refinement
  const builtInRefined = await refineTitleWithBuiltInTextAi(
    normalized.transcript,
    {
      ...aiContext,
      bookLanguage: effectiveLang,
    },
    signal,
  );
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  if (builtInRefined && (builtInRefined.title || builtInRefined.transcript)) {
    const cleanTitle = sanitizeChapterTitle(builtInRefined.title);
    if (cleanTitle) {
      return {
        status: 'detected',
        title: cleanTitle,
        transcript: builtInRefined.transcript || normalized.transcript.trim(),
        engine: 'whisper-plus-builtin-ai',
      };
    }
  }

  // Tier 3b: Deterministic Audiobook Chapter Title Extractor (with chunk timestamp boundaries)
  const chunks: TranscriptChunk[] = normalized.chunks;
  const extracted = extractChapterTitleFromTranscript(normalized.transcript, {
    bookTitle: input.bookTitle,
    nextChapterNumber: input.nextChapterNumber,
    language: effectiveLang,
    chunks,
  });

  return {
    status: extracted.title ? 'detected' : 'no_title',
    title: extracted.title,
    transcript: extracted.cleanedTranscript,
    engine: 'whisper-on-device',
  };
}
