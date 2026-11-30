/**
 * Chrome Built-in AI Prompt API (`LanguageModel` / Gemini Nano) integration (ADR-14).
 *
 * Uses the browser-managed on-device foundation model when available:
 * - Multimodal audio input (`expectedInputs: [{ type: 'audio' }]`) for zero-download,
 *   single-pass opening audio -> chapter title extraction.
 * - Text input (`expectedInputs: [{ type: 'text' }]`) for polishing Whisper transcripts
 *   into crisp chapter headings.
 *
 * Safely degrades to `'unavailable'` on mobile/iOS/Firefox/unsupported browsers with
 * zero network calls and zero exceptions.
 */

import {
  cleanRawTranscript,
  isWhisperHallucination,
  mapBookLanguage,
  sanitizeChapterTitle,
} from './chapterTitleExtractor';

export type BuiltInAiAvailability =
  | 'available'
  | 'downloadable'
  | 'downloading'
  | 'unavailable';

export interface BuiltInAiContext {
  bookTitle: string;
  bookLanguage?: string;
  nextChapterNumber: number;
}

export interface BuiltInAiDetectionResult {
  title: string | null;
  transcript: string;
}

interface LanguageModelExpectedIO {
  type: 'text' | 'image' | 'audio';
  languages?: string[];
}

interface LanguageModelPromptMessage {
  role: 'system' | 'user' | 'assistant';
  content:
    | string
    | Array<
        | { type: 'text'; value: string }
        | { type: 'audio'; value: Blob | AudioBuffer }
      >;
}

interface LanguageModelSession {
  prompt(
    input: string | LanguageModelPromptMessage[],
    options?: {
      signal?: AbortSignal;
      responseConstraint?: Record<string, unknown>;
    },
  ): Promise<string>;
  destroy?: () => void;
}

interface LanguageModelCreateOptions {
  expectedInputs?: LanguageModelExpectedIO[];
  expectedOutputs?: LanguageModelExpectedIO[];
  initialPrompts?: LanguageModelPromptMessage[];
  signal?: AbortSignal;
  temperature?: number;
  topK?: number;
}

interface LanguageModelGlobal {
  availability(options?: {
    expectedInputs?: LanguageModelExpectedIO[];
    expectedOutputs?: LanguageModelExpectedIO[];
  }): Promise<string>;
  create(options?: LanguageModelCreateOptions): Promise<LanguageModelSession>;
}

const SUPPORTED_BUILTIN_AI_LANGS = new Set(['en', 'es', 'ja', 'de', 'fr']);

const CHAPTER_TITLE_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    title: {
      type: ['string', 'null'],
    },
    transcript: {
      type: 'string',
    },
  },
  required: ['title', 'transcript'],
  additionalProperties: false,
};

function getLanguageModelApi(): LanguageModelGlobal | null {
  const g = globalThis as unknown as {
    LanguageModel?: LanguageModelGlobal;
  };
  if (
    g.LanguageModel &&
    typeof g.LanguageModel.availability === 'function' &&
    typeof g.LanguageModel.create === 'function'
  ) {
    return g.LanguageModel;
  }
  return null;
}

function normalizeAvailability(raw: unknown): BuiltInAiAvailability {
  if (raw === 'available' || raw === 'readily') return 'available';
  if (raw === 'downloadable' || raw === 'after-download') return 'downloadable';
  if (raw === 'downloading') return 'downloading';
  return 'unavailable';
}

function resolvePromptLanguage(bookLanguage?: string): string {
  const mapped = mapBookLanguage(bookLanguage).iso;
  if (mapped && SUPPORTED_BUILTIN_AI_LANGS.has(mapped)) {
    return mapped;
  }
  return 'en';
}

function parseJsonTitleResponse(
  rawText: string,
  fallbackTranscript = '',
): BuiltInAiDetectionResult | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  // Strip optional markdown code fences if a model wraps JSON
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();

  try {
    const parsed = JSON.parse(unfenced) as {
      title?: unknown;
      transcript?: unknown;
    };
    const rawTitle =
      typeof parsed.title === 'string' ? parsed.title : null;
    const rawTranscript =
      typeof parsed.transcript === 'string'
        ? parsed.transcript
        : fallbackTranscript;
    const cleanedTranscript = cleanRawTranscript(rawTranscript);
    const title = sanitizeChapterTitle(rawTitle);
    return {
      title,
      transcript: isWhisperHallucination(cleanedTranscript)
        ? ''
        : cleanedTranscript,
    };
  } catch {
    // Fallback if model returned plain text title line
    const firstLine = unfenced.split('\n')[0]?.trim() ?? '';
    if (/^(null|none|n\/a)$/i.test(firstLine)) {
      return { title: null, transcript: cleanRawTranscript(fallbackTranscript) };
    }
    const title = sanitizeChapterTitle(firstLine);
    return title
      ? { title, transcript: cleanRawTranscript(fallbackTranscript) }
      : null;
  }
}

export async function probeBuiltInAudioAiAvailability(
  bookLanguage?: string,
): Promise<BuiltInAiAvailability> {
  const api = getLanguageModelApi();
  if (!api) return 'unavailable';
  const lang = resolvePromptLanguage(bookLanguage);
  try {
    const raw = await api.availability({
      expectedInputs: [{ type: 'audio' }, { type: 'text', languages: [lang] }],
      expectedOutputs: [{ type: 'text', languages: [lang] }],
    });
    return normalizeAvailability(raw);
  } catch {
    return 'unavailable';
  }
}

export async function probeBuiltInTextAiAvailability(
  bookLanguage?: string,
): Promise<BuiltInAiAvailability> {
  const api = getLanguageModelApi();
  if (!api) return 'unavailable';
  const lang = resolvePromptLanguage(bookLanguage);
  try {
    const raw = await api.availability({
      expectedInputs: [{ type: 'text', languages: [lang] }],
      expectedOutputs: [{ type: 'text', languages: [lang] }],
    });
    return normalizeAvailability(raw);
  } catch {
    return 'unavailable';
  }
}

/**
 * Extracts a chapter title directly from the opening 16 kHz WAV snippet using
 * Chrome's built-in on-device multimodal `LanguageModel` (when `'available'`).
 */
export async function detectTitleWithBuiltInAudioAi(
  wavBlob: Blob,
  context: BuiltInAiContext,
  signal?: AbortSignal,
): Promise<BuiltInAiDetectionResult | null> {
  const api = getLanguageModelApi();
  if (!api) return null;

  const availability = await probeBuiltInAudioAiAvailability(
    context.bookLanguage,
  );
  if (availability !== 'available') return null;
  if (signal?.aborted) return null;

  const lang = resolvePromptLanguage(context.bookLanguage);
  let session: LanguageModelSession | null = null;
  try {
    session = await api.create({
      expectedInputs: [{ type: 'audio' }, { type: 'text', languages: [lang] }],
      expectedOutputs: [{ type: 'text', languages: [lang] }],
      temperature: 0.1,
      topK: 3,
      signal,
      initialPrompts: [
        {
          role: 'system',
          content:
            'You extract audiobook chapter titles from the opening seconds of a recording. ' +
            'Listen to the first spoken sentence or heading. ' +
            'Return strict JSON {"title": string | null, "transcript": string}. ' +
            'If a chapter heading is spoken (e.g. "Chapter three, the boy who lived"), format it cleanly like "Chapter 3 — The Boy Who Lived". ' +
            'If the opening sentence is a short standalone title, return it cleanly title-cased. ' +
            'If the speaker starts straight into story narration with no title, set "title" to null. ' +
            'Never invent words not spoken in the audio.',
        },
      ],
    });

    if (signal?.aborted) return null;

    const raw = await session.prompt(
      [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              value: `Audiobook: "${context.bookTitle}". Expected next chapter: Chapter ${context.nextChapterNumber}. Extract the spoken chapter title and short opening transcript from this audio.`,
            },
            {
              type: 'audio',
              value: wavBlob,
            },
          ],
        },
      ],
      {
        signal,
        responseConstraint: CHAPTER_TITLE_JSON_SCHEMA,
      },
    );

    if (signal?.aborted) return null;
    return parseJsonTitleResponse(raw);
  } catch {
    return null;
  } finally {
    try {
      session?.destroy?.();
    } catch {
      // Ignore cleanup errors
    }
  }
}

/**
 * Uses Chrome's built-in on-device text `LanguageModel` (when `'available'`) to
 * extract/format a chapter title from an on-device Whisper transcript.
 */
export async function refineTitleWithBuiltInTextAi(
  transcript: string,
  context: BuiltInAiContext,
  signal?: AbortSignal,
): Promise<BuiltInAiDetectionResult | null> {
  const api = getLanguageModelApi();
  if (!api) return null;

  const cleaned = cleanRawTranscript(transcript);
  if (!cleaned || isWhisperHallucination(cleaned)) return null;

  const availability = await probeBuiltInTextAiAvailability(
    context.bookLanguage,
  );
  if (availability !== 'available') return null;
  if (signal?.aborted) return null;

  const lang = resolvePromptLanguage(context.bookLanguage);
  let session: LanguageModelSession | null = null;
  try {
    session = await api.create({
      expectedInputs: [{ type: 'text', languages: [lang] }],
      expectedOutputs: [{ type: 'text', languages: [lang] }],
      temperature: 0.1,
      topK: 3,
      signal,
      initialPrompts: [
        {
          role: 'system',
          content:
            'You extract audiobook chapter titles from the opening transcript of a recording. ' +
            'Return strict JSON {"title": string | null, "transcript": string}. ' +
            'If a chapter heading is present (e.g. "Chapter four, the hidden door. It was dark..."), format it cleanly like "Chapter 4 — The Hidden Door" and do not include the story prose. ' +
            'If there is only story prose and no spoken chapter title, set "title" to null. ' +
            'Never invent words not in the transcript.',
        },
      ],
    });

    if (signal?.aborted) return null;

    const raw = await session.prompt(
      `Audiobook: "${context.bookTitle}". Expected next chapter: Chapter ${context.nextChapterNumber}.\nOpening transcript: "${cleaned}"\nExtract the chapter title as JSON.`,
      {
        signal,
        responseConstraint: CHAPTER_TITLE_JSON_SCHEMA,
      },
    );

    if (signal?.aborted) return null;
    return parseJsonTitleResponse(raw, cleaned);
  } catch {
    return null;
  } finally {
    try {
      session?.destroy?.();
    } catch {
      // Ignore cleanup errors
    }
  }
}
