import { expect, test } from './fixtures';
import { createBook, waitForStudioTimer } from './helpers';

test.describe('CUJ-02: Core Audio Recording — Start, Live Waveform, Pause, Safe Resume & Stop Name Prompt', () => {
  test('records live audio with advancing timer, pauses, resumes a second time cleanly, backs out of stop modal safely, then saves named chapter', async ({
    page,
  }) => {
    await page.goto('./');
    await createBook(page, { title: 'The Tale of Peter Rabbit', author: 'Beatrix Potter' });

    // 1. Open Recording Studio
    await page.locator('#record-chapter-btn').click();
    await expect(page.getByTestId('recording-studio-view')).toBeVisible();
    await expect(page.locator('.studio-status-pill')).toHaveText('READY');
    await expect(page.getByTestId('studio-timer')).toHaveText('00:00.0');
    await expect(page.locator('#small-stop-btn')).toBeDisabled();

    // Verify big record button is meaningfully larger than smaller stop button
    const bigBox = await page.locator('#big-record-pause-btn').boundingBox();
    const stopBox = await page.locator('#small-stop-btn').boundingBox();
    expect(bigBox).not.toBeNull();
    expect(stopBox).not.toBeNull();
    expect(bigBox!.width).toBeGreaterThan(stopBox!.width + 20);

    // 2. Start recording -> reactively wait for live timer to advance
    await page.locator('#big-record-pause-btn').click();
    await expect(page.locator('.studio-status-pill')).toHaveText('REC');
    await expect(page.locator('#small-stop-btn')).toBeEnabled();

    const firstSegmentSec = await waitForStudioTimer(
      page,
      (sec) => sec >= 0.8,
      'first recording segment should advance to >= 0.8s',
    );

    // Verify smooth continuous requestAnimationFrame waveform rendering (not 8Hz/120ms stair-stepping)
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const canvas = document.querySelector<HTMLCanvasElement & { __renderCount?: number }>(
              '.waveform-canvas',
            );
            return canvas?.__renderCount ?? 0;
          }),
        { message: 'live waveform canvas should render continuously via rAF (>= 15 frames)' },
      )
      .toBeGreaterThanOrEqual(15);

    // 2b. Verify live Recording Quality Health pill & non-blocking diagnostic sheet while recording
    const qualityPill = page.getByTestId('studio-quality-pill');
    await expect(qualityPill).toBeVisible();
    await qualityPill.click();
    const qualitySheet = page.getByTestId('recording-quality-sheet');
    await expect(qualitySheet).toBeVisible();
    await expect(page.getByTestId('quality-checks-list').locator('.quality-sheet__check')).toHaveCount(10);
    // Recording MUST continue uninterrupted while inspecting the quality sheet
    await expect(page.locator('.studio-status-pill')).toHaveText('REC');
    await waitForStudioTimer(
      page,
      (sec) => sec >= firstSegmentSec + 0.4,
      'recording timer should keep advancing while RecordingQualitySheet is open',
    );
    await page.getByRole('button', { name: 'Close audio health monitor' }).click();
    await expect(qualitySheet).toBeHidden();

    // 3. Pause -> then Resume (tests 2nd capture attach cleanly!)
    await page.locator('#big-record-pause-btn').click();
    await expect(page.locator('.studio-status-pill')).toHaveText('PAUSED');
    // Paused summary pill remains inspectable
    await expect(qualityPill).toBeVisible();

    await page.locator('#big-record-pause-btn').click();
    await expect(page.locator('.studio-status-pill')).toHaveText('REC');

    const pausedEndSec = await waitForStudioTimer(
      page,
      (sec) => sec >= firstSegmentSec + 0.9,
      'resumed recording segment should advance cleanly beyond pre-pause duration',
    );
    expect(pausedEndSec).toBeGreaterThan(firstSegmentSec);

    // 4. Full Stop -> Recording Name prompt -> verify "Back to Recording" safety escape
    await page.locator('#small-stop-btn').click();
    const nameInput = page.locator('#recording-name-input');
    await expect(nameInput).toBeVisible();
    await expect(nameInput).toHaveValue('Chapter 1');

    await page.getByRole('button', { name: 'Back to Recording', exact: true }).click();
    await expect(nameInput).toBeHidden();
    await expect(page.locator('.studio-status-pill')).toHaveText('PAUSED');

    // 5. Stop again, enter custom chapter name + notes, and save
    await page.locator('#small-stop-btn').click();
    await expect(nameInput).toBeVisible();
    await nameInput.fill('Mr. McGregor’s Garden');
    await page.locator('#recording-notes-input').fill('Pages 1–10');
    await page.locator('#confirm-save-recording-btn').click();

    // Returns to Book Detail with saved chapter & persists across reload
    await expect(
      page.locator('.rec-card__title', { hasText: 'Mr. McGregor’s Garden' }),
    ).toBeVisible();
    await expect(page.getByText('Pages 1–10', { exact: true })).toBeVisible();
    await expect(page.locator('.rec-card__meta')).toContainText(/WEBM|M4A|WAV/);

    await page.reload();
    await expect(
      page.locator('.rec-card__title', { hasText: 'Mr. McGregor’s Garden' }),
    ).toBeVisible();
  });

  test('supports pure-black OLED Blackout Mode with double-tap wake while recording continues uninterrupted', async ({
    page,
  }) => {
    await page.goto('./');
    await createBook(page, { title: 'Bedtime Fables', author: 'Aesop' });

    await page.locator('#record-chapter-btn').click();
    await expect(page.getByTestId('recording-studio-view')).toBeVisible();
    // Blackout button is only offered while actively recording
    await expect(page.getByTestId('blackout-mode-btn')).toHaveCount(0);

    await page.locator('#big-record-pause-btn').click();
    await expect(page.locator('.studio-status-pill')).toHaveText('REC');

    const blackoutBtn = page.getByTestId('blackout-mode-btn');
    await expect(blackoutBtn).toBeVisible();
    await blackoutBtn.click();

    const overlay = page.getByTestId('studio-blackout-overlay');
    await expect(overlay).toBeVisible();
    await expect(overlay).toContainText('Tap twice to wake screen');

    // Single tap arms wake without accidentally dismissing blackout
    await overlay.click();
    await expect(overlay).toBeVisible();
    await expect(overlay).toContainText('Tap once more to wake screen');

    // Second tap wakes screen back to active recording studio
    await overlay.click();
    await expect(overlay).toBeHidden();
    await expect(page.locator('.studio-status-pill')).toHaveText('REC');

    await waitForStudioTimer(
      page,
      (sec) => sec >= 0.8,
      'recording timer should continue advancing across blackout mode',
    );

    await page.locator('#big-record-pause-btn').click();
    await expect(page.locator('.studio-status-pill')).toHaveText('PAUSED');
    await expect(page.getByTestId('blackout-mode-btn')).toHaveCount(0);
  });

  test('keeps iOS lock-screen looping audio keepalive OFF by default and honors opt-in Settings toggle', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const win = window as unknown as { __keepalivePlayCount?: number };
      win.__keepalivePlayCount = 0;
      const origPlay = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function (...args) {
        if (this.loop) {
          win.__keepalivePlayCount = (win.__keepalivePlayCount ?? 0) + 1;
        }
        return origPlay.apply(this, args);
      };
    });

    await page.goto('./');
    await createBook(page, { title: 'Smooth Capture Book', author: 'Narrator' });

    // 1. Default recording must NOT trigger looping keepalive <audio> playback
    await page.locator('#record-chapter-btn').click();
    await expect(page.getByTestId('recording-studio-view')).toBeVisible();
    await page.locator('#big-record-pause-btn').click();
    await expect(page.locator('.studio-status-pill')).toHaveText('REC');

    await waitForStudioTimer(
      page,
      (sec) => sec >= 0.5,
      'default recording should advance smoothly without keepalive',
    );
    const defaultPlayCount = await page.evaluate(
      () => (window as unknown as { __keepalivePlayCount?: number }).__keepalivePlayCount ?? 0,
    );
    expect(defaultPlayCount).toBe(0);

    await page.locator('#big-record-pause-btn').click();
    await expect(page.locator('.studio-status-pill')).toHaveText('PAUSED');

    // Discard take and navigate back to Library to toggle opt-in setting
    await page.getByRole('button', { name: 'Discard current recording' }).click();
    await page.getByRole('button', { name: 'Discard Take', exact: true }).click();
    await expect(page.locator('.studio-status-pill')).toHaveText('READY');
    await page.getByRole('button', { name: 'Leave recording studio' }).click();

    // 2. Open Studio Settings -> App tab -> verify iOS Lock-Screen Audio Keepalive defaults OFF
    await page.getByRole('button', { name: 'Back to library' }).click();
    await page.getByRole('button', { name: 'Open settings' }).click();
    await page.getByTestId('settings-tab-app').click();

    const keepaliveRow = page.getByTestId('background-keepalive-row');
    await expect(keepaliveRow).toBeVisible();
    const keepaliveSwitch = keepaliveRow.getByRole('switch');
    await expect(keepaliveSwitch).toHaveAttribute('aria-checked', 'false');

    // Opt in and verify persistence across reload
    await keepaliveSwitch.click();
    await expect(keepaliveSwitch).toHaveAttribute('aria-checked', 'true');
    await page.getByRole('button', { name: 'Close settings' }).click();

    await page.reload();
    await page.getByRole('button', { name: 'Open settings' }).click();
    await page.getByTestId('settings-tab-app').click();
    await expect(
      page.getByTestId('background-keepalive-row').getByRole('switch'),
    ).toHaveAttribute('aria-checked', 'true');
    await page.getByRole('button', { name: 'Close settings' }).click();

    // 3. When opted in, starting a recording activates the looping keepalive <audio>
    await page.locator('.book-card__title', { hasText: 'Smooth Capture Book' }).click();
    await page.locator('#record-chapter-btn').click();
    await page.locator('#big-record-pause-btn').click();
    await expect(page.locator('.studio-status-pill')).toHaveText('REC');

    const optInPlayCount = await page.evaluate(
      () => (window as unknown as { __keepalivePlayCount?: number }).__keepalivePlayCount ?? 0,
    );
    expect(optInPlayCount).toBeGreaterThanOrEqual(1);

    await page.locator('#big-record-pause-btn').click();
    await expect(page.locator('.studio-status-pill')).toHaveText('PAUSED');
  });

  test('previews the Yoto-style page-turn ding when READY and inserts studio-mixed chimes into live recording without interrupting capture', async ({
    page,
  }) => {
    await page.goto('./');
    await createBook(page, { title: 'Goodnight Moon', author: 'Margaret Wise Brown' });

    await page.locator('#record-chapter-btn').click();
    await expect(page.getByTestId('recording-studio-view')).toBeVisible();
    await expect(page.locator('.studio-status-pill')).toHaveText('READY');

    // 1. In READY state, tactile "Test ding" button is visible in left thumb slot and previews cleanly
    const chimeBtn = page.getByTestId('page-turn-chime-btn');
    await expect(chimeBtn).toBeVisible();
    await expect(chimeBtn).toHaveAttribute('aria-label', 'Preview page-turn ding sound');
    await expect(chimeBtn).toHaveAttribute('data-chime-count', '0');
    await expect(chimeBtn).toHaveAttribute('data-chime-preview-count', '0');

    await chimeBtn.click();
    await expect(chimeBtn).toHaveAttribute('data-chime-preview-count', '1');
    // Previewing does not leave READY or increment recorded take chime count
    await expect(page.locator('.studio-status-pill')).toHaveText('READY');
    await expect(chimeBtn).toHaveAttribute('data-chime-count', '0');

    // 2. Start recording -> Page ding button switches to live recording mode
    await page.locator('#big-record-pause-btn').click();
    await expect(page.locator('.studio-status-pill')).toHaveText('REC');
    await expect(chimeBtn).toBeVisible();
    await expect(chimeBtn).toHaveAttribute('aria-label', 'Insert page-turn ding into recording');

    await waitForStudioTimer(
      page,
      (sec) => sec >= 0.4,
      'recording should advance before first page turn ding',
    );

    // Trigger first page-turn ding via button tap
    await chimeBtn.click();
    await expect(chimeBtn).toHaveAttribute('data-chime-count', '1');
    await expect(page.getByTestId('page-turn-chime-count')).toHaveText('1');

    await waitForStudioTimer(
      page,
      (sec) => sec >= 0.9,
      'recording should keep advancing smoothly after first ding',
    );

    // Trigger second page-turn ding via keyboard shortcut ('D')
    await page.keyboard.press('d');
    await expect(chimeBtn).toHaveAttribute('data-chime-count', '2');
    await expect(page.getByTestId('page-turn-chime-count')).toHaveText('2');
    await expect(page.locator('.studio-status-pill')).toHaveText('REC');

    // 3. Pause immediately after second ding -> Discard returns in left slot, chime tail flushes cleanly
    await page.locator('#big-record-pause-btn').click();
    await expect(page.locator('.studio-status-pill')).toHaveText('PAUSED');
    await expect(chimeBtn).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Discard current recording' })).toBeVisible();
    await expect(page.getByTestId('studio-quality-pill')).toBeVisible();

    // 4. Stop and save chapter cleanly, and verify it persists across reload
    await page.locator('#small-stop-btn').click();
    await expect(page.locator('#recording-name-input')).toBeVisible();
    await page.locator('#recording-name-input').fill('Read-Along with Chimes');
    await page.locator('#confirm-save-recording-btn').click();

    await expect(
      page.locator('.rec-card__title', { hasText: 'Read-Along with Chimes' }),
    ).toBeVisible();
    await page.reload();
    await expect(
      page.locator('.rec-card__title', { hasText: 'Read-Along with Chimes' }),
    ).toBeVisible();
  });
});
