# CUJ-14: Duplicate Book Prevention & Long-Press Merge Books

- **Priority:** P1
- **E2E Spec:** [`e2e/cuj-14-merge-duplicate-books.spec.ts`](../e2e/cuj-14-merge-duplicate-books.spec.ts)
- **Related ADRs:** [ADR-02](../adr/ADR-02-indexeddb-arraybuffer-storage-and-drafts.md), [ADR-05](../adr/ADR-05-client-side-drive-oauth-and-conflict-safe-sync.md), [ADR-11](../adr/ADR-11-two-tier-formal-verification.md), [ADR-12](../adr/ADR-12-history-backed-navigation-and-overlay-stack.md), [ADR-13](../adr/ADR-13-client-side-yoto-myo-integration.md)

## User Goal
When two family co-narrators accidentally create duplicate entries for the same audiobook (e.g., before syncing or with slightly different titles), a parent wants to quickly prevent duplicates on creation and cleanly merge two existing books from the Library index screen via long-press selection—combining all chapters, narrator attributions, audio, local masters, drafts, playback progress, and Yoto links without losing recordings or resurrecting the absorbed duplicate across Google Drive devices.

## Preconditions
- At least two writable, non-imported books exist in the Library (for the merge flow).
- For Drive convergence tests, Google Drive sync is connected to a writable personal or shared family library.

## Happy Path
1. **Duplicate Warning on New Book Creation:**
   - Open **New Audiobook Project** and type a title matching an existing book (case-, punctuation-, and leading-article-insensitive, e.g., `"gruffalo"` when `"The Gruffalo"` exists).
   - A non-blocking inline notice alerts the user that a similar book already exists with its chapter count and an **Open Existing** button to jump directly to it (while still allowing intentional creation).
2. **Enter Selection Mode via Long-Press on Library:**
   - On the Library book index screen, long-press (~420 ms without scrolling) any writable, non-imported book card.
   - The Library enters **Selection Mode**:
     - The sticky header transforms into a Selection Action Bar showing **Cancel**, selection count (`1 selected`), and a **Merge Books** action button.
     - Selection checkboxes appear on all merge-eligible book cards, with the long-pressed book pre-selected.
     - Read-only Listener books and Imported mirror copies appear dimmed and non-selectable.
3. **Select Two Books & Open Merge Review Sheet:**
   - Tap a second eligible book card to select it (`2 selected`).
   - Tap **Merge Books** in the selection bar to open the history-backed **Merge Books** review sheet.
4. **Review Primary/Secondary, Metadata & Chapter Order:**
   - The sheet defaults to keeping the book with more chapters (tie-breaking on earlier `createdAt`) as **Keep (Primary)** and absorbing the other as **Merge & Remove (Secondary)**, with a 1-tap **Swap** button.
   - Blank metadata fields (`author`, `description`) on Primary automatically fill from Secondary; if only Secondary has a custom cover or Yoto playlist link (`yotoCardId`), Primary automatically inherits it; if both have custom covers or different Yoto links, the user can pick which to keep.
   - Choose chapter ordering: **Keep grouped** (Primary chapters, then Secondary chapters) or **Chronological** (sorted by recording timestamp), with a live preview of all resulting chapters and narrator (`recordedBy`) credits.
5. **Confirm Merge & Sync Across Devices:**
   - Tap **Merge Books** to merge atomically in IndexedDB:
     - All chapters (preserving `recording.id`, `recordedBy`, `notes`, `peaks`, audio blobs, local lossless masters, and warm Yoto transcode cache keys), playback progress, and any active recording draft from Secondary move to Primary.
     - A durable `BookMergeRedirect` record (`secondaryProjectId → primaryProjectId`) is written to IndexedDB so offline merges sync later.
     - The app navigates straight to the merged Primary book (unwinding the sheet so Back returns to Library).
   - When synced with Google Drive:
     - Secondary chapters hosted in Drive are copied server-side into Primary's Drive folder (no mobile re-upload), Primary's `project.json` is updated, the redirect is merged into the root `library.json` manifest, and Secondary's Drive folder is safely moved to Trash (when distinct from Primary's folder).
     - When another co-narrator's device subsequently syncs, it pulls `library.json` before pushing, automatically re-parents any unsynced offline chapters/drafts from Secondary into Primary, removes Secondary locally, and never resurrects the duplicate book.

## Edge Cases & Guardrails
- **Scroll vs. Long-Press:** Dragging/scrolling more than 10 px cancels the long-press timer so vertical scrolling on mobile never accidentally enters selection mode.
- **Ghost Click Suppression:** Releasing the finger after a long-press does not immediately deselect the card or navigate into the book.
- **Selection Count Guard:** **Merge Books** is enabled only when exactly 2 eligible books are selected; selecting 1 or 3+ shows a clear inline hint without losing selections.
- **Read-Only & Imported Protection:** Listener (`accessRole === 'reader'`) books and `importedFrom` mirror books cannot enter or be selected in merge mode, and read-only libraries never write `library.json` or trash Drive folders.
- **Same-Title Drive Folder Collision Safety:** `ensureProjectFolder` verifies that any name-matched Drive folder belongs to the same `project.id` (or is empty) before reusing it; if a historical collision left both books pointing at the same `driveFolderId`, merging never trashes Primary's Drive folder.
- **Yoto Link & Cache Integrity:** Editing a book's details never clears `yotoCardId` / `yotoLastSyncedAt`, and merging preserves both Yoto playlist links and warm `yotoSourceFingerprint` entries for unchanged chapter audio.
- **Mobile Viewport Integrity:** Selection header, checkboxes, duplicate-title callout, and `MergeBooksSheet` render with zero horizontal overflow at both `390×844` and `360×740`.

## Acceptance Criteria
- [ ] Typing a duplicate/similar title while creating a new book displays a non-blocking warning with a working **Open Existing** shortcut.
- [ ] Long-pressing a writable book card on the Library screen enters selection mode with checkboxes and pre-selects that card without opening the book on release.
- [ ] Selecting a second writable book enables **Merge Books**, opening the history-backed `MergeBooksSheet` with Swap, cover/Yoto selection (when applicable), chapter ordering toggle, and live chapter preview.
- [ ] Confirming merge combines all chapters (with preserved `recordedBy` attribution and playable audio), removes the duplicate book from the Library, and survives page reload.
- [ ] Connected Drive sync copies Secondary's chapters into Primary's Drive folder, writes the redirect to `library.json`, trashes Secondary's folder, and prevents resurrection when a second device with stale/offline chapters syncs.
- [ ] All layouts pass the mobile overflow fence at `390×844` and `360×740`.
