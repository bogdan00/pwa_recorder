import { test, expect } from './fixtures';
import {
  createBook,
  createTinyPngBuffer,
  recordAndSaveChapter,
} from './helpers';

test.describe('CUJ-13: Send & Update Audiobook on Yoto Make Your Own (MYO)', () => {
  test('connects via OAuth PKCE callback, uploads book + cover to Yoto, performs incremental update, and disconnects in Settings', async ({
    page,
  }) => {
    let audioUploadUrlCount = 0;
    let audioPutCount = 0;
    let coverUploadCount = 0;
    let iconUploadCount = 0;
    const playCommands: Array<{ deviceId: string; uri: string }> = [];
    const savedCards: Array<Record<string, unknown>> = [];

    // Mock Yoto OAuth token endpoint
    await page.route('https://login.yotoplay.com/oauth/token', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          access_token: 'mock-yoto-access-token',
          refresh_token: 'mock-yoto-refresh-token',
          expires_in: 3600,
        }),
      });
    });

    // Mock Yoto API endpoints
    await page.route('https://api.yotoplay.com/**', async (route) => {
      const req = route.request();
      const url = req.url();
      const method = req.method();

      if (url.includes('/media/coverImage/user/me/upload') && method === 'POST') {
        coverUploadCount += 1;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            coverImage: {
              mediaId: 'cover-media-1',
              mediaUrl: 'https://card-content.aws.fooropa.com/pub/cover-media-1',
            },
          }),
        });
        return;
      }

      if (url.includes('/media/displayIcons/user/me/upload') && method === 'POST') {
        iconUploadCount += 1;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            displayIcon: {
              mediaId: 'cover-icon-16x16',
            },
          }),
        });
        return;
      }

      if (url.endsWith('/content/mine') && method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            cards: [
              { cardId: 'OLD99', title: 'Existing Car Ride Mix' },
            ],
          }),
        });
        return;
      }

      if (url.endsWith('/device-v2/devices/mine') && method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            devices: [
              {
                deviceId: 'dev-mini-1',
                name: "Leo's Yoto Mini",
                online: true,
                deviceType: 'mini',
              },
            ],
          }),
        });
        return;
      }

      if (url.includes('/device-v2/dev-mini-1/command/card/start') && method === 'POST') {
        const body = req.postDataJSON() as { uri?: string };
        playCommands.push({ deviceId: 'dev-mini-1', uri: body.uri || '' });
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'ok' }),
        });
        return;
      }

      if (url.includes('/media/transcode/audio/uploadUrl') && method === 'GET') {
        audioUploadUrlCount += 1;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            upload: {
              uploadUrl: `https://yoto-s3-mock.test/audio-${audioUploadUrlCount}`,
              uploadId: `upload-${audioUploadUrlCount}`,
            },
          }),
        });
        return;
      }

      if (url.includes('/media/upload/upload-') && method === 'GET') {
        const match = url.match(/upload-(\d+)/);
        const idx = match ? match[1] : '1';
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            transcode: {
              transcodedSha256: `transcoded-sha-${idx}`,
              transcodedInfo: {
                duration: 2,
                fileSize: 4096,
                channels: 'mono',
                format: 'aac',
              },
            },
          }),
        });
        return;
      }

      if (url.endsWith('/content/YT123') && method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            card: {
              cardId: 'YT123',
              userId: 'auth0|yoto-test-user',
              createdAt: '2026-11-30T10:00:00.000Z',
              title: 'Yoto Bedtime Tales',
              content: {
                chapters: [
                  {
                    key: '01',
                    title: 'Chapter 1: Goodnight Moon',
                    overlayLabel: '1',
                    display: { icon16x16: 'yoto:#custom-moon-icon' },
                    tracks: [
                      {
                        key: '01',
                        title: 'Chapter 1: Goodnight Moon',
                        trackUrl: 'yoto:#transcoded-sha-1',
                        duration: 2,
                        fileSize: 4096,
                        format: 'aac',
                        type: 'audio',
                        overlayLabel: '1',
                        display: { icon16x16: 'yoto:#custom-moon-icon' },
                      },
                    ],
                  },
                ],
              },
              metadata: {
                cover: {
                  imageL: 'https://card-content.aws.fooropa.com/pub/cover-media-1',
                },
              },
            },
          }),
        });
        return;
      }

      if (url.endsWith('/content') && method === 'POST') {
        const body = req.postDataJSON() as Record<string, unknown>;
        savedCards.push(body);
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            card: {
              ...body,
              cardId: (body.cardId as string) || 'YT123',
            },
          }),
        });
        return;
      }

      await route.abort();
    });

    // Mock presigned S3 PUT endpoint
    await page.route('https://yoto-s3-mock.test/**', async (route) => {
      audioPutCount += 1;
      await route.fulfill({ status: 200, body: '' });
    });

    // 1. Create a book with cover art and record Chapter 1
    await page.goto('/');
    await createBook(page, {
      title: 'Yoto Bedtime Tales',
      author: 'Parent',
      coverFile: {
        name: 'cover.png',
        mimeType: 'image/png',
        buffer: createTinyPngBuffer(),
      },
    });
    await recordAndSaveChapter(page, {
      name: 'Chapter 1: Goodnight Moon',
      minDurationSec: 0.4,
    });

    // Grab the current projectId from the URL hash (#/book/<id>)
    const projectId = await page.evaluate(() => {
      const m = window.location.hash.match(/#\/book\/([^/?]+)/);
      return m ? decodeURIComponent(m[1]) : '';
    });
    expect(projectId).toBeTruthy();

    // 2. Open Yoto sheet — should prompt to connect Yoto account first
    await page.locator('#send-to-yoto-btn').click();
    await expect(page.getByTestId('yoto-upload-sheet')).toBeVisible();
    await expect(page.getByTestId('yoto-connect-card')).toBeVisible();

    // 3. Simulate returning from Yoto OAuth via public/yoto-callback.html
    await page.evaluate((pid) => {
      window.localStorage.setItem(
        'storytape.yotoPkce.v1',
        JSON.stringify({
          codeVerifier: 'mock-pkce-verifier-123456789012345678901234567890',
          state: 'yoto:test-state-abc',
          redirectUri: `${window.location.origin}/pwa_recorder/yoto-callback.html`,
          returnProjectId: pid,
          createdAt: Date.now(),
        }),
      );
    }, projectId);

    await page.goto(
      '/pwa_recorder/yoto-callback.html?code=mock-auth-code&state=yoto%3Atest-state-abc',
    );

    // Callback redirects back to app root, exchanges code, strips query params, and reopens Yoto sheet on the book
    await expect(page.getByTestId('yoto-upload-sheet')).toBeVisible();
    await expect(page.getByTestId('yoto-summary-card')).toBeVisible();
    await expect(page.getByTestId('yoto-mode-existing')).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => window.location.search))
      .toBe('');

    // 4. Upload new MYO playlist and play it directly on Leo's Yoto Mini
    await page.locator('#yoto-start-upload-btn').click();
    await expect(page.getByTestId('yoto-upload-success')).toBeVisible();
    await expect(page.getByTestId('yoto-card-id-badge')).toContainText('YT123');

    expect(coverUploadCount).toBe(1);
    expect(iconUploadCount).toBe(1);
    expect(audioUploadUrlCount).toBe(1);
    expect(audioPutCount).toBe(1);
    expect(savedCards).toHaveLength(1);

    await expect(page.getByTestId('yoto-devices-card')).toBeVisible();
    await page.getByTestId('yoto-play-device-dev-mini-1').click();
    await expect(page.getByTestId('yoto-device-status')).toContainText(
      "Started playback on Leo's Yoto Mini",
    );
    expect(playCommands).toEqual([
      { deviceId: 'dev-mini-1', uri: 'https://yoto.io/YT123' },
    ]);

    // Close sheet and confirm book hero displays Yoto linked badge
    await page.getByRole('button', { name: 'Done' }).click();
    await expect(page.getByTestId('yoto-upload-sheet')).toBeHidden();
    await expect(page.getByTestId('book-yoto-linked-badge')).toContainText('YT123');
    await expect(page.locator('#send-to-yoto-btn')).toContainText('Update Yoto');

    // 5. Record Chapter 2 and perform incremental in-place update
    await recordAndSaveChapter(page, {
      name: 'Chapter 2: Starry Night',
      minDurationSec: 0.4,
    });
    await page.locator('#send-to-yoto-btn').click();
    await expect(page.getByTestId('yoto-upload-sheet')).toBeVisible();
    await expect(page.getByTestId('yoto-incremental-hint')).toContainText(
      '1 unchanged chapter will be reused',
    );
    await expect(page.getByTestId('yoto-mode-update')).toHaveAttribute(
      'aria-checked',
      'true',
    );

    await page.locator('#yoto-start-upload-btn').click();
    await expect(page.getByTestId('yoto-upload-success')).toBeVisible();

    // Only Chapter 2 was uploaded; Chapter 1 was reused from cache!
    expect(audioUploadUrlCount).toBe(2);
    expect(audioPutCount).toBe(2);
    expect(savedCards).toHaveLength(2);
    expect(savedCards[1].cardId).toBe('YT123');

    // 6. Verify Settings -> Drive tab shows Yoto connected and supports Disconnect
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Back to library' }).click();
    await page.getByRole('button', { name: 'Open settings' }).click();
    await expect(page.getByTestId('settings-sheet')).toBeVisible();
    await page.getByTestId('settings-tab-drive').click();
    await expect(page.getByTestId('yoto-settings-section')).toBeVisible();
    await expect(page.getByTestId('yoto-settings-section')).toContainText(
      'Connected to Yoto',
    );

    await page.locator('#yoto-settings-disconnect-btn').click();
    await expect(page.getByTestId('yoto-settings-section')).toContainText(
      'Not connected',
    );
  });
});
