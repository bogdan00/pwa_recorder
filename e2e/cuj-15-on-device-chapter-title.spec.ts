import { expect, test } from './fixtures';
import { createBook, waitForStudioTimer } from './helpers';

test.describe('CUJ-15: On-Device Smart Chapter Title from Opening Audio', () => {
  test('first-time 1-tap opt-in downloads on-device model, pre-populates title, persists auto-mode, and supports 1-tap revert', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      let callIndex = 0;
      (
        window as unknown as Record<string, unknown>
      ).__STORYTAPE_CHAPTER_TITLE_TEST_HOOK__ = {
        transcribeAudio: async (
          _pcm16k: Float32Array,
          opts: {
            onProgress?: (ev: {
              phase: 'downloading' | 'loading' | 'transcribing';
              progress?: number;
              detail?: string;
            }) => void;
          },
        ) => {
          callIndex += 1;
          if (callIndex === 1) {
            opts.onProgress?.({
              phase: 'downloading',
              progress: 0.45,
              detail: 'Downloading on-device voice model…',
            });
            opts.onProgress?.({
              phase: 'transcribing',
              detail: 'Listening to opening sentence…',
            });
            return 'Chapter one, the paper lantern. Evening wind swept over the willow.';
          }
          opts.onProgress?.({
            phase: 'transcribing',
            detail: 'Listening to opening sentence…',
          });
          return 'Chapter two, across the cedar bridge. Clara packed her satchel at dawn.';
        },
      };
    });

    await page.goto('./');
    await createBook(page, { title: 'The Willow Almanac', author: 'M. Lind' });

    // Record Chapter 1
    await page.locator('#record-chapter-btn').click();
    await expect(page.getByTestId('recording-studio-view')).toBeVisible();
    await page.locator('#big-record-pause-btn').click();
    await waitForStudioTimer(page, (s) => s >= 0.6, 'chapter 1 timer >= 0.6s');
    await page.locator('#small-stop-btn').click();

    const nameInput = page.locator('#recording-name-input');
    await expect(nameInput).toBeVisible();
    // Default fallback before first-time opt-in (zero surprise downloads)
    await expect(nameInput).toHaveValue('Chapter 1');

    // Tap the 1-tap opt-in trigger inside Save dialog
    const detectBtn = page.getByTestId('detect-chapter-title-btn');
    await expect(detectBtn).toBeVisible();
    await detectBtn.click();

    // Auto-populates clean extracted title + shows badge & transcript quote
    await expect(nameInput).toHaveValue('Chapter 1 — The Paper Lantern');
    await expect(page.getByTestId('chapter-title-ai-badge')).toHaveText(
      /On-device AI/,
    );
    await expect(page.getByTestId('chapter-title-ai-transcript')).toContainText(
      'paper lantern',
    );

    // 1-tap revert returns to Chapter 1 cleanly, then re-detect restores it before save
    await page.getByTestId('chapter-title-revert-btn').click();
    await expect(nameInput).toHaveValue('Chapter 1');
    await page.getByTestId('detect-chapter-title-btn').click();
    await expect(nameInput).toHaveValue('Chapter 2 — Across the Cedar Bridge');

    await page.locator('#confirm-save-recording-btn').click();
    await expect(
      page.locator('.rec-card__title', {
        hasText: 'Chapter 2 — Across the Cedar Bridge',
      }),
    ).toBeVisible();

    // Subsequent chapter automatically runs on-device detection without extra taps
    await page.locator('#record-chapter-btn').click();
    await expect(page.getByTestId('recording-studio-view')).toBeVisible();
    await page.locator('#big-record-pause-btn').click();
    await waitForStudioTimer(page, (s) => s >= 0.6, 'chapter 2 timer >= 0.6s');
    await page.locator('#small-stop-btn').click();

    await expect(page.locator('#recording-name-input')).toHaveValue(
      'Chapter 2 — Across the Cedar Bridge',
    );
  });

  test('auto-populates immediately with zero download when Chrome Built-in Multimodal Audio AI (LanguageModel) is available', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      (globalThis as unknown as Record<string, unknown>).LanguageModel = {
        availability: async () => 'available',
        create: async () => ({
          prompt: async () =>
            JSON.stringify({
              title: 'Chapter 1 — The Glass Harbor',
              transcript: 'Chapter one, the glass harbor. Morning tide rolled in softly.',
            }),
          destroy: () => {},
        }),
      };
    });

    await page.goto('./');
    await createBook(page, { title: 'Harbor Tales', author: 'A. Reed' });

    await page.locator('#record-chapter-btn').click();
    await expect(page.getByTestId('recording-studio-view')).toBeVisible();
    await page.locator('#big-record-pause-btn').click();
    await waitForStudioTimer(page, (s) => s >= 0.6, 'timer >= 0.6s');
    await page.locator('#small-stop-btn').click();

    const nameInput = page.locator('#recording-name-input');
    await expect(nameInput).toHaveValue('Chapter 1 — The Glass Harbor');
    await expect(page.getByTestId('chapter-title-ai-badge')).toHaveText(
      /Built-in AI/,
    );

    await page.locator('#confirm-save-recording-btn').click();
    await expect(
      page.locator('.rec-card__title', {
        hasText: 'Chapter 1 — The Glass Harbor',
      }),
    ).toBeVisible();
  });

  test('never overwrites custom user typing when AI finishes late and offers a 1-tap suggestion chip instead', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      let resolvePending: ((value: string) => void) | null = null;
      (
        window as unknown as Record<string, unknown>
      ).__storyTapeResolveLateAi = (transcript: string) => {
        resolvePending?.(transcript);
      };
      (
        window as unknown as Record<string, unknown>
      ).__STORYTAPE_CHAPTER_TITLE_TEST_HOOK__ = {
        transcribeAudio: () =>
          new Promise<string>((resolve) => {
            resolvePending = resolve;
          }),
      };
    });

    await page.goto('./');
    await createBook(page, { title: 'Night Watch', author: 'E. Ward' });

    await page.locator('#record-chapter-btn').click();
    await expect(page.getByTestId('recording-studio-view')).toBeVisible();
    await page.locator('#big-record-pause-btn').click();
    await waitForStudioTimer(page, (s) => s >= 0.6, 'timer >= 0.6s');
    await page.locator('#small-stop-btn').click();

    // Start detection, then immediately type a custom chapter name while AI is in flight
    await page.getByTestId('detect-chapter-title-btn').click();
    await expect(page.getByTestId('chapter-title-ai-status')).toBeVisible();

    const nameInput = page.locator('#recording-name-input');
    await nameInput.fill('My Custom Bedtime Title');
    await expect(nameInput).toHaveValue('My Custom Bedtime Title');

    // Save button remains enabled while AI is still running
    await expect(page.locator('#confirm-save-recording-btn')).toBeEnabled();

    // Now resolve the delayed AI transcription
    await page.evaluate(() => {
      const fn = (
        window as unknown as { __storyTapeResolveLateAi?: (t: string) => void }
      ).__storyTapeResolveLateAi;
      fn?.('Chapter one, the brass telescope. Stars flickered above the ridge.');
    });

    // User's typed title MUST NOT be overwritten; 1-tap suggestion chip appears instead
    await expect(page.getByTestId('chapter-title-ai-suggestion')).toContainText(
      'Chapter 1 — The Brass Telescope',
    );
    await expect(nameInput).toHaveValue('My Custom Bedtime Title');

    // Explicitly tapping "Use title" applies the suggestion
    await page.getByTestId('chapter-title-apply-suggestion-btn').click();
    await expect(nameInput).toHaveValue('Chapter 1 — The Brass Telescope');

    await page.locator('#confirm-save-recording-btn').click();
    await expect(
      page.locator('.rec-card__title', {
        hasText: 'Chapter 1 — The Brass Telescope',
      }),
    ).toBeVisible();
  });

  test('preemptively downloads a selected voice model with live progress in Studio Settings -> App and supports cache cleanup', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      let finishDownload: (() => void) | null = null;
      (
        window as unknown as {
          __STORYTAPE_CHAPTER_TITLE_TEST_HOOK__?: {
            preloadModel?: (
              tier: string,
              opts: {
                onProgress?: (ev: {
                  phase: 'downloading' | 'loading' | 'transcribing';
                  progress?: number;
                  detail?: string;
                }) => void;
              },
            ) => Promise<void>;
          };
          __FINISH_AI_PRELOAD__?: () => void;
        }
      ).__STORYTAPE_CHAPTER_TITLE_TEST_HOOK__ = {
        preloadModel: (tier, opts) => {
          opts.onProgress?.({
            phase: 'downloading',
            progress: 0.45,
            detail: `Downloading ${tier} voice model…`,
          });
          return new Promise<void>((resolve) => {
            finishDownload = async () => {
              const cache = await caches.open('transformers-cache');
              await cache.put(
                new Request(
                  'https://huggingface.co/onnx-community/whisper-small/resolve/main/onnx/encoder_model_quantized.onnx',
                ),
                new Response('mock-onnx-weights', {
                  headers: {
                    'content-type': 'application/octet-stream',
                    'content-length': '248512512',
                  },
                }),
              );
              resolve();
            };
          });
        },
      };
      (
        window as unknown as { __FINISH_AI_PRELOAD__?: () => void }
      ).__FINISH_AI_PRELOAD__ = () => {
        finishDownload?.();
      };
    });

    await page.goto('./');

    await page.locator('#open-settings-btn').click();
    await expect(page.getByTestId('settings-sheet')).toBeVisible();
    await page.getByTestId('settings-tab-app').click();

    // Select High Accuracy (Whisper Small) and confirm Not downloaded yet + Download Now CTA
    const autoTitleRow = page.getByTestId('auto-chapter-title-row');
    await expect(autoTitleRow).toBeVisible();
    const modelSelect = page.getByTestId('auto-title-model-select');
    await expect(modelSelect).toHaveValue('balanced');
    await expect(page.getByTestId('ai-model-description')).toContainText(
      'Runs 100% locally in your browser',
    );
    await modelSelect.selectOption('accurate');
    await expect(modelSelect).toHaveValue('accurate');
    await expect(page.getByTestId('ai-model-description')).toContainText(
      'diacritics',
    );

    await expect(page.getByTestId('ai-model-not-downloaded-label')).toContainText(
      'Not downloaded yet',
    );
    await page.getByTestId('download-ai-model-btn').click();

    // Live progress bar & percentage appear immediately
    const progressBar = page.getByTestId('ai-model-download-progress');
    await expect(progressBar).toBeVisible();
    await expect(progressBar).toHaveAttribute('aria-valuenow', '45');
    await expect(page.getByTestId('ai-model-status-card')).toContainText('45%');

    // Close & reopen Settings while download is still running -> progress remains visible
    await page.getByRole('button', { name: 'Close settings' }).click();
    await expect(page.getByTestId('settings-sheet')).toBeHidden();
    await page.locator('#open-settings-btn').click();
    await page.getByTestId('settings-tab-app').click();
    await expect(page.getByTestId('ai-model-download-progress')).toHaveAttribute(
      'aria-valuenow',
      '45',
    );

    // Finish download -> transitions to Ready offline and exposes Clear On-Device AI Model Cache
    await page.evaluate(() => {
      (
        window as unknown as { __FINISH_AI_PRELOAD__?: () => void }
      ).__FINISH_AI_PRELOAD__?.();
    });
    await expect(page.getByTestId('ai-model-ready-badge')).toBeVisible();
    await expect(page.getByTestId('ai-model-status-card')).toContainText(
      'Whisper Small',
    );

    // Switching to another uncached tier shows Not downloaded yet for that tier
    await modelSelect.selectOption('balanced');
    await expect(page.getByTestId('ai-model-not-downloaded-label')).toBeVisible();
    await modelSelect.selectOption('accurate');
    await expect(page.getByTestId('ai-model-ready-badge')).toBeVisible();

    // Toggle Auto-Title Chapters OFF hides the model selector
    const toggleSwitch = autoTitleRow.getByRole('switch');
    await expect(toggleSwitch).toHaveAttribute('aria-checked', 'true');
    await toggleSwitch.click();
    await expect(toggleSwitch).toHaveAttribute('aria-checked', 'false');
    await expect(modelSelect).toBeHidden();

    // Clear On-Device AI Model Cache removes cached entries
    const clearAiBtn = page.getByTestId('clear-ai-model-cache-btn');
    await expect(clearAiBtn).toBeVisible();
    await clearAiBtn.click();

    const confirmBtn = page.getByRole('button', { name: 'Clear AI Cache' });
    await expect(confirmBtn).toBeVisible();
    await confirmBtn.click();

    await expect(clearAiBtn).toBeHidden();
    const stillCached = await page.evaluate(() =>
      caches.has('transformers-cache'),
    );
    expect(stillCached).toBe(false);

    // Reload and verify Auto-Title OFF and model tier persisted cleanly
    await page.reload();
    await page.locator('#open-settings-btn').click();
    await page.getByTestId('settings-tab-app').click();
    const reloadedSwitch = page
      .getByTestId('auto-chapter-title-row')
      .getByRole('switch');
    await expect(reloadedSwitch).toHaveAttribute('aria-checked', 'false');
    await reloadedSwitch.click();
    await expect(page.getByTestId('auto-title-model-select')).toHaveValue(
      'accurate',
    );
    await expect(page.getByTestId('ai-model-not-downloaded-label')).toBeVisible();
  });
});
