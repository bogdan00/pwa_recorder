# ADR-13: Client-Side Yoto Make Your Own (MYO) Integration via Zero-Backend PKCE

- **Status:** Accepted
- **Date:** 2026-11-30
- **Related CUJs:** [CUJ-13](../cuj/CUJ-13-yoto-myo-upload.md)
- **Related ADRs:** [ADR-01](./ADR-01-zero-backend-offline-first-pwa.md), [ADR-02](./ADR-02-indexeddb-arraybuffer-storage-and-drafts.md), [ADR-05](./ADR-05-client-side-drive-oauth-and-conflict-safe-sync.md), [ADR-12](./ADR-12-history-backed-navigation-and-overlay-stack.md)

## Context
StoryTape families record multi-chapter audiobooks on mobile phones and frequently want to play those recordings on **Yoto Players / Yoto Minis** using Make Your Own (MYO) cards. Manually exporting chapters, moving files across mobile file managers, and re-uploading them one-by-one into the Yoto app is tedious and error-prone—especially when adding new chapters to an ongoing book.

At the same time, StoryTape must uphold its zero-backend privacy boundary ([ADR-01](./ADR-01-zero-backend-offline-first-pwa.md)) and work reliably inside **iOS Home Screen standalone PWAs** and **Android installed PWAs** without adding a server or heavy third-party dependencies.

## Decision
Integrate directly with the official **Yoto Developer API** (`https://login.yotoplay.com` and `https://api.yotoplay.com`) entirely from the browser:

1. **Zero-backend OAuth 2.0 Authorization Code + PKCE (`S256`) with rotating refresh tokens ([`src/yoto/yotoAuth.ts`](../src/yoto/yotoAuth.ts))**:
   - Uses a Yoto **Public Client** (`client_id` configured via `VITE_YOTO_CLIENT_ID` build default, never exposing raw Client ID inputs or user passwords in the UI).
   - Generates PKCE `code_verifier` / `code_challenge` (`S256`) and audio SHA-256 hashes using native Web Crypto (`crypto.subtle`)—zero new npm dependencies.
   - Uses a **same-window redirect flow** through [`public/yoto-callback.html`](../public/yoto-callback.html) (`https://<origin><BASE_URL>yoto-callback.html`) rather than `window.open()` popups, avoiding iOS standalone PWA `SFSafariViewController` `window.opener === null` / isolated storage failures.
   - Requests `user:content:manage family:library:view family:devices:view family:devices:control offline_access`.
   - Persists `{ accessToken, refreshToken, expiresAt }` in `localStorage` (`storytape.yotoAuth.v1`) and deduplicates concurrent refreshes so Yoto's **single-use rotating refresh tokens** are never raced or invalidated by parallel callers.
   - Retries once after rotating the refresh token on both HTTP `401` and Yoto's expired-JWT `403 { error: { code: "unauthorized" } }` response (while preserving missing-scope `403 forbidden` errors).
   - Preserves `refreshToken` on transient offline/network/5xx errors; clears tokens only on explicit revocation (`400`/`401` `invalid_grant`) or user sign-out.

2. **Direct browser-to-Yoto MYO upload, 16×16 cover icon & player playback ([`src/yoto/yotoClient.ts`](../src/yoto/yotoClient.ts), [`src/yoto/yotoUploadService.ts`](../src/yoto/yotoUploadService.ts))**:
   - Validates Yoto MYO limits pre-flight (≤ 100 tracks, ≤ 100 MB / ≤ 60 min per track, ≤ 500 MB total).
   - Uploads book cover art as raw binary (`POST /media/coverImage/user/me/upload?autoconvert=true&coverType=default`) and best-effort converts it into a 16×16 pixel-art LED matrix icon (`POST /media/displayIcons/user/me/upload?autoConvert=true`).
   - Uploads each chapter via `GET /media/transcode/audio/uploadUrl` → `PUT <presignedUrl>` (with clean MIME `Content-Type` stripped of codec parameters) → polls `GET /media/upload/{uploadId}/transcoded?loudnorm=<true|false>` until `transcodedSha256` is returned.
   - Caches `{ yotoTranscodedSha256, yotoSourceFingerprint, yotoTranscodedMeta }` per chapter in IndexedDB so subsequent updates skip re-uploading unchanged chapters.
   - Persists `yotoCardId` on [`BookProject`](../src/types/models.ts) (preserved across Google Drive pulls) so subsequent pushes update the existing Yoto playlist **in place** (`POST /content` with `cardId`), or lets users replace any existing playlist from `GET /content/mine`.
   - Lists family Yoto Players (`GET /device-v2/devices/mine`) and supports 1-tap remote playback (`POST /device-v2/{deviceId}/command/card/start` with `https://yoto.io/{cardId}`) and stop (`card/stop`) directly from the upload sheet.

3. **History-backed mobile bottom sheet ([`src/components/YotoUploadSheet.tsx`](../src/components/YotoUploadSheet.tsx))**:
   - Registered as `{ kind: 'yoto-upload', projectId }` in [`src/navigation/appHistory.ts`](../src/navigation/appHistory.ts) per [ADR-12](./ADR-12-history-backed-navigation-and-overlay-stack.md).
   - Acquires Screen Wake Lock during active uploads and supports `AbortController` cancellation.

## System Invariants
1. **Zero backend & zero credential handling**: StoryTape never collects or stores Yoto passwords and never proxies audio through any StoryTape server; all OAuth and media requests go directly from the browser to Yoto (`login.yotoplay.com`, `api.yotoplay.com`, and Yoto's presigned upload URL).
2. **Atomic single-use refresh token rotation**: Concurrent `ensureValidAccessToken()` callers share a single in-flight refresh promise; every rotated `refresh_token` is persisted before resolving; transient network/5xx errors never discard a stored `refresh_token`.
3. **iOS & Android standalone PWA callback parity**: OAuth login uses same-window top-level navigation to `login.yotoplay.com` and returns via in-scope `yoto-callback.html` → app root with temporary PKCE state persisted in `localStorage` (10-minute TTL) and query parameters stripped via `history.replaceState`.
4. **Incremental content-addressed updates, partial-failure retry reuse & timeout-bounded HTTP**: Chapters whose local fingerprint matches their cached `yotoSourceFingerprint` reuse their `yotoTranscodedSha256` without re-uploading — including immediately on retry after a mid-book failure or cancellation (re-reading fresh IndexedDB checkpoints before upload and reloading UI state in `finally`); updating a linked `yotoCardId` preserves Yoto-managed card metadata (`userId`, `createdAt`, existing custom chapter icons); and all Yoto OAuth, API, and binary upload requests route through [`src/utils/fetchWithTimeout.ts`](../src/utils/fetchWithTimeout.ts) while preserving caller `AbortSignal` cancellation.
5. **Non-destructive read-only compatibility**: Sending a shared or imported book to the user's own Yoto account never mutates Google Drive permissions or source books.

## Consequences & Trade-offs
- **Pros:** Zero backend infrastructure, zero new npm packages, works on iOS and Android installed PWAs, supports incremental chapter updates to already-linked physical MYO cards.
- **Cons:** Linking a newly created playlist to a blank physical MYO card via NFC still requires one tap inside the official Yoto mobile app (Yoto's NFC linking is proprietary to the Yoto app), though subsequent chapter updates sync to the linked card automatically.
