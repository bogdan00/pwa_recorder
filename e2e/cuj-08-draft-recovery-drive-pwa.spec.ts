import { expect, test } from './fixtures';
import {
  createBook,
  createSilentWavBuffer,
  createTinyPngBuffer,
  recordAndSaveChapter,
  waitForStudioTimer,
} from './helpers';

test.describe('CUJ-08: Draft Recovery, Google Drive Two-Way Sync & Subpath PWA Integrity', () => {
  test('recovers an unfinished draft after leaving studio and reloading the page', async ({
    page,
  }) => {
    await page.goto('./');
    await createBook(page, { title: 'The Snowman' });

    // Record until live timer advances AND the automatic crash-safe draft chunk flushes to IndexedDB
    await page.locator('#record-chapter-btn').click();
    await page.locator('#big-record-pause-btn').click();
    await expect(page.locator('.studio-status-pill')).toHaveText('REC');
    await waitForStudioTimer(
      page,
      (sec) => sec >= 1.6,
      'recording should advance past 1.6s before checking draft flush',
    );
    await expect
      .poll(
        async () =>
          page.evaluate(async () => {
            const db = await new Promise<IDBDatabase>((resolve, reject) => {
              const req = indexedDB.open('storytape-db');
              req.onsuccess = () => resolve(req.result);
              req.onerror = () => reject(req.error);
            });
            const tx = db.transaction('draftChunks', 'readonly');
            return new Promise<number>((resolve, reject) => {
              const req = tx.objectStore('draftChunks').count();
              req.onsuccess = () => resolve(req.result);
              req.onerror = () => reject(req.error);
            });
          }),
        { message: 'automatic crash-safe draft chunk should flush to IndexedDB' },
      )
      .toBeGreaterThanOrEqual(1);

    // Tap Back -> Keep Draft & Leave
    await page.getByLabel('Leave recording studio').click();
    await expect(page.getByText('Unsaved Recording')).toBeVisible();
    await page.getByRole('button', { name: 'Keep Draft & Leave' }).click();

    // Return to Library and hard reload to prove IndexedDB crash recovery
    await page.getByLabel('Back to library').click();
    await page.reload();

    const banner = page.getByLabel('Unfinished recording draft');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('The Snowman');

    // Tapping Discard prompts for confirmation; Cancel keeps the draft intact
    await banner.getByRole('button', { name: 'Discard' }).click();
    await expect(page.getByTestId('confirm-dialog')).toBeVisible();
    await expect(page.getByTestId('confirm-dialog')).toContainText('The Snowman');
    await page.getByTestId('confirm-dialog-cancel').click();
    await expect(banner).toBeVisible();

    // Resume draft -> opens studio in PAUSED state with recovered duration!
    await banner.getByRole('button', { name: 'Resume' }).click();
    await expect(page.getByTestId('recording-studio-view')).toBeVisible();
    await expect(page.locator('.studio-status-pill')).toHaveText('PAUSED');
    await waitForStudioTimer(
      page,
      (sec) => sec > 1.5,
      'recovered draft should restore > 1.5s of audio',
    );

    // Stop & save the recovered draft cleanly
    await page.locator('#small-stop-btn').click();
    await page.locator('#recording-name-input').fill('Recovered Chapter 1');
    await page.locator('#confirm-save-recording-btn').click();
    await expect(
      page.locator('.rec-card__title', { hasText: 'Recovered Chapter 1' }),
    ).toBeVisible();

    // Draft banner should be gone now
    await page.getByLabel('Back to library').click();
    await expect(page.getByLabel('Unfinished recording draft')).toBeHidden();
  });

  test('connects Google Drive via OAuth, pushes book + cover + resumable audio, pulls remote cloud_only book, plays on demand, and frees synced cache', async ({
    page,
  }) => {
    // Provide mocked Google Identity Services token client before app script runs
    await page.addInitScript(() => {
      (window as unknown as Record<string, unknown>).google = {
        accounts: {
          oauth2: {
            initTokenClient: (cfg: {
              callback: (resp: { access_token: string; expires_in: number }) => void;
            }) => ({
              requestAccessToken: () => {
                cfg.callback({ access_token: 'e2e-drive-token', expires_in: 3600 });
              },
            }),
            revoke: () => {},
          },
        },
      };
    });

    // Prevent the real Google Identity Services script (index.html) from loading over
    // the network and overwriting our mocked window.google token client in CI / online runs.
    await page.route('https://accounts.google.com/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/javascript',
        body: '// mocked GSI in E2E',
      }),
    );

    const remoteWav = createSilentWavBuffer(2);
    const uploadedNames: string[] = [];

    // Intercept Google Drive REST v3 API calls
    await page.route('https://www.googleapis.com/**', async (route) => {
      const req = route.request();
      const url = req.url();
      const method = req.method();

      if (url.includes('/drive/v3/about')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            user: { displayName: 'Story Parent', emailAddress: 'parent@example.com' },
          }),
        });
      }

      if (url.includes('uploadType=resumable')) {
        const body = JSON.parse(req.postData() || '{}') as { name?: string };
        const name = body.name || 'file.bin';
        uploadedNames.push(name);
        return route.fulfill({
          status: 200,
          headers: {
            Location: `https://upload.example.com/session/${encodeURIComponent(name)}`,
            'Access-Control-Expose-Headers': 'Location',
          },
          body: '',
        });
      }

      if (url.includes('uploadType=multipart')) {
        uploadedNames.push('project.json');
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'drive-meta-local',
            name: 'project.json',
            mimeType: 'application/json',
          }),
        });
      }

      if (url.includes('/drive/v3/files') && method === 'POST') {
        const body = JSON.parse(req.postData() || '{}') as { name?: string };
        const id =
          body.name === 'StoryTape Audiobooks' ? 'drive-root-1' : 'drive-book-local';
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id,
            name: body.name,
            mimeType: 'application/vnd.google-apps.folder',
          }),
        });
      }

      if (url.includes('/drive/v3/files/drive-root-1?fields=')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'drive-root-1',
            name: 'StoryTape Audiobooks',
            mimeType: 'application/vnd.google-apps.folder',
            trashed: false,
          }),
        });
      }

      if (url.includes('drive-root-1') && url.includes('in+parents')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                id: 'drive-remote-folder',
                name: 'Room on the Broom',
                mimeType: 'application/vnd.google-apps.folder',
              },
            ],
          }),
        });
      }

      if (url.includes('drive-remote-folder') && url.includes('in+parents')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              { id: 'remote-meta-1', name: 'project.json', mimeType: 'application/json' },
              { id: 'remote-audio-1', name: '01 - The Witch’s Cat.wav', mimeType: 'audio/wav' },
            ],
          }),
        });
      }

      if (url.includes('/drive/v3/files/remote-meta-1?alt=media')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            schemaVersion: 1,
            id: 'book-remote-1',
            title: 'Room on the Broom',
            author: 'Julia Donaldson',
            narrator: 'Mom',
            dedicatedTo: 'Emma',
            description: 'Synced from another device.',
            language: 'English',
            tags: ['Synced'],
            coverColor: '#683B54',
            createdAt: 1000,
            updatedAt: 5000,
            recordings: [
              {
                id: 'rec-remote-1',
                name: 'The Witch’s Cat',
                notes: '',
                orderIndex: 0,
                durationMs: 2000,
                mimeType: 'audio/wav',
                extension: 'wav',
                sampleRate: 8000,
                bitDepth: 16,
                channels: 1,
                fileSizeBytes: remoteWav.byteLength,
                peaks: [0.3, 0.7, 0.5],
                driveFileId: 'remote-audio-1',
                driveFileName: '01 - The Witch’s Cat.wav',
                createdAt: 1000,
                updatedAt: 5000,
              },
            ],
          }),
        });
      }

      if (url.includes('/drive/v3/files/remote-audio-1?alt=media')) {
        return route.fulfill({
          status: 200,
          contentType: 'audio/wav',
          body: remoteWav,
        });
      }

      const verifyMatch = url.match(/\/drive\/v3\/files\/([^/?]+)\?fields=/);
      if (method === 'GET' && verifyMatch) {
        const id = decodeURIComponent(verifyMatch[1]);
        const nameMap: Record<string, string> = {
          'drive-root-1': 'StoryTape Audiobooks',
          'drive-book-local': 'Local Bedtime Book',
          'drive-remote-folder': 'Room on the Broom',
        };
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id,
            name: nameMap[id] || id,
            mimeType: 'application/vnd.google-apps.folder',
            trashed: false,
            ownedByMe: true,
            capabilities: { canEdit: true, canAddChildren: true, canShare: true },
          }),
        });
      }

      // Default folder lookup -> empty so app creates folders cleanly
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ files: [] }),
      });
    });

    await page.route('https://upload.example.com/**', async (route) => {
      const fileName = decodeURIComponent(route.request().url().split('/').pop() || 'file');
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: fileName === 'cover.jpg' ? 'drive-cover-1' : 'drive-audio-local-1',
          name: fileName,
          mimeType: 'application/octet-stream',
        }),
      });
    });

    await page.goto('./');
    await createBook(page, {
      title: 'Local Bedtime Book',
      coverFile: {
        name: 'cover.png',
        mimeType: 'image/png',
        buffer: createTinyPngBuffer(),
      },
    });
    await recordAndSaveChapter(page, { name: 'Chapter One', minDurationSec: 0.6 });

    // Tapping the disconnected Drive pill opens Settings directly to the Drive tab (no Client ID or setup guide shown)
    await page.getByLabel('Back to library').click();
    await page.getByLabel('Google Drive sync status').click();
    await expect(page.getByTestId('settings-tab-drive')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page.locator('#drive-client-id-input')).toHaveCount(0);
    await expect(page.getByText(/Google Cloud Console/i)).toHaveCount(0);
    await page.getByRole('button', { name: 'Connect Google Drive' }).click();

    // Verify signed in & sync completes
    await expect(page.getByText('parent@example.com')).toBeVisible();
    await expect(page.getByText('Google Drive is up to date.')).toBeVisible();
    expect(uploadedNames).toContain('cover.jpg');
    expect(uploadedNames).toContain('project.json');
    expect(uploadedNames.some((n) => n.startsWith('01 - Chapter One.'))).toBe(true);

    // Free local cached audio for synced chapters on App tab (requires confirmation)
    await page.getByTestId('settings-tab-app').click();
    await page
      .getByRole('button', { name: 'Free Cached Audio for Synced Chapters' })
      .click();
    await expect(page.getByTestId('confirm-dialog')).toBeVisible();
    await page.getByTestId('confirm-dialog-confirm').click();
    await expect(page.getByText(/Freed local audio cache for 1 synced chapter/i)).toBeVisible();

    await page.getByLabel('Close settings').click();

    // Verify pulled remote cloud_only book appears in Library & plays on demand from Drive!
    await expect(page.getByLabel('Audiobook library')).toContainText('Room on the Broom');
    await page.getByRole('button', { name: /Room on the Broom/i }).click();
    await page.getByRole('button', { name: /Play The Witch’s Cat/i }).click();
    await expect(page.getByTestId('mini-player-bar')).toBeVisible();
    await expect(page.getByTestId('mini-player-bar')).toContainText('The Witch’s Cat');
  });

  test('persists Google Drive session across PWA update reloads even if sessionStorage clears, and reconnects in 1 tap with login_hint when token expires', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const requestLog: Array<Record<string, unknown> | undefined> = [];
      (window as unknown as Record<string, unknown>).__gisRequestLog = requestLog;
      (window as unknown as Record<string, unknown>).google = {
        accounts: {
          oauth2: {
            initTokenClient: (cfg: {
              callback: (resp: { access_token: string; expires_in: number }) => void;
            }) => ({
              requestAccessToken: (overrideConfig?: Record<string, unknown>) => {
                requestLog.push(overrideConfig);
                cfg.callback({
                  access_token: `e2e-drive-token-${requestLog.length}`,
                  expires_in: 3600,
                });
              },
            }),
            revoke: () => {},
          },
        },
      };
    });

    await page.route('https://www.googleapis.com/**', async (route) => {
      const url = route.request().url();
      const method = route.request().method();

      if (url.includes('/drive/v3/about')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            user: { displayName: 'Story Parent', emailAddress: 'parent@example.com' },
          }),
        });
      }
      if (url.includes('/drive/v3/files') && method === 'POST') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'drive-root-persist',
            name: 'StoryTape Audiobooks',
            mimeType: 'application/vnd.google-apps.folder',
            ownedByMe: true,
          }),
        });
      }
      if (url.includes('/drive/v3/files/drive-root-persist?fields=')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'drive-root-persist',
            name: 'StoryTape Audiobooks',
            mimeType: 'application/vnd.google-apps.folder',
            trashed: false,
            ownedByMe: true,
          }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ files: [] }),
      });
    });

    await page.goto('./');
    await page.locator('#open-settings-btn').click();
    await page.getByTestId('settings-tab-drive').click();
    await page.getByRole('button', { name: 'Connect Google Drive' }).click();
    await expect(page.getByText('parent@example.com')).toBeVisible();
    await expect(page.getByText('Google Drive is up to date.')).toBeVisible();
    await page.getByLabel('Close settings').click();

    const drivePill = page.getByLabel('Google Drive sync status');
    await expect(drivePill).toHaveText(/Synced/);

    // 1. Simulate a PWA update / standalone restart where ephemeral sessionStorage is wiped
    await page.evaluate(() => {
      window.sessionStorage.clear();
    });
    await page.reload();

    // Still connected with ZERO re-login!
    await expect(drivePill).toHaveText(/Synced/);
    const callsAfterUpdateReload = await page.evaluate(
      () =>
        (
          window as unknown as {
            __gisRequestLog: Array<Record<string, unknown> | undefined>;
          }
        ).__gisRequestLog.length,
    );
    expect(callsAfterUpdateReload).toBe(0);

    await page.locator('#open-settings-btn').click();
    await page.getByTestId('settings-tab-drive').click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
    await expect(page.getByText('parent@example.com')).toBeVisible();
    await page.getByLabel('Close settings').click();

    // 2. Simulate the 1-hour OAuth access token expiring before the next PWA launch/update
    await page.evaluate(() => {
      const raw = window.localStorage.getItem('storytape.googleAuth.v1');
      if (!raw) throw new Error('Expected persisted auth in localStorage');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      parsed.expiresAt = Date.now() - 60_000;
      window.localStorage.setItem('storytape.googleAuth.v1', JSON.stringify(parsed));
      window.sessionStorage.clear();
    });
    await page.reload();

    // Library header shows 1-tap Reconnect pill (not disconnected Drive)
    await expect(drivePill).toHaveText(/Reconnect/);

    // Settings remembers the linked email and offers Sign Out even while expired
    await page.locator('#open-settings-btn').click();
    await page.getByTestId('settings-tab-drive').click();
    await expect(page.getByText('Reconnect Needed')).toBeVisible();
    await expect(page.getByText(/Linked to.*parent@example\.com/i)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign Out' })).toBeVisible();
    await page.getByLabel('Close settings').click();

    // Tapping the Library header Reconnect pill refreshes directly with prompt:'' + login_hint without opening Settings
    await drivePill.click();
    await expect(drivePill).toHaveText(/Synced/);
    await expect(page.getByTestId('settings-sheet')).toHaveCount(0);

    const reconnectCalls = await page.evaluate(
      () =>
        (
          window as unknown as {
            __gisRequestLog: Array<Record<string, unknown> | undefined>;
          }
        ).__gisRequestLog,
    );
    expect(reconnectCalls).toEqual([
      { prompt: '', login_hint: 'parent@example.com' },
    ]);

    // 3. Explicit Sign Out clears persisted session across reloads
    await page.locator('#open-settings-btn').click();
    await page.getByTestId('settings-tab-drive').click();
    await page.getByRole('button', { name: 'Sign Out' }).click();
    await expect(page.getByTestId('confirm-dialog')).toBeVisible();
    await page.getByTestId('confirm-dialog-confirm').click();
    await expect(page.getByText('Disconnected')).toBeVisible();
    await page.getByLabel('Close settings').click();

    await page.reload();
    await expect(drivePill).toHaveText(/^Drive$/);
  });

  test('refreshes Google Drive silently across multi-day PWA updates and 401s when Cloud Run OAuth broker is configured, and revokes on Sign Out', async ({
    page,
  }) => {
    const brokerUrl = 'https://auth-broker.example.test';
    const brokerEvents: string[] = [];
    let forceOne401 = false;
    let currentAccessToken = '';

    await page.addInitScript((url: string) => {
      (window as unknown as Record<string, unknown>).__STORYTAPE_AUTH_BROKER_URL__ = url;
      (window as unknown as Record<string, unknown>).__gisCodeCalls = 0;
      (window as unknown as Record<string, unknown>).google = {
        accounts: {
          oauth2: {
            initTokenClient: () => ({
              requestAccessToken: () => {
                throw new Error('Expected initCodeClient when broker URL is configured');
              },
            }),
            initCodeClient: (cfg: {
              callback: (resp: { code: string }) => void;
            }) => ({
              requestCode: () => {
                (window as unknown as { __gisCodeCalls: number }).__gisCodeCalls += 1;
                cfg.callback({ code: '4/0e2e-auth-code' });
              },
            }),
          },
        },
      };
    }, brokerUrl);

    await page.route(`${brokerUrl}/**`, async (route) => {
      const url = route.request().url();
      const body = JSON.parse(route.request().postData() || '{}') as Record<
        string,
        unknown
      >;

      if (url.endsWith('/auth/exchange')) {
        brokerEvents.push('exchange');
        currentAccessToken = 'broker-access-1';
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            accessToken: currentAccessToken,
            expiresIn: 3600,
            encryptedRefreshToken: 'v1.e2e.enc.refresh.1',
          }),
        });
      }

      if (url.endsWith('/auth/refresh')) {
        brokerEvents.push(`refresh:${String(body.encryptedRefreshToken || '')}`);
        currentAccessToken = `broker-access-${brokerEvents.length + 1}`;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            accessToken: currentAccessToken,
            expiresIn: 3600,
            encryptedRefreshToken: 'v1.e2e.enc.refresh.2',
          }),
        });
      }

      if (url.endsWith('/auth/revoke')) {
        brokerEvents.push(`revoke:${String(body.encryptedRefreshToken || '')}`);
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true }),
        });
      }

      return route.fulfill({ status: 404, body: '{}' });
    });

    await page.route('https://www.googleapis.com/**', async (route) => {
      const url = route.request().url();
      const method = route.request().method();

      if (forceOne401 && url.includes('/drive/v3/files')) {
        forceOne401 = false;
        return route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({ error: { message: 'Token expired' } }),
        });
      }

      if (url.includes('/drive/v3/about')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            user: { displayName: 'Story Parent', emailAddress: 'parent@example.com' },
          }),
        });
      }
      if (url.includes('/drive/v3/files') && method === 'POST') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'drive-root-broker',
            name: 'StoryTape Audiobooks',
            mimeType: 'application/vnd.google-apps.folder',
            ownedByMe: true,
          }),
        });
      }
      if (url.includes('/drive/v3/files/drive-root-broker?fields=')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'drive-root-broker',
            name: 'StoryTape Audiobooks',
            mimeType: 'application/vnd.google-apps.folder',
            trashed: false,
            ownedByMe: true,
          }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ files: [] }),
      });
    });

    // 1. Initial Connect via GIS Authorization Code -> Cloud Run /auth/exchange
    await page.goto('./');
    await page.locator('#open-settings-btn').click();
    await page.getByTestId('settings-tab-drive').click();
    await page.getByRole('button', { name: 'Connect Google Drive' }).click();
    await expect(page.getByText(/Stays signed in automatically/i)).toBeVisible();
    await expect(page.getByText('Google Drive is up to date.')).toBeVisible();
    await page.getByLabel('Close settings').click();

    const drivePill = page.getByLabel('Google Drive sync status');
    await expect(drivePill).toHaveText(/Synced/);
    expect(brokerEvents).toEqual(['exchange']);

    // 2. Simulate opening the PWA 2 days later after a PWA update (token expired + sessionStorage wiped)
    await page.evaluate(() => {
      const raw = window.localStorage.getItem('storytape.googleAuth.v1');
      if (!raw) throw new Error('Expected auth state in localStorage');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      parsed.expiresAt = Date.now() - 48 * 60 * 60 * 1000;
      window.localStorage.setItem('storytape.googleAuth.v1', JSON.stringify(parsed));
      window.sessionStorage.clear();
    });
    await page.reload();

    // Silently refreshes via /auth/refresh with ZERO popups and ZERO user clicks!
    await expect(drivePill).toHaveText(/Synced/);
    const codeCallsAfterReload = await page.evaluate(
      () => (window as unknown as { __gisCodeCalls: number }).__gisCodeCalls,
    );
    expect(codeCallsAfterReload).toBe(0);
    expect(brokerEvents).toContain('refresh:v1.e2e.enc.refresh.1');

    // 3. Mid-sync Drive 401 triggers transparent silent refresh + retry without logging out
    forceOne401 = true;
    await drivePill.click();
    await expect(page.getByText('Google Drive is up to date')).toBeVisible();
    await expect(drivePill).toHaveText(/Synced/);
    expect(brokerEvents.filter((e) => e.startsWith('refresh:')).length).toBe(2);

    // 4. Explicit Sign Out revokes encrypted refresh token at broker and clears persistence
    await page.locator('#open-settings-btn').click();
    await page.getByTestId('settings-tab-drive').click();
    await page.getByRole('button', { name: 'Sign Out' }).click();
    await page.getByTestId('confirm-dialog-confirm').click();
    await expect(page.getByText('Disconnected')).toBeVisible();
    await expect
      .poll(() => brokerEvents.some((e) => e.startsWith('revoke:')))
      .toBe(true);
  });

  test('serves valid /pwa_recorder/ PWA manifest, icons, AudioWorklet, privacy.html, terms.html, and shows deploy version in Settings', async ({
    page,
    request,
  }) => {
    const manifestRes = await request.get('manifest.webmanifest');
    expect(manifestRes.status()).toBe(200);
    const manifest = (await manifestRes.json()) as {
      start_url: string;
      scope: string;
      id: string;
      display: string;
      icons: Array<{ src: string; sizes: string; purpose?: string }>;
    };
    expect(manifest.start_url).toBe('/pwa_recorder/');
    expect(manifest.scope).toBe('/pwa_recorder/');
    expect(manifest.id).toBe('/pwa_recorder/');
    expect(manifest.display).toBe('standalone');
    expect(manifest.icons.length).toBeGreaterThanOrEqual(3);

    const workletRes = await request.get('audio/pcm-capture-worklet.js');
    expect(workletRes.status()).toBe(200);
    expect(await workletRes.text()).toContain('pcm-capture-processor');

    const appleIconRes = await request.get('icons/apple-touch-icon.png');
    expect(appleIconRes.status()).toBe(200);

    const privacyRes = await request.get('privacy.html');
    expect(privacyRes.status()).toBe(200);

    const termsRes = await request.get('terms.html');
    expect(termsRes.status()).toBe(200);

    // Verify in-app deploy version (YYYY_MM_DD_HH_MM) is displayed in Studio Settings -> App
    await page.goto('./');
    await page.locator('#open-settings-btn').click();
    await expect(page.getByTestId('settings-sheet')).toBeVisible();
    await page.getByTestId('settings-tab-app').click();
    const versionEl = page.getByTestId('app-version-value');
    await expect(versionEl).toBeVisible();
    await expect(versionEl).toHaveText(/^\d{4}_\d{2}_\d{2}_\d{2}_\d{2}$/);
  });

  test('prompts Chromium users to install via beforeinstallprompt, persists banner dismissal, and allows installing from Settings', async ({
    page,
  }) => {
    await page.goto('./');
    await expect(page.getByRole('heading', { name: 'StoryTape' })).toBeVisible();

    // Hidden before browser signals installability
    await expect(page.getByTestId('install-app-banner')).toHaveCount(0);

    // Simulate Chromium firing beforeinstallprompt
    await page.evaluate(() => {
      const ev = new Event('beforeinstallprompt', { cancelable: true }) as Event & {
        prompt: () => Promise<void>;
        userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
      };
      (window as unknown as { __installPromptCalls: number }).__installPromptCalls = 0;
      ev.prompt = async () => {
        (window as unknown as { __installPromptCalls: number }).__installPromptCalls += 1;
      };
      ev.userChoice = Promise.resolve({ outcome: 'accepted', platform: 'web' });
      window.dispatchEvent(ev);
    });

    // Library banner appears with Install CTA
    const banner = page.getByTestId('install-app-banner');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('Install StoryTape');
    await expect(page.locator('#install-app-btn')).toHaveText(/Install/);

    // Dismissing hides banner and persists across reload
    await page.locator('#dismiss-install-banner-btn').click();
    await expect(banner).toHaveCount(0);

    await page.reload();
    await expect(page.getByRole('heading', { name: 'StoryTape' })).toBeVisible();

    // Re-fire beforeinstallprompt after reload — banner stays dismissed, Settings still offers Install App
    await page.evaluate(() => {
      const ev = new Event('beforeinstallprompt', { cancelable: true }) as Event & {
        prompt: () => Promise<void>;
        userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
      };
      (window as unknown as { __installPromptCalls: number }).__installPromptCalls = 0;
      ev.prompt = async () => {
        (window as unknown as { __installPromptCalls: number }).__installPromptCalls += 1;
      };
      ev.userChoice = Promise.resolve({ outcome: 'accepted', platform: 'web' });
      window.dispatchEvent(ev);
    });

    await expect(page.getByTestId('install-app-banner')).toHaveCount(0);

    await page.locator('#open-settings-btn').click();
    await page.getByTestId('settings-tab-app').click();
    const settingsCard = page.getByTestId('settings-install-card');
    await expect(settingsCard).toBeVisible();
    await expect(page.locator('#settings-install-app-btn')).toHaveText(/Install App/);

    // Trigger install from Settings -> invokes native prompt(), shows toast, marks Installed
    await page.locator('#settings-install-app-btn').click();
    await expect
      .poll(async () =>
        page.evaluate(
          () => (window as unknown as { __installPromptCalls: number }).__installPromptCalls,
        ),
      )
      .toBe(1);
    await expect(page.getByText('StoryTape installed to your Home Screen!')).toBeVisible();
    await expect(settingsCard).toContainText('Installed');
    await expect(page.locator('#settings-install-app-btn')).toHaveCount(0);
  });

  test('shows iOS Safari Add to Home Screen guide and hides install banner when running standalone', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(window.navigator, 'userAgent', {
        configurable: true,
        get: () =>
          'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
      });
      Object.defineProperty(window.navigator, 'platform', {
        configurable: true,
        get: () => 'iPhone',
      });
      Object.defineProperty(window.navigator, 'standalone', {
        configurable: true,
        get: () => window.sessionStorage.getItem('__e2e_standalone') === '1',
      });
    });

    await page.goto('./');
    await expect(page.getByRole('heading', { name: 'StoryTape' })).toBeVisible();

    const banner = page.getByTestId('install-app-banner');
    await expect(banner).toBeVisible();
    await expect(page.locator('#install-app-btn')).toHaveText(/How to Install/);

    // Tap How to Install -> opens guided 2-step modal
    await page.locator('#install-app-btn').click();
    const guideModal = page.getByTestId('ios-install-guide-modal');
    await expect(guideModal).toBeVisible();
    await expect(guideModal).toContainText('1. Tap the Share button');
    await expect(guideModal).toContainText('Add to Home Screen');

    await guideModal.getByRole('button', { name: 'Got It' }).click();
    await expect(guideModal).toHaveCount(0);

    // When launched in standalone mode, banner stays hidden and Settings -> App shows Installed
    await page.evaluate(() => {
      window.sessionStorage.setItem('__e2e_standalone', '1');
    });
    await page.reload();
    await expect(page.getByRole('heading', { name: 'StoryTape' })).toBeVisible();
    await expect(page.getByTestId('install-app-banner')).toHaveCount(0);

    await page.locator('#open-settings-btn').click();
    await page.getByTestId('settings-tab-app').click();
    await expect(page.getByTestId('settings-install-card')).toContainText('Installed');
  });

  test('checks for PWA updates on demand in Settings -> App, transitions to Update Now, and activates waiting worker via SKIP_WAITING', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      type SwListener = (ev: Event) => void;
      const containerListeners = new Set<SwListener>();
      const state = {
        updateCalls: 0,
        shouldFindUpdate: false,
        skipWaitingMessages: 0,
      };
      (window as unknown as { __pwaUpdateMock: typeof state }).__pwaUpdateMock =
        state;

      const makeWorker = (initialState: ServiceWorkerState) => {
        const listeners = new Set<SwListener>();
        const worker = {
          state: initialState,
          scriptURL: '/pwa_recorder/sw.js',
          postMessage(msg: { type?: string }) {
            if (msg?.type === 'SKIP_WAITING') {
              state.skipWaitingMessages += 1;
              // Do not call window.location.reload() during test assertion;
              // verify the SKIP_WAITING handoff cleanly without wiping test state.
            }
          },
          addEventListener(type: string, fn: SwListener) {
            if (type === 'statechange') listeners.add(fn);
          },
          removeEventListener(type: string, fn: SwListener) {
            if (type === 'statechange') listeners.delete(fn);
          },
          setState(next: ServiceWorkerState) {
            worker.state = next;
            for (const fn of Array.from(listeners)) {
              fn(new Event('statechange'));
            }
          },
        };
        return worker;
      };

      const mockReg: {
        scope: string;
        active: ReturnType<typeof makeWorker>;
        waiting: ReturnType<typeof makeWorker> | null;
        installing: ReturnType<typeof makeWorker> | null;
        update: () => Promise<void>;
        addEventListener: () => void;
        removeEventListener: () => void;
      } = {
        scope: '/pwa_recorder/',
        active: makeWorker('activated'),
        waiting: null,
        installing: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        async update() {
          state.updateCalls += 1;
          if (!state.shouldFindUpdate) return;
          const nextWorker = makeWorker('installing');
          mockReg.installing = nextWorker;
          queueMicrotask(() => {
            mockReg.installing = null;
            mockReg.waiting = nextWorker;
            nextWorker.setState('installed');
          });
        },
      };

      const swContainer = {
        controller: mockReg.active,
        ready: Promise.resolve(mockReg),
        register: async () => mockReg,
        getRegistration: async () => mockReg,
        getRegistrations: async () => [mockReg],
        addEventListener(type: string, fn: SwListener) {
          if (type === 'controllerchange') containerListeners.add(fn);
        },
        removeEventListener(type: string, fn: SwListener) {
          if (type === 'controllerchange') containerListeners.delete(fn);
        },
      };

      Object.defineProperty(window.navigator, 'serviceWorker', {
        configurable: true,
        get: () => swContainer,
      });
    });

    await page.goto('./');
    await expect(page.getByRole('heading', { name: 'StoryTape' })).toBeVisible();

    // Open Settings -> App and verify Check for Updates reports up-to-date when no new deploy exists
    await page.locator('#open-settings-btn').click();
    await page.getByTestId('settings-tab-app').click();

    const checkBtn = page.getByTestId('settings-check-update-btn');
    await expect(checkBtn).toBeVisible();
    await expect(checkBtn).toHaveText(/Check for Updates/);
    await checkBtn.click();

    await expect(page.getByTestId('settings-update-status')).toHaveText(
      /latest version/i,
    );
    await expect(page.getByText('StoryTape is up to date.')).toBeVisible();

    // Simulate a newly deployed Service Worker becoming available on next check
    await page.evaluate(() => {
      (
        window as unknown as {
          __pwaUpdateMock: { shouldFindUpdate: boolean };
        }
      ).__pwaUpdateMock.shouldFindUpdate = true;
    });

    await checkBtn.click();

    // Settings flips to Update Now, App tab shows attention dot, and global update toast appears
    const applyBtn = page.getByTestId('settings-apply-update-btn');
    await expect(applyBtn).toBeVisible();
    await expect(applyBtn).toHaveText(/Update Now/);
    await expect(page.getByTestId('settings-tab-app-update-dot')).toBeVisible();
    await expect(page.getByTestId('settings-update-status')).toHaveText(
      /New version ready/i,
    );
    await expect(page.getByTestId('pwa-update-toast')).toBeVisible();

    // Tapping Update Now posts SKIP_WAITING to the waiting service worker
    await applyBtn.click();
    await expect
      .poll(async () =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __pwaUpdateMock: { skipWaitingMessages: number };
              }
            ).__pwaUpdateMock.skipWaitingMessages,
        ),
      )
      .toBe(1);
    await expect(page.getByTestId('settings-update-status')).toHaveText(
      /Installing update/i,
    );
  });

  test('recovers stranded uploading recordings on reload without showing falsely Synced and auto-finishes upload on launch', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      (window as unknown as Record<string, unknown>).google = {
        accounts: {
          oauth2: {
            initTokenClient: (cfg: {
              callback: (resp: { access_token: string; expires_in: number }) => void;
            }) => ({
              requestAccessToken: () => {
                cfg.callback({ access_token: 'e2e-recover-token', expires_in: 3600 });
              },
            }),
            revoke: () => {},
          },
        },
      };
    });

    await page.route('https://accounts.google.com/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/javascript',
        body: '// mocked GSI',
      }),
    );

    const uploadedFiles: string[] = [];
    let pushedManifestCount = 0;

    await page.route('https://www.googleapis.com/**', async (route) => {
      const req = route.request();
      const url = req.url();
      const method = req.method();

      if (url.includes('/drive/v3/about')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            user: { displayName: 'Story Parent', emailAddress: 'parent@example.com' },
          }),
        });
      }
      if (url.includes('/drive/v3/files/recover-root-1?fields=')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'recover-root-1',
            name: 'StoryTape Audiobooks',
            mimeType: 'application/vnd.google-apps.folder',
            ownedByMe: true,
          }),
        });
      }
      if (url.includes('/drive/v3/files/recover-book-folder?fields=')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'recover-book-folder',
            name: 'My Stranded Book',
            mimeType: 'application/vnd.google-apps.folder',
            ownedByMe: true,
          }),
        });
      }
      if (url.includes('recover-root-1') && url.includes('in+parents')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                id: 'recover-book-folder',
                name: 'My Stranded Book',
                mimeType: 'application/vnd.google-apps.folder',
              },
            ],
          }),
        });
      }
      if (url.includes('recover-book-folder') && url.includes('in+parents')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ files: [] }),
        });
      }
      if (url.includes('uploadType=resumable')) {
        const body = JSON.parse(req.postData() || '{}') as { name?: string };
        const name = body.name || 'chapter.m4a';
        uploadedFiles.push(name);
        return route.fulfill({
          status: 200,
          headers: {
            Location: `https://upload.recover.test/session/${encodeURIComponent(name)}`,
            'Access-Control-Expose-Headers': 'Location',
          },
          body: '',
        });
      }
      if (url.includes('uploadType=multipart')) {
        pushedManifestCount += 1;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'recover-meta-1',
            name: 'project.json',
            mimeType: 'application/json',
          }),
        });
      }
      if (url.includes('/drive/v3/files') && method === 'POST') {
        const body = JSON.parse(req.postData() || '{}') as { name?: string };
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id:
              body.name === 'StoryTape Audiobooks'
                ? 'recover-root-1'
                : 'recover-book-folder',
            name: body.name,
            mimeType: 'application/vnd.google-apps.folder',
          }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ files: [] }),
      });
    });

    await page.route('https://upload.recover.test/**', async (route) => {
      const name = decodeURIComponent(route.request().url().split('/').pop() || 'audio');
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: 'drive-recovered-audio-1',
          name,
          mimeType: 'audio/mp4',
        }),
      });
    });

    // 1. Create a book & chapter offline, then simulate mobile PWA suspension mid-upload
    //    leaving both book and chapter stranded in syncStatus === 'uploading'
    await page.goto('./');
    await createBook(page, { title: 'My Stranded Book' });
    await recordAndSaveChapter(page, { name: 'Interrupted Chapter' });
    await expect(page.locator('.rec-card__title')).toHaveText(['Interrupted Chapter']);

    await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open('storytape-db');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(['projects', 'recordings'], 'readwrite');
        const pStore = tx.objectStore('projects');
        const rStore = tx.objectStore('recordings');
        pStore.getAll().onsuccess = (ev) => {
          const projects = (ev.target as IDBRequest<Array<Record<string, unknown>>>).result;
          for (const p of projects) {
            pStore.put({
              ...p,
              driveFolderId: 'recover-book-folder',
              syncStatus: 'uploading',
            });
          }
        };
        rStore.getAll().onsuccess = (ev) => {
          const recs = (ev.target as IDBRequest<Array<Record<string, unknown>>>).result;
          for (const r of recs) {
            rStore.put({ ...r, syncStatus: 'uploading' });
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    });

    // 2. Reload while disconnected -> startup recovery resets stranded 'uploading' rows to 'pending_upload'
    await page.reload();
    await expect(page.locator('.rec-card__title')).toHaveText(['Interrupted Chapter']);

    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const req = indexedDB.open('storytape-db');
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          });
          const tx = db.transaction(['projects', 'recordings'], 'readonly');
          const [projects, recs] = await Promise.all([
            new Promise<Array<{ syncStatus: string }>>((resolve, reject) => {
              const r = tx.objectStore('projects').getAll();
              r.onsuccess = () => resolve(r.result);
              r.onerror = () => reject(r.error);
            }),
            new Promise<Array<{ syncStatus: string }>>((resolve, reject) => {
              const r = tx.objectStore('recordings').getAll();
              r.onsuccess = () => resolve(r.result);
              r.onerror = () => reject(r.error);
            }),
          ]);
          return {
            projectStatus: projects[0]?.syncStatus,
            recStatus: recs[0]?.syncStatus,
          };
        }),
      )
      .toEqual({ projectStatus: 'pending_upload', recStatus: 'pending_upload' });

    // 3. Return with an active Drive session -> app launch auto-sync automatically uploads the recovered chapter!
    await page.evaluate(() => {
      window.localStorage.setItem(
        'storytape.googleAuth.v1',
        JSON.stringify({
          accessToken: 'e2e-recover-token',
          expiresAt: Date.now() + 3600_000,
          grantedScope: 'https://www.googleapis.com/auth/drive',
          userEmail: 'parent@example.com',
          userName: 'Story Parent',
          wasConnected: true,
        }),
      );
      const settings = JSON.parse(
        window.localStorage.getItem('storytape.settings.v1') || '{}',
      );
      window.localStorage.setItem(
        'storytape.settings.v1',
        JSON.stringify({
          ...settings,
          driveRootFolderId: 'recover-root-1',
        }),
      );
    });

    await page.reload();

    // Auto-sync finishes uploading the stranded chapter and transitions UI to Synced automatically!
    await expect
      .poll(() => uploadedFiles.length, {
        message: 'auto-sync on launch should upload the recovered stranded chapter',
      })
      .toBe(1);
    expect(uploadedFiles[0]).toMatch(/^01 - Interrupted Chapter\./);
    await expect
      .poll(() => pushedManifestCount)
      .toBeGreaterThanOrEqual(1);
    await expect(page.locator('#sync-book-btn')).toContainText('Synced');

    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const req = indexedDB.open('storytape-db');
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          });
          const tx = db.transaction('recordings', 'readonly');
          return new Promise<{ syncStatus?: string; driveFileId?: string }>(
            (resolve, reject) => {
              const r = tx.objectStore('recordings').getAll();
              r.onsuccess = () => resolve(r.result[0] ?? {});
              r.onerror = () => reject(r.error);
            },
          );
        }),
      )
      .toMatchObject({
        syncStatus: 'synced',
        driveFileId: 'drive-recovered-audio-1',
      });
  });

  test('displays human-readable backfilled Changelog tab with offline category filters and zero tab clipping on compact phones', async ({
    page,
  }) => {
    await page.goto('./');
    await page.locator('#open-settings-btn').click();
    await expect(page.getByTestId('settings-sheet')).toBeVisible();

    // All 5 tabs fit cleanly inside the segmented bar with zero clipping/overflow even at 360px
    const tabIds = ['recording', 'drive', 'app', 'changelog', 'debug'] as const;
    for (const id of tabIds) {
      const tab = page.getByTestId(`settings-tab-${id}`);
      await expect(tab).toBeVisible();
      const labelEl = tab.locator('.settings-tab__label');
      const fitsCleanly = await labelEl.evaluate(
        (el) => el.scrollWidth <= el.clientWidth + 1,
      );
      expect(fitsCleanly, `settings-tab-${id} label must not truncate`).toBe(true);
    }

    // Open Changelog tab and verify backfilled release history & current build version
    await page.getByTestId('settings-tab-changelog').click();
    await expect(page.getByTestId('settings-tab-changelog')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page.getByTestId('settings-changelog-section')).toBeVisible();
    await expect(page.getByTestId('changelog-current-version')).toHaveText(
      /^v\d{4}_\d{2}_\d{2}_\d{2}_\d{2}$/,
    );
    await expect(page.getByTestId('changelog-latest-badge')).toHaveText('Latest');
    await expect(page.getByTestId('changelog-release-2026-12-06')).toContainText(
      'Faster Live Sync, Upload Recovery & Changelog',
    );
    await expect(page.getByTestId('changelog-release-2026-11-19')).toContainText(
      'Introducing StoryTape',
    );

    // Filter to Fixed entries only, then back to All
    await page.getByTestId('changelog-filter-fixed').click();
    await expect(page.getByTestId('changelog-filter-fixed')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.getByTestId('changelog-release-2026-11-19')).toHaveCount(0);
    await expect(
      page.locator('[data-changelog-category="new"]'),
    ).toHaveCount(0);
    expect(
      await page.locator('[data-changelog-category="fixed"]').count(),
    ).toBeGreaterThan(0);

    await page.getByTestId('changelog-filter-all').click();
    await expect(page.getByTestId('changelog-release-2026-11-19')).toBeVisible();
  });
});
