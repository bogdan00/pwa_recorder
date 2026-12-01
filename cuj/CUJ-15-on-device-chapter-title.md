# CUJ-15: On-Device Smart Chapter Title from Opening Audio

**Priority:** P1  
**E2E Spec:** [`e2e/cuj-15-on-device-chapter-title.spec.ts`](../e2e/cuj-15-on-device-chapter-title.spec.ts)  
**Related ADRs:** [ADR-01](../adr/ADR-01-zero-backend-offline-first-pwa.md), [ADR-03](../adr/ADR-03-off-main-thread-pcm-capture-and-timeline.md), [ADR-09](../adr/ADR-09-strict-local-to-ci-verification-parity.md), [ADR-11](../adr/ADR-11-two-tier-formal-verification.md), [ADR-14](../adr/ADR-14-on-device-chapter-title-intelligence.md)

## Goal
A parent finishes recording an audiobook chapter and taps **Stop**. StoryTape uses **on-device intelligence** (zero audio sent to any server) to listen to the opening sentence of the recorded take and automatically pre-populate a clean chapter title (e.g., `Chapter 3 — The Boy Who Lived`) inside the **Name this Recording** dialog—without ever delaying saving, interrupting live recording, or overwriting text the parent has already typed.

## Preconditions
- A book project exists and microphone access is granted.
- A recording take has been captured in the Recording Studio (`#/record/:id`).

## User Steps & Acceptance Criteria

1. **First-Time Opt-In Inside the Save Dialog (Zero Surprise Downloads)**
   - Record a take and tap **Stop** to open **Name this Recording**.
   - **Expected:** The **Recording Name** field is immediately pre-filled with the smart fallback (`Chapter 1` / `Chapter N`) and **Save Recording** is immediately usable—zero external model downloads occur automatically before the user opts in.
   - Below the Recording Name input, a compact on-device trigger chip (`✨ Detect title from recording · On-device AI`) appears.
   - Tapping the chip enables **Smart Chapter Titles (On-Device AI)** (`autoChapterTitle: true`, persisted in `localStorage`) and immediately analyzes the opening audio snippet (~15 seconds starting from speech onset) off the main thread, showing live download/transcription progress.

2. **Early Background Recognition While Recording (Zero End-of-Take Delay)**
   - When **Auto-Title Chapters** is not `'off'` and an on-device engine is already ready locally without downloading (Chrome Built-in AI `LanguageModel` available **or** the selected Whisper voice model tier already cached offline):
   - Begin recording a chapter and continue past the opening threshold (`>= 12s` of audio captured).
   - **Expected:** StoryTape automatically extracts the opening audio non-destructively and runs on-device recognition off the main thread while recording continues—without ever downloading uncached models, interrupting capture, adding animated CSS thrashing, or introducing viewport scroll.
   - Directly beneath the live timer (in the reserved subtitle slot), a calm single-line indicator confirms progress (`Reading chapter title…`) and then displays the recognized title (e.g., `Chapter 7 — The Moonlit Attic`) or `Opening scanned · Chapter N` for prose-only openings while recording continues.
   - Tapping **Stop** opens **Name this Recording** with the already-recognized chapter title pre-populated immediately (**0 ms delay**, zero duplicate transcription)—or seamlessly joins an already-in-flight background run without restarting.
   - If the narrator discards the take or scrubs back into the opening `15s` to punch-in/trim, the early-detected title is invalidated cleanly so edited openings are re-analyzed fresh.

3. **Automatic Pre-Population When Enabled (Short Takes or Built-In On-Device AI)**
   - For shorter takes (stopped before the early background trigger) when **Smart Chapter Titles** is enabled (via the Save dialog chip or **Studio Settings → App**), or when browser-built-in on-device multimodal AI (`LanguageModel`) is available locally:
   - Stop the take and open **Name this Recording**.
   - **Expected:** On-device analysis starts automatically in the background (Chrome Built-in AI `LanguageModel` multimodal audio when available; otherwise on-device Whisper in a Dedicated Web Worker + optional Built-in AI text refinement + deterministic audiobook title extractor).
   - Once detected (e.g., opening spoken sentence `"Chapter three, the boy who lived. Mr. and Mrs. Dursley..."`), the **Recording Name** input automatically updates to `Chapter 3 — The Boy Who Lived`.
   - A compact helper strip displays the detected engine badge (`Built-in AI` / `On-device AI`), a muted preview of the heard opening line, and a 1-tap `Use "Chapter N"` revert button.

3. **Non-Clobbering User-Edit Guard & Non-Blocking Save**
   - While on-device title detection is still running, the parent begins typing a custom title (e.g., `Bedtime Special`) in **Recording Name**.
   - **Expected:** When the asynchronous on-device result arrives, it **never overwrites** the user's typed text. Instead, it offers a polite 1-tap suggestion chip (`✨ Heard: "Chapter 3 — The Boy Who Lived"` with a `Use title` button) that applies the suggestion only if explicitly tapped.
   - Tapping **Save Recording** while detection is still in progress proceeds immediately without waiting for AI inference and cancels any in-flight request cleanly.

4. **Stale-Result Epoch Cancellation Across Back-to-Recording / Trim / Re-Open**
   - Tap **Stop**, then tap **Back to Recording** before detection finishes (or after), modify/extend the recording, and tap **Stop** again.
   - **Expected:** Any late response from the prior Save dialog session (older monotonic `requestEpoch`) is discarded and can never overwrite the reopened dialog's input or status.

5. **Graceful Silence, Prose-Only & Offline Error Fallbacks**
   - If the opening audio contains no detectable speech, Whisper hallucinations, or long story prose with no chapter heading, StoryTape keeps `Chapter N` intact and displays a calm muted notice (plus the heard opening phrase when speech was present) with a 1-tap **Retry** button.
   - If the user is offline before the on-device Whisper model has ever been cached, StoryTape shows a clear non-blocking message explaining that one online connection is needed to cache the ~38 MB on-device model, while leaving normal saving unaffected.

6. **Studio Settings Toggle, Voice Model Tier, Preemptive Download & On-Device AI Cache Control**
   - Open **Studio Settings → App**.
   - **Expected:** Displays the **Auto-Title Chapters (On-Device AI)** toggle with an explanatory InfoTip (100% on-device privacy, zero audio uploaded, works offline after first model cache), plus an **On-Device Voice Model** selector (`Balanced — Whisper Base ~73 MB`, `High Accuracy — Whisper Small ~237 MB`, `Ultra Multilingual — Whisper Large v3 Turbo ~530 MB`, `Compact — Whisper Tiny ~38 MB`) persisted in `localStorage`.
   - Directly below the model selector, an inline status card shows whether the selected model is **Ready offline** (with cached size when available) or **Not downloaded yet**, with a **Download Now** button so users can preemptively cache a model on Wi-Fi before recording.
   - Tapping **Download Now** downloads the selected model off the main thread in the Dedicated Web Worker, displays a live progress bar, percentage, and **Cancel** control (persisting across closing/reopening Settings while in flight), and transitions to **Ready offline** on completion (also enabling **Auto-Title Chapters** `'on'` if still in `'auto'` mode).
   - Under **Local Offline Storage**, when an on-device Whisper model is cached in browser Cache Storage (`transformers-cache`), displays a **Clear On-Device AI Model Cache** button with confirmation dialog so users can reclaim storage anytime.
   - All new Save dialog and Settings controls fit cleanly with zero horizontal overflow at both `390×844` and compact `360×740` mobile viewports and keep form inputs `>= 16px` to prevent iOS Safari focus zoom.
