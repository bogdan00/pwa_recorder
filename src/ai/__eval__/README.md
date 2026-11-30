# On-Device Chapter Title Audio Evaluation Suite (Opt-In)

This directory contains StoryTape's **opt-in heavy audio evaluation suite** ([`chapterTitleAudio.eval.test.ts`](./chapterTitleAudio.eval.test.ts)). It is excluded from default `npm test` and `npm run precheck` so day-to-day CI stays fast.

## Privacy Boundary
Local real-voice test fixtures live under `test-data/audio-titles/`, which is **gitignored** (`.gitignore`) so personal family recordings are never committed to the repository.

## Running & Scoping to a Directory or Subdirectory Hierarchy

You can run against the full `test-data/audio-titles/` tree or scope to **any directory or subdirectory hierarchy** (positional path, `--dir`, or `AI_EVAL_DIR`):

```bash
# Fast ground-truth extractor check (< 1s, zero WASM/Chromium)
npm run test:ai-eval:fast
npm run test:ai-eval:fast -- test-data/audio-titles/matilda
npm run test:ai-eval:fast -- test-data/audio-titles/prose-only

# Full real-audio Browser WASM Whisper evaluation (requires `npm run build` first)
npm run test:ai-eval
npm run test:ai-eval -- test-data/audio-titles/povestiri-de-craciun
npm run test:ai-eval -- --dir test-data/audio-titles/matilda --model accurate
npm run test:ai-eval -- --dir ~/Drive/StoryTape/Matilda --model turbo
```

Supported `--model` tiers: `balanced` (`whisper-base`, default), `accurate` (`whisper-small`), `turbo` (`whisper-large-v3-turbo`), `compact` (`whisper-tiny`).

## Supported Folder Formats

The recursive loader ([`evalDataset.ts`](./evalDataset.ts)) walks the scoped directory and its subdirectories, supporting two formats:

1. **`manifest.json`** (recommended for curated trimmed opening clips):
   ```json
   {
     "bookTitle": "Povestiri de Crăciun",
     "language": "Română",
     "cases": [
       {
         "id": "ingerasul-obosit",
         "audioFile": "ingerasul-obosit.wav",
         "expectedTitle": "Îngerașul obosit",
         "hasSpokenTitle": true,
         "expectedLanguage": "ro",
         "groundTruth": "Îngerașul obosit Cu puțin timp înainte de Crăciun...",
         "groundTruthChunks": [
           { "text": "Îngerașul obosit", "startSec": 0.6, "endSec": 2.1 },
           { "text": "Cu puțin timp înainte de Crăciun...", "startSec": 2.1, "endSec": 8.5 }
         ]
       }
     ]
   }
   ```
2. **Raw StoryTape Google Drive book folders (`project.json` + `.m4a`/`.webm`/`.wav`)**:
   - Automatically treats any chapter whose `name` is not a default `Chapter N` as a labeled ground-truth test case and decodes only its opening snippet via `ffmpeg` (or native WAV reader).
