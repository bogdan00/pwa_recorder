# CUJ-13: Send & Update Audiobook on Yoto Make Your Own (MYO)

- **Priority:** P1
- **E2E Spec:** [`e2e/cuj-13-yoto-myo-upload.spec.ts`](../e2e/cuj-13-yoto-myo-upload.spec.ts)
- **Related ADRs:** [ADR-01](../adr/ADR-01-zero-backend-offline-first-pwa.md), [ADR-12](../adr/ADR-12-history-backed-navigation-and-overlay-stack.md), [ADR-13](../adr/ADR-13-client-side-yoto-myo-integration.md)

## User Goal
A parent or family member wants to upload a recorded StoryTape audiobook (chapters, titles, and cover art) directly to their Yoto Make Your Own (MYO) library from their phone (iOS or Android), and later push newly recorded chapters to the same Yoto playlist without re-uploading unchanged chapters or re-linking their physical MYO card.

## Preconditions
- A book exists in StoryTape with at least one recorded or imported chapter.
- `VITE_YOTO_CLIENT_ID` is configured (default public client ID baked into build).

## Happy Path
1. **Open Yoto Upload Sheet:** From a book's detail view, tap the **Yoto** button in the book actions bar.
2. **Connect Yoto Account (first time):**
   - If not signed in to Yoto, the sheet explains how MYO upload works and presents a **Connect Yoto Account** button.
   - Tapping **Connect Yoto Account** starts OAuth 2.0 PKCE login and redirects back via `yoto-callback.html` right to the same book with the Yoto sheet open and a connected status badge.
3. **Upload New MYO Playlist & Auto 16×16 Icon:**
   - The sheet displays chapter count, total duration/size, cover art + 16×16 icon status, an optional loudness normalization toggle, and an option to create new or replace any existing MYO playlist from `GET /content/mine`.
   - Tapping **Upload to Yoto** uploads the cover image & 16×16 display icon (if present), uploads & waits for Yoto transcoding for each chapter with live progress, and creates the MYO playlist via `POST /content`.
   - On completion, the sheet shows a success state with the linked Yoto playlist ID, a button to open Yoto Playlists, concise NFC card-linking instructions, and a **Play directly on a Yoto Player** card listing family Yoto Players / Minis with 1-tap **Play** / **Stop** controls.
   - The book detail view now displays a **Yoto linked** badge.
4. **Incremental In-Place Update:**
   - After adding or reordering a chapter, reopen the Yoto sheet.
   - The sheet defaults to **Update linked playlist** and shows how many unchanged chapters will be reused vs. uploaded.
   - Tapping **Update Yoto Playlist** skips re-uploading unchanged chapters, uploads only the new chapter, and updates the existing `cardId` in place (`POST /content` with `cardId`).
5. **Manage Connection in Settings:**
   - In **Settings → Drive** (Cloud & Connected Services), the user can see their Yoto connection status and disconnect their Yoto account at any time.

## Edge Cases & Guardrails
- **MYO Limit Warnings:** If the book exceeds Yoto's MYO caps (>100 tracks, any track >100 MB or >60 min, or >500 MB total), the sheet displays a clear warning before uploading.
- **Unlink / Create New / Replace Existing:** Users can update the linked `yotoCardId`, create a brand-new playlist, or pick another existing MYO playlist to replace in place.
- **Cancel Mid-Upload:** Tapping **Cancel** aborts in-flight uploads/transcode polling cleanly without corrupting local book state.
- **Expired Access Token (401 & 403 unauthorized):** Expired tokens silently refresh via Yoto's rotating `refresh_token`; if revoked (`invalid_grant`), the UI prompts a 1-tap reconnect.
- **Mobile Viewport Integrity:** The book detail view, Yoto upload sheet, and Settings section render with zero horizontal overflow at both `390×844` and `360×740`.

## Acceptance Criteria
- [ ] OAuth PKCE callback (`?yoto_code=...&yoto_state=...`) exchanges code for tokens, strips query params from the URL, and reopens the target book's Yoto upload sheet.
- [ ] Uploading a book sends cover art + 16×16 pixel-art icon (when present), uploads/transcodes chapters, creates a MYO playlist, and persists `yotoCardId` + per-chapter `yotoTranscodedSha256`.
- [ ] Family Yoto Players appear in the sheet and tapping **Play** triggers `POST /device-v2/{deviceId}/command/card/start` with `https://yoto.io/{cardId}`.
- [ ] Updating a linked book reuses cached `yotoTranscodedSha256` for unchanged chapters (zero redundant upload requests) and sends `cardId` in `POST /content`.
- [ ] Settings displays Yoto connection status and allows disconnecting.
- [ ] All layouts pass the mobile overflow fence at `390×844` and `360×740`.
