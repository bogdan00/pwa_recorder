# CUJ-12: Import Custom Audio Files into a Book

**Priority:** P1  
**E2E Spec:** [`e2e/cuj-12-import-custom-audio.spec.ts`](../e2e/cuj-12-import-custom-audio.spec.ts)  
**Related ADRs:** [ADR-02](../adr/ADR-02-indexeddb-arraybuffer-storage-and-drafts.md), [ADR-05](../adr/ADR-05-client-side-drive-oauth-and-conflict-safe-sync.md), [ADR-08](../adr/ADR-08-persistent-player-and-media-session.md), [ADR-12](../adr/ADR-12-history-backed-navigation-and-overlay-stack.md)

## Goal
A parent or narrator imports previously recorded audio files (such as Voice Memos, `.mp3`, `.m4a`/`.m4b`, `.wav`, `.webm`, `.ogg`, `.flac`, or `.aac` chapters) from their device directly into a StoryTape book—reviewing, naming, ordering, persisting, playing, and syncing them seamlessly alongside studio recordings.

## Preconditions
- An editable book project exists (not read-only Listener mode or an un-detached imported copy).
- One or more audio files are available on the user's device.

## User Steps & Acceptance Criteria

1. **Open History-Backed Import Audio Sheet**
   - Open an editable book and tap **Import Audio** (`#import-audio-btn`) in the Chapters section header.
   - **Expected:** Opens the **Import Audio** bottom sheet (`#import-audio-sheet`) pushed onto browser history (ADR-12). Tapping **Cancel**, close (`×`), or navigating browser Back dismisses the sheet cleanly while remaining on the book detail screen.

2. **Select, Inspect, Read Embedded Metadata, Name & Order Multiple Audio Files**
   - Select multiple audio files via the file picker (`#import-audio-file-input`) or drag-and-drop.
   - **Expected:**
     - Newly selected batch files are sorted naturally (e.g. `Chapter 2.wav` before `Chapter 10.wav`), or by embedded chapter/track number when filenames are auto-generated timestamps.
     - StoryTape inspects each file locally in the browser using O(1) header/atom slicing (supporting files up to 500 MB without loading full audio into RAM), reading embedded container metadata (`comment` / `description`, `title`, `artist` narrator, and `track` number across MP4/M4A/M4B `udta`/`meta`/`ilst`, MP3 ID3v2/ID3v1, WAV `LIST INFO`, and Ogg/FLAC Vorbis Comments) as well as duration, sample rate/channels/bitrate/bit depth, and waveform overview peaks without re-encoding or degrading the original audio bytes.
     - When external recorder apps store a generic timestamp as the filename or `title` (e.g. `2026-11-15 15.16.03`) and save the real chapter name inside `comment`/`description` (e.g. `2. domnul wormud...`), StoryTape automatically uses the embedded description for the chapter title (`Domnul wormud...`), extracts the leading chapter number (`2`) to **insert the chapter directly into that book position** (e.g., as Chapter #2 rather than appending at the end, shifting subsequent chapters down cleanly unless manually reordered), preserves extra description text in chapter notes, and pre-fills the optional narrator from embedded `artist` metadata when blank.
     - Users can edit each chapter's title (and optional notes) inline, adjust optional narrator attribution, reorder queued files (**Move Up** / **Move Down**), remove individual files, or add more files before confirming.

3. **Graceful Rejection of Invalid or Unsupported Files**
   - Select an empty or non-audio file (e.g. `.txt` or corrupted bytes) either alone or alongside valid audio files.
   - **Expected:** Invalid items are flagged inline with a clear error message and excluded from import. When valid files are also queued, the user can still import the valid chapters; when no valid files are queued, the primary **Import** button remains disabled.

4. **Persist Locally, Play & Survive Reload**
   - Tap **Import Chapter** / **Import N Chapters** (`#confirm-import-audio-btn`).
   - **Expected:**
     - Original audio bytes are stored in IndexedDB using `{ buffer: ArrayBuffer, type: string }` envelopes (ADR-02) with canonical audio MIME types (ADR-08).
     - The sheet closes, a confirmation toast appears, and imported chapters appear immediately in the book's chapter list in the chosen order with accurate durations and format badges.
     - Tapping an imported chapter plays smoothly in the Audiobook Player with waveform display and downloads cleanly with `01 - <Chapter Name>.<ext>`.
     - Chapters, titles, order, and audio playback survive a full page reload.

5. **Google Drive Sync & Read-Only Listener Protection**
   - When Google Drive is connected, importing audio marks chapters for sync and uploads them to the book's Drive folder with their original extension and MIME type (`01 - <Chapter Name>.<ext>`), updating `project.json`.
   - On read-only shared books (`accessRole === 'reader'`) and read-only imported copies, **Import Audio** (`#import-audio-btn`) and **Rescan** (`#rescan-drive-btn`) are hidden and cannot mutate the book.

6. **Rescan Book Directory in Google Drive**
   - When Google Drive is connected on an editable book, tap **Rescan** (`#rescan-drive-btn`) in the Chapters header (or **Rescan Drive Folder** inside the Import Audio sheet).
   - **Expected:**
     - Pulls and merges `project.json` first (ADR-05) before listing all non-trashed files inside the book's Google Drive folder (including file sizes and `md5Checksum`).
     - Automatically discovers untracked audio files (`.mp3`, `.m4a`/`.m4b`, `.wav`, `.webm`, `.ogg`/`.opus`, `.flac`, `.aac`) dropped directly into the Drive folder without re-uploading or renaming them, ignoring non-audio files and already-tracked chapters.
     - Reads embedded container metadata (`comment` / `description`, `title`, `artist` narrator, and `track` number) via lightweight HTTP `Range` byte-slice requests (never downloading full audio payloads during Rescan), resolving true chapter names from embedded descriptions when filenames are auto-generated timestamps (e.g. `2026-11-15 21.34.10.m4a` with `©cmt: "3. pălăria și lipiciul"` -> `"Pălăria și lipiciul"`) and inserting tracked chapters directly into their 1-based chapter slot rather than appending blindly to the end.
     - Prevents duplicate chapters by skipping untracked Drive files whose `md5Checksum` or resolved `(normalizedTitle, fileSizeBytes)` matches an already-tracked chapter in the book (such as when the same external recording was imported through the StoryTape UI and also exists under its original filename in Drive).
     - Self-heals existing `cloud_only` entries on Rescan: removes orphaned `cloud_only` entries whose Drive files were deleted, removes `cloud_only` duplicates of an authoritative chapter in the same book (never deleting locally cached chapters), and upgrades existing generic-named `cloud_only` chapters with their embedded title/notes/narrator and natural track position.
     - Detects a `cover.*` image if the book lacks a cover, updates `project.json` on Drive so other devices see the changes, and reports added/updated/removed counts in a toast.
     - Tapping Play on a Drive-discovered `cloud_only` chapter downloads and caches it locally while automatically hydrating exact duration, sample rate, channels, bitrate/bit depth, and waveform overview peaks.
