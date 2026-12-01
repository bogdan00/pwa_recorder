# CUJ-04: Chapter Management — Rename, Reorder, Download Audio & Delete

**Priority:** P1  
**E2E Spec:** [`e2e/cuj-04-chapter-management.spec.ts`](../e2e/cuj-04-chapter-management.spec.ts)  
**Related ADRs:** [ADR-02](../adr/ADR-02-indexeddb-arraybuffer-storage-and-drafts.md), [ADR-05](../adr/ADR-05-client-side-drive-oauth-and-conflict-safe-sync.md)

## Goal
A parent organizes recorded chapters within a book: renaming chapters inline, reordering chapters into book order, downloading a local audio file copy to their device, and deleting unwanted recordings.

## Preconditions
- A book project contains at least two saved chapters.

## User Steps & Acceptance Criteria

1. **Inline Rename Chapter**
   - Open the `⋮` overflow menu on Chapter 1 and select **Rename**.
   - Type a new title and tap **Save**.
   - **Expected:** Chapter title updates immediately and persists across page reload.

2. **Reorder Chapters (Batch Drag-and-Drop Reorder Mode & Menu Move Up / Move Down)**
   - **Drag-and-drop Reorder Mode (single or multiple chapters):** On an editable book with `>= 2` chapters, tap **Reorder** (`#reorder-chapters-btn`) in the Chapters header. Grab any chapter's touch-friendly drag handle and drag vertically past other chapters to move it directly to any position (e.g., Chapter 4 straight to position 1), rearrange as many chapters as needed with live `01`/`02`/`03` numbering, and tap **Save Order** (`#save-chapter-order-btn`) to persist all changes in a single batch (or tap **Cancel** to discard). Read-only books hide **Reorder**.
   - **Single-step menu nudges:** Open `⋮` menu on Chapter 1 and tap **Move Down** (or Chapter 2 → **Move Up**).
   - **Expected:** Chapter order updates immediately, track numbers `01`/`02`/`03` update cleanly, and the new order persists after reload.

3. **Download Local Audio Copy**
   - Open `⋮` menu and tap **Download Audio**.
   - **Expected:** Triggers a browser file download named `01 - <Chapter Name>.<ext>` with non-zero audio bytes.

4. **Delete Chapter (with Confirmation)**
   - Open `⋮` menu and tap **Delete**.
   - **Expected:** Opens a confirmation dialog naming the chapter. Tapping **Cancel** leaves the chapter intact; tapping **Delete Recording** removes the recording, its audio blob, and any local lossless master from IndexedDB, updates chapter count summary, and persists after reload.
