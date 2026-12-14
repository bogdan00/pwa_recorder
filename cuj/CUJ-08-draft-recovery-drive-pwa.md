# CUJ-08: Offline-First Crash-Safe Draft Recovery, Google Drive Two-Way Sync, PWA Install Prompt & Subpath Integrity

**Priority:** P0  
**E2E Spec:** [`e2e/cuj-08-draft-recovery-drive-pwa.spec.ts`](../e2e/cuj-08-draft-recovery-drive-pwa.spec.ts)  
**Related ADRs:** [ADR-01](../adr/ADR-01-zero-backend-offline-first-pwa.md), [ADR-02](../adr/ADR-02-indexeddb-arraybuffer-storage-and-drafts.md), [ADR-05](../adr/ADR-05-client-side-drive-oauth-and-conflict-safe-sync.md), [ADR-08](../adr/ADR-08-persistent-player-and-media-session.md), [ADR-09](../adr/ADR-09-strict-local-to-ci-verification-parity.md), [ADR-10](../adr/ADR-10-stateless-oauth-token-broker-cloud-run.md)

## Goal
A parent never loses an in-progress recording if the mobile OS suspends/reloads the PWA, can connect Google Drive to push book folders (`project.json`, `cover.jpg`, and chapter audio via resumable upload) and pull remote `cloud_only` books on demand, stays signed in seamlessly across PWA updates and multi-day gaps (via silent refresh when the Cloud Run OAuth broker is configured, or 1-tap `login_hint` reconnect in zero-infra mode), can free cached local audio for synced chapters, gets a clear non-intrusive prompt to install StoryTape to their Home Screen (both native `beforeinstallprompt` on Android/Desktop Chromium and guided Add to Home Screen on iOS Safari), and gets a valid subpath PWA at `/pwa_recorder/`.

## Preconditions
- Production PWA served under GitHub Pages subpath `/pwa_recorder/`.

## User Steps & Acceptance Criteria

1. **Crash-Safe Draft Recovery**
   - Start a recording (> 2.2s so crash-safe draft chunks flush to IndexedDB), pause, leave via **Keep Draft & Leave** (or hard-reload the page mid-session).
   - Return to Library.
   - **Expected:** **Unfinished Recording Found** banner appears showing book name and duration; tapping **Resume** reopens Recording Studio in `PAUSED` state with the full recovered duration and waveform ready to continue or save, and tapping **Discard** requires explicit confirmation before deleting the draft.

2. **Google Drive Sign-In, Persistent Session Across PWA Updates & Two-Way Sync**
   - Open **Studio Settings** → **Drive** tab (or tap the Library header **Drive** pill when disconnected to open directly to the **Drive** tab; no manual Client ID or GCP setup guide shown), tap **Connect Google Drive** (with mocked GIS callback & intercepted Drive v3 API routes), and verify automatic sync.
   - **Expected:**
     - Local book folder, `cover.jpg` (if present), `01 - <Chapter>.ext` (resumable upload), and `project.json` are pushed to Drive, flipping local book & chapter sync badges to `Synced`.
     - A remote book present in Drive is pulled into the Library with its chapter marked `cloud_only`.
     - Tapping Play on the `cloud_only` chapter downloads it on demand from Drive, caches it into IndexedDB, and opens playback.
     - **Persistent Session Across PWA Updates/Restarts:** Reloading the app after a PWA update (even when ephemeral `sessionStorage` is wiped) preserves the active Google Drive session (`Synced` pill in Library header, `Connected` + user email in Settings → **Drive**) without requiring re-login.
     - **Silent Multi-Day Refresh (Cloud Run OAuth Broker):** When `VITE_GOOGLE_AUTH_BROKER_URL` is configured, initial sign-in exchanges a GIS Authorization Code via `POST /auth/exchange` for an encrypted long-lived refresh token; when the 1-hour access token expires across a PWA update/reload or triggers an HTTP `401`, StoryTape silently refreshes via `POST /auth/refresh` in the background with **zero popups and zero user taps** and stays `Synced`. Explicit **Sign Out** calls `POST /auth/revoke` and clears local storage.
     - **1-Tap Expired-Token Reconnect (Zero-Infra Fallback):** When running without a broker (or if a refresh token is revoked) and the 1-hour access token expires between sessions, StoryTape remembers the linked Google account (`Reconnect` pill in Library header, `Reconnect Needed` + remembered email and **Sign Out** in Settings → **Drive**). Tapping the Library header `Reconnect` pill, Book **Sync**, a `cloud_only` chapter to play, or the **Reconnect & Sync** toast action after saving a chapter triggers GIS `requestAccessToken({ prompt: '', login_hint })` directly without opening Settings or forcing account selection, then immediately completes the action. Explicit **Sign Out** clears the persisted session and remembered account across reloads.
     - **Fast Incremental Sync & No-Op Elision:** Re-syncing an unchanged library or book never re-uploads unchanged `cover.jpg` art or unmodified `project.json` manifests and pulls multiple book folders in parallel, keeping no-op checks fast (~1–2s).
     - **Interrupted Upload Recovery & Background Retry:** If the mobile OS suspends or kills the PWA mid-upload, stranded `'uploading'` projects/recordings automatically recover to `'pending_upload'` on next launch (clearly surfaced in the Library pending pill and Book Sync button instead of falsely showing `Synced`), silently resume syncing on app launch, foreground return, or network recovery (never interrupting Recording Studio), and adopt any byte-identical file that already landed in Drive without duplicating it.
     - **Live Cloud Hydration:** Tapping Play on a `cloud_only` chapter downloads, caches, and hydrates its metadata live in both the player and the open Book Detail list without requiring a reload or exit/reopen.
     - **Idle & Background Timer Quiesce:** When the PWA moves to the background (`visibilitychange` → `hidden`), proactive OAuth token-refresh timers, open-book Drive polling, and automatic update checks pause completely (zero hidden background network wakes) and resume cleanly upon returning to the foreground. While staying open on a Book Detail screen with no user interaction for 3 minutes, periodic open-book polling pauses until the user interacts again or returns to the app.
     - *See also [CUJ-09](./CUJ-09-multi-user-sharing.md) for multi-user family sharing, Google Drive collaborator permissions, conflict-safe co-narration merge, live in-book updates, and read-only Listener mode.*

3. **Free Synced Local Audio Cache (with Confirmation)**
   - In **Studio Settings → App → Storage & App**, tap **Free Cached Audio for Synced Chapters** and confirm in the dialog.
   - **Expected:** Prompts for confirmation first; on confirm, removes local audio blobs for already-synced chapters (flipping them to `cloud_only`) while preserving unsynced local recordings untouched.

4. **GitHub Pages Subpath PWA, OAuth Branding Pages & In-App Deploy Version**
   - Verify `/pwa_recorder/manifest.webmanifest` (`start_url`, `scope`, `id` = `/pwa_recorder/`, `display` = `standalone`, icons `192`/`512`/`maskable`).
   - Verify `/pwa_recorder/audio/pcm-capture-worklet.js`, `/pwa_recorder/icons/apple-touch-icon.png`, `/pwa_recorder/privacy.html`, and `/pwa_recorder/terms.html` all return HTTP `200`.
   - Open **Studio Settings → App → Storage & App** and verify the version row displays a valid UTC deploy version formatted as `YYYY_MM_DD_HH_MM` (automatically incremented on every deploy).

5. **In-App PWA Install Prompt (Chromium & iOS Safari)**
   - **Android / Desktop Chromium (`beforeinstallprompt`)**:
     - When the browser fires `beforeinstallprompt` outside standalone mode, the Library displays a warm **Install StoryTape** banner with **Install** and a dismiss (`×`) button.
     - Dismissing the banner hides it and persists dismissal across page reloads (`localStorage`), while **Install StoryTape** remains available anytime inside **Studio Settings → App → Storage & App**.
     - Tapping **Install** triggers the native browser prompt (`event.prompt()`); accepting (or receiving `appinstalled`) hides the install banner, displays a confirmation toast, and updates Settings to show **Installed**.
   - **iOS / iPadOS Safari**:
     - When opened on iPhone/iPad outside standalone mode (`navigator.standalone !== true`), the Library shows the **Install StoryTape** banner with **How to Install**.
     - Tapping **How to Install** (from the banner or Settings → **App**) opens a 2-step **Install on iPhone / iPad** guide explaining **Share** → **Add to Home Screen**.
   - **Already Installed (`standalone` mode)**:
     - Neither banner appears when running in standalone mode.

6. **Manual & Background PWA App Updates (`Check for Updates` / `Update Now`)**
   - Open **Studio Settings → App → Storage & App**.
   - **Expected:**
     - Alongside the UTC **App Version** (`YYYY_MM_DD_HH_MM`), a **Check for Updates** action allows forcing an immediate service worker update check (`registration.update()`), waiting for any newly discovered service worker to finish installing before reporting status.
     - If no newer version is deployed, displays an **Up to date** status and toast without reloading or affecting local IndexedDB recordings or drafts.
     - If a newer version is available (either discovered during the check or already waiting in the background), the action switches to an emphasized **Update Now** button, the Settings **App** tab displays a subtle attention dot, and outside Recording Studio the non-intrusive **"A new version of StoryTape is ready."** toast with **Update** is shown (never interrupting an active recording).
     - Tapping **Update Now** (or **Update** in the toast) activates the waiting service worker (`SKIP_WAITING`) and reloads StoryTape into the new version without losing IndexedDB books, drafts, or Google Drive sessions.
     - Returning to the app from the background (`visibilitychange` → `visible`) or regaining connectivity (`online`) silently checks for updates (throttled with a cooldown) without ever forcing a reload mid-recording.
     - When offline or running without an active service worker registration, tapping **Check for Updates** reports a clear non-destructive message instead of hanging.

7. **In-App Human-Readable Changelog (`Settings → Changelog`)**
   - Open **Studio Settings** and tap the **Changelog** tab (visible alongside **Recording**, **Drive**, **App**, and **Debug** without horizontal scrolling or clipped labels even on `360px` compact phones).
   - **Expected:**
     - Displays a curated, plain-language release history of StoryTape ordered newest-first (tagged **Latest** on the most recent entry), backfilled chronologically to the initial release, along with the current installed deploy version (`YYYY_MM_DD_HH_MM`).
     - Supports instant offline category filtering (**All**, **New**, **Improved**, **Fixed**) with zero network requests.
     - Switching from the **Recording** tab to **Changelog** while a live microphone test is running cleanly stops the microphone stream (formally verified in `settingsLifecycleSpec.ts`).
