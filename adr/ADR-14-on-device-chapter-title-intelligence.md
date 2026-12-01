# ADR-14: On-Device Chapter Title Intelligence (Built-In AI + Dedicated Worker Whisper + Deterministic NLP)

- **Status:** Accepted
- **Date:** 2026-11-30
- **Related CUJs:** [CUJ-02](../cuj/CUJ-02-core-recording.md), [CUJ-15](../cuj/CUJ-15-on-device-chapter-title.md)
- **Related ADRs:** [ADR-01](./ADR-01-zero-backend-offline-first-pwa.md), [ADR-03](./ADR-03-off-main-thread-pcm-capture-and-timeline.md), [ADR-09](./ADR-09-strict-local-to-ci-verification-parity.md), [ADR-11](./ADR-11-two-tier-formal-verification.md)

## Context
Narrators recording multi-chapter audiobooks almost always read the chapter heading aloud in the opening seconds of each take (e.g., *"Chapter 4, The Keeper of the Keys. BOOM. They knocked again..."* or *"Prologue. Long ago..."*). Typing that title manually on a phone keyboard in a dark room after every chapter adds friction.

However, StoryTape's architecture imposes strict constraints:
1. **Zero-backend & family audio privacy ([ADR-01](./ADR-01-zero-backend-offline-first-pwa.md))**: No family voice recordings may ever be uploaded to a cloud transcription or LLM API.
2. **Zero recording-path interference ([ADR-03](./ADR-03-off-main-thread-pcm-capture-and-timeline.md))**: Running live `SpeechRecognition` concurrently with `getUserMedia` fights OS audio sessions on iOS Safari and Android HALs and risks choppy capture.
3. **Cross-platform mobile + desktop coverage**: Chrome Built-in AI (`LanguageModel` / Gemini Nano) provides zero-download multimodal audio & text inference on supported desktop Chrome / Chromebook Plus devices, but is not yet available on mobile Chrome (Android) or iOS Safari.
4. **Offline-first & lean initial bundle**: Loading a multi-megabyte ML runtime eagerly on startup would bloat the initial PWA shell and fail Workbox precache size budgets.

## Decision
Implement a **post-capture, three-tier on-device intelligence pipeline** under `src/ai/` that runs exclusively *after* recording pauses/stops (when the **Name this Recording** dialog opens), using only the opening speech snippet extracted directly from `PcmTimeline`:

1. **Opening Speech Snippet Extraction ([`src/ai/openingAudioSnippet.ts`](../src/ai/openingAudioSnippet.ts))**:
   - Scans up to the first 25 seconds of `PcmTimeline` to detect the first speech onset (RMS energy above adaptive floor with 250 ms pre-roll) and extracts up to 10 seconds of speech (sufficient to cover both spoken chapter heading and opening story boundary while keeping inference fast).
   - Mixes to mono and anti-alias downsamples to 16 kHz `Float32Array` in pure TypeScript (zero `OfflineAudioContext` dependency), plus an optional 16-bit 16 kHz mono WAV encoder for multimodal browser AI.
   - Short-circuits silently (`no_speech`) if the snippet contains no speech energy above noise floor.

2. **Three-Tier On-Device Intelligence Cascade ([`src/ai/chapterTitleIntelligence.ts`](../src/ai/chapterTitleIntelligence.ts))**:
   - **Tier 1 — Browser Built-in Multimodal Audio LLM (`LanguageModel` / Gemini Nano)**:
     - Feature-detects `globalThis.LanguageModel` and queries `LanguageModel.availability({ expectedInputs: [{ type: 'audio' }], expectedOutputs: [{ type: 'text', languages }] })`.
     - When `'available'`, sends the 16 kHz opening WAV snippet with a strict JSON-schema prompt (`{ title: string | null, transcript: string }`) and destroys the session in `finally` to release VRAM immediately. Zero external downloads.
   - **Tier 2 — Dedicated Web Worker On-Device Whisper ASR ([`src/ai/whisperTitle.worker.ts`](../src/ai/whisperTitle.worker.ts), [`src/ai/whisperWorkerClient.ts`](../src/ai/whisperWorkerClient.ts))**:
     - Runs `@huggingface/transformers` lazily (dynamic `import()` inside a Dedicated Web Worker — **zero bytes** added to the main initial bundle) with selectable model tiers (`balanced` = `onnx-community/whisper-base` q8 ~73 MB default, `accurate` = `whisper-small` ~237 MB, `turbo` = `whisper-large-v3-turbo` ~530 MB, `compact` = `whisper-tiny` ~38 MB).
     - Auto-detects WebGPU acceleration (`navigator.gpu`) with seamless WASM fallback, runs native 1-step Whisper acoustic language detection whenever book language metadata is blank (avoiding Transformers.js's default English fallback), and enables chunk timestamps + `max_new_tokens: 48` + `no_repeat_ngram_size: 3` to preserve spoken pause boundaries and eliminate repetition loops.
     - Downloads weights once on explicit opt-in and caches them permanently in browser Cache Storage (`transformers-cache` + `on-device-ai-runtime`) for full offline operation thereafter.
   - **Tier 3 — Transcript-to-Title Refinement ([`src/ai/chapterTitleExtractor.ts`](../src/ai/chapterTitleExtractor.ts))**:
     - If browser Built-in AI Text LLM (`LanguageModel` with `{ type: 'text' }`) is `'available'`, uses it to extract/format the chapter heading from the Whisper transcript with structured JSON output.
     - Always falls back to a fast, deterministic, zero-dependency audiobook chapter-title NLP parser (`extractChapterTitleFromTranscript`) that strips Whisper artifacts/hallucinations, normalizes spoken numbers/ordinals/Roman numerals across major languages (`Chapter`, `Part`, `Book`, `Prologue`, `Epilogue`, `Capitolul`, `Capítulo`, `Chapitre`, `Kapitel`, `Capitolo`), detects timestamp-bounded opening chunks and 1-word chapter titles (e.g. `Lavender`), preserves question marks and natural non-English sentence case, and rejects narrative prose openings so story-only recordings keep `Chapter N`.

3. **Formally Verified Non-Clobbering Save Dialog Lifecycle ([`src/ai/chapterTitleController.ts`](../src/ai/chapterTitleController.ts), [`src/formal/specs/chapterTitleLifecycleSpec.ts`](../src/formal/specs/chapterTitleLifecycleSpec.ts))**:
   - Every detection run is tagged with a monotonic `requestEpoch`.
   - Closing the Save sheet, triggering manual retry, or starting encoding immediately increments `requestEpoch`, discarding any stale late responses.
   - Once the user edits the **Recording Name** field (`userEdited = true`), late AI results **never overwrite** the input value; instead they surface as a non-destructive 1-tap suggestion chip (`pendingSuggestion`).
   - Saving/encoding is never blocked by AI status.

4. **User Control, Preemptive Wi-Fi Download & Storage Hygiene**:
   - Controlled by `AppSettings.autoChapterTitle: 'auto' | 'on' | 'off'` (default `'auto'`, which runs zero-download built-in `LanguageModel` automatically when present and requires explicit 1-tap opt-in before downloading Whisper WASM weights) and `AppSettings.autoChapterTitleModel` (`balanced` default).
   - Manageable in **Studio Settings → App**: toggle + InfoTip + model tier selector + per-model offline cache status + explicit **Download Now** button (runs `{ type: 'preload', modelTier }` in the Dedicated Web Worker with live byte-weighted progress bar and cancel support so users can pre-cache larger models on Wi-Fi before recording) + **Clear On-Device AI Model Cache** action clearing `transformers-cache` and `on-device-ai-runtime`.

5. **Opt-In Scoped Audio Evaluation & Path-Filtered Remote CI ([`src/ai/__eval__/chapterTitleAudio.eval.test.ts`](../src/ai/__eval__/chapterTitleAudio.eval.test.ts), [`.github/workflows/ai-audio-eval.yml`](../.github/workflows/ai-audio-eval.yml))**:
   - Excluded from default `npm test` and `deploy.yml` so unrelated PRs stay fast.
   - Ships committed, privacy-safe neural-TTS fixtures under `test-data/audio-titles-synthetic/` (`en-chapters/`, `ro-chapters/`, `prose-only/`), evaluated automatically on GitHub Actions only when AI chapter-title files change (`.github/workflows/ai-audio-eval.yml`) and runnable locally on any scoped directory or subdirectory hierarchy (including gitignored private local Drive recordings under `test-data/audio-titles/`).

## System Invariants
1. **Strict Zero-Audio-Upload Privacy**: Recorded audio PCM / WAV snippets are processed strictly inside browser memory (built-in `LanguageModel` or local Web Worker ONNX WASM/WebGPU). No audio bytes are ever sent over the network.
2. **Bounded Background Recognition & Capture-Path Non-Interference**: During active `'recording'`, on-device title recognition NEVER downloads uncached models and NEVER triggers before `>= 12s` of opening audio is captured. When `autoChapterTitle !== 'off'` and a local model is already cached (or Built-in AI is available), a single off-main-thread recognition pass may run in the Dedicated Web Worker with capped ONNX WASM thread concurrency (`<= max(1, min(2, floor(cores / 2)))`) and zero infinite CSS animations, leaving audio capture and 60fps canvas rendering unaffected ([ADR-03](./ADR-03-off-main-thread-pcm-capture-and-timeline.md), [ADR-09](./ADR-09-strict-local-to-ci-verification-parity.md)). Early results are cached per opening take for 0 ms Save-dialog handoff and invalidated immediately on opening-window (`< 15s`) punch-in, trim, undo, or discard.
3. **Non-Clobbering User Precedence (Formally Verified — [ADR-11](./ADR-11-two-tier-formal-verification.md))**: Whenever `userEdited === true`, no asynchronous AI completion event may mutate the `Recording Name` input value; stale responses with `responseEpoch !== currentEpoch` or arriving while the Save sheet is closed/saving are unconditionally dropped.
4. **Non-Blocking Save**: `SaveRecordingSheet` keeps the Recording Name input editable and the **Save Recording** action enabled throughout all AI lifecycle phases (`idle`, `downloading`, `analyzing`, `ready`, `error`).
5. **Zero Unsolicited External Traffic**: With `autoChapterTitle: 'auto'` (default) and no cached model, neither recording nor opening the Save dialog initiates external network requests (preserving E2E network fence parity and mobile data hygiene).

## Consequences & Trade-offs
- **Pros:** 100% private and offline-capable across iOS Safari, Android Chrome, and Desktop; zero cloud costs or API keys; automatically upgrades to zero-download Gemini Nano on supported Chrome devices; zero impact on live recording latency or main-bundle load time.
- **Cons:** On mobile devices without built-in OS foundation models, first-time opt-in requires a one-time ~38 MB model download from Hugging Face Hub (cached offline afterward) and takes ~1–4 seconds on CPU WASM for a 15-second clip.
