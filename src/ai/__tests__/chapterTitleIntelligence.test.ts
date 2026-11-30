import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  detectChapterTitleFromPcm,
  isZeroDownloadBuiltInAudioAiReady,
} from '../chapterTitleIntelligence';

function makeSpeechPcm(durationSec = 3, sampleRate = 48000): Float32Array {
  const len = Math.round(durationSec * sampleRate);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i += 1) {
    out[i] = Math.sin((2 * Math.PI * 330 * i) / sampleRate) * 0.25;
  }
  return out;
}

describe('chapterTitleIntelligence', () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).LanguageModel;
    vi.restoreAllMocks();
  });

  it('short-circuits with no_speech when opening audio is silent', async () => {
    const transcribeSpy = vi.fn();
    const res = await detectChapterTitleFromPcm(
      {
        channels: [new Float32Array(48000 * 3)],
        sampleRate: 48000,
        bookTitle: 'The Harbor Chronicles',
        bookLanguage: 'English',
        nextChapterNumber: 1,
      },
      { transcribeAudio: transcribeSpy },
    );

    expect(res.status).toBe('no_speech');
    expect(res.title).toBeNull();
    expect(transcribeSpy).not.toHaveBeenCalled();
  });

  it('uses Tier 1 Chrome Built-in Multimodal Audio AI when available (zero Whisper fallback)', async () => {
    const destroySpy = vi.fn();
    const promptSpy = vi.fn(async () =>
      JSON.stringify({
        title: 'Chapter 3 — The Lantern on the Pier',
        transcript: 'Chapter three, the lantern on the pier. Evening fog drifted in.',
      }),
    );
    (globalThis as Record<string, unknown>).LanguageModel = {
      availability: vi.fn(async () => 'available'),
      create: vi.fn(async () => ({
        prompt: promptSpy,
        destroy: destroySpy,
      })),
    };

    expect(await isZeroDownloadBuiltInAudioAiReady('English')).toBe(true);

    const transcribeSpy = vi.fn();
    const res = await detectChapterTitleFromPcm(
      {
        channels: [makeSpeechPcm()],
        sampleRate: 48000,
        bookTitle: 'The Harbor Chronicles',
        bookLanguage: 'English',
        nextChapterNumber: 3,
      },
      { transcribeAudio: transcribeSpy },
    );

    expect(res.status).toBe('detected');
    expect(res.engine).toBe('builtin-audio-ai');
    expect(res.title).toBe('Chapter 3 — The Lantern on the Pier');
    expect(res.transcript).toContain('lantern on the pier');
    expect(destroySpy).toHaveBeenCalledTimes(1);
    expect(transcribeSpy).not.toHaveBeenCalled();
  });

  it('uses Tier 2 Whisper + Tier 3a Built-in Text AI when audio modality is unavailable but text AI is available', async () => {
    const destroySpy = vi.fn();
    (globalThis as Record<string, unknown>).LanguageModel = {
      availability: vi.fn(
        async (opts?: { expectedInputs?: Array<{ type: string }> }) => {
          const wantsAudio = opts?.expectedInputs?.some(
            (i) => i.type === 'audio',
          );
          return wantsAudio ? 'unavailable' : 'available';
        },
      ),
      create: vi.fn(async () => ({
        prompt: vi.fn(async () =>
          JSON.stringify({
            title: 'Chapter 4 — The Clocktower Bells',
            transcript: 'Chapter four the clocktower bells ring at dusk.',
          }),
        ),
        destroy: destroySpy,
      })),
    };

    const transcribeSpy = vi.fn(async () => 'Chapter four the clocktower bells ring at dusk.');
    const res = await detectChapterTitleFromPcm(
      {
        channels: [makeSpeechPcm()],
        sampleRate: 48000,
        bookTitle: 'The Harbor Chronicles',
        bookLanguage: 'English',
        nextChapterNumber: 4,
      },
      { transcribeAudio: transcribeSpy },
    );

    expect(transcribeSpy).toHaveBeenCalledTimes(1);
    expect(destroySpy).toHaveBeenCalledTimes(1);
    expect(res.status).toBe('detected');
    expect(res.engine).toBe('whisper-plus-builtin-ai');
    expect(res.title).toBe('Chapter 4 — The Clocktower Bells');
  });

  it('falls back cleanly to Tier 2 Whisper + Tier 3b deterministic extractor when Built-in AI is absent', async () => {
    const progressEvents: Array<{ phase: string; progress?: number }> = [];
    const res = await detectChapterTitleFromPcm(
      {
        channels: [makeSpeechPcm()],
        sampleRate: 48000,
        bookTitle: 'The Harbor Chronicles',
        bookLanguage: 'English',
        nextChapterNumber: 2,
      },
      {
        onProgress: (ev) =>
          progressEvents.push({ phase: ev.phase, progress: ev.progress }),
        transcribeAudio: async (_pcm, opts) => {
          opts.onProgress?.({
            phase: 'downloading',
            progress: 0.5,
            detail: 'Downloading on-device voice model…',
          });
          opts.onProgress?.({
            phase: 'transcribing',
            detail: 'Listening to opening sentence…',
          });
          return 'Chapter two, the paper kite. Wind swept across the meadow.';
        },
      },
    );

    expect(res.status).toBe('detected');
    expect(res.engine).toBe('whisper-on-device');
    expect(res.title).toBe('Chapter 2 — The Paper Kite');
    expect(progressEvents.some((e) => e.phase === 'downloading' && e.progress === 0.5)).toBe(true);
    expect(progressEvents.some((e) => e.phase === 'analyzing')).toBe(true);
  });

  it('honors AbortSignal immediately without invoking downstream models', async () => {
    const ac = new AbortController();
    ac.abort();
    const transcribeSpy = vi.fn();
    await expect(
      detectChapterTitleFromPcm(
        {
          channels: [makeSpeechPcm()],
          sampleRate: 48000,
          bookTitle: 'The Harbor Chronicles',
          nextChapterNumber: 1,
        },
        { signal: ac.signal, transcribeAudio: transcribeSpy },
      ),
    ).rejects.toThrow();
    expect(transcribeSpy).not.toHaveBeenCalled();
  });
});
