import { expect, test } from './fixtures';
import { createBook, recordAndSaveChapter } from './helpers';

test.describe('CUJ-04: Chapter Management — Rename, Reorder, Download Audio & Delete', () => {
  test('renames inline, reorders chapters with persistence, downloads audio file, and deletes chapter', async ({
    page,
  }) => {
    await page.goto('./');
    await createBook(page, { title: 'Charlotte’s Web', author: 'E. B. White' });

    await recordAndSaveChapter(page, { name: 'Before Breakfast', minDurationSec: 0.6 });
    await recordAndSaveChapter(page, { name: 'Wilbur', minDurationSec: 0.6 });

    // Verify initial order
    const titles = page.locator('.rec-card__title');
    await expect(titles).toHaveText(['Before Breakfast', 'Wilbur']);

    // 1. Inline Rename Chapter 1
    await page.getByLabel('More actions for Before Breakfast').click();
    await page.getByRole('menuitem', { name: 'Rename' }).click();
    const renameInput = page.getByLabel('Rename recording');
    await renameInput.fill('Ch. 1 — Before Breakfast');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(titles).toHaveText(['Ch. 1 — Before Breakfast', 'Wilbur']);

    // 2. Move Down Chapter 1 -> swaps order with Wilbur
    await page.getByLabel('More actions for Ch. 1 — Before Breakfast').click();
    await page.getByRole('menuitem', { name: 'Move Down' }).click();
    await expect(titles).toHaveText(['Wilbur', 'Ch. 1 — Before Breakfast']);

    // Reload to confirm rename & reorder persisted in IndexedDB
    await page.reload();
    await expect(page.locator('.rec-card__title')).toHaveText([
      'Wilbur',
      'Ch. 1 — Before Breakfast',
    ]);

    // 3. Download Local Audio Copy
    const downloadPromise = page.waitForEvent('download');
    await page.getByLabel('More actions for Wilbur').click();
    await page.getByRole('menuitem', { name: 'Download Audio' }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/^01 - Wilbur\.(webm|m4a|wav)$/);

    // 4. Delete Chapter 1 — verify Cancel keeps chapter intact, then Confirm deletes
    await page.getByLabel('More actions for Wilbur').click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await expect(page.getByTestId('confirm-dialog')).toBeVisible();
    await expect(page.getByTestId('confirm-dialog')).toContainText('Wilbur');
    await page.getByTestId('confirm-dialog-cancel').click();
    await expect(page.getByTestId('confirm-dialog')).toBeHidden();
    await expect(page.locator('.rec-card__title')).toHaveText([
      'Wilbur',
      'Ch. 1 — Before Breakfast',
    ]);

    await page.getByLabel('More actions for Wilbur').click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await expect(page.getByTestId('confirm-dialog')).toBeVisible();
    await page.getByTestId('confirm-dialog-confirm').click();
    await expect(page.locator('.rec-card__title')).toHaveText([
      'Ch. 1 — Before Breakfast',
    ]);

    await page.reload();
    await expect(page.locator('.rec-card__title')).toHaveText([
      'Ch. 1 — Before Breakfast',
    ]);
  });

  test('reorders multiple chapters smoothly via drag-and-drop Reorder Mode and persists in a single batch', async ({
    page,
  }) => {
    await page.goto('./');
    await createBook(page, { title: 'Matilda Reorder', author: 'Roald Dahl' });

    // Record 4 chapters cleanly via helpers
    await recordAndSaveChapter(page, { name: 'Alpha', minDurationSec: 0.4 });
    await recordAndSaveChapter(page, { name: 'Beta', minDurationSec: 0.4 });
    await recordAndSaveChapter(page, { name: 'Gamma', minDurationSec: 0.4 });
    await recordAndSaveChapter(page, { name: 'Delta', minDurationSec: 0.4 });

    await expect(page.locator('.rec-card__title')).toHaveText([
      'Alpha',
      'Beta',
      'Gamma',
      'Delta',
    ]);

    // Enter drag-and-drop Reorder Mode
    await page.locator('#reorder-chapters-btn').click();
    await expect(page.getByTestId('chapter-reorder-mode')).toBeVisible();

    const dragRowBeforeRow = async (sourceName: string, targetName: string) => {
      const sourceHandle = page.getByRole('button', {
        name: `Drag to reorder ${sourceName}`,
      });
      const targetHandle = page.getByRole('button', {
        name: `Drag to reorder ${targetName}`,
      });
      const srcBox = await sourceHandle.boundingBox();
      const dstBox = await targetHandle.boundingBox();
      expect(srcBox).not.toBeNull();
      expect(dstBox).not.toBeNull();

      const startX = srcBox!.x + srcBox!.width / 2;
      const startY = srcBox!.y + srcBox!.height / 2;
      const endY = dstBox!.y + 4; // cross well past target row midpoint

      await page.mouse.move(startX, startY);
      await page.mouse.down();
      await page.mouse.move(startX, endY, { steps: 14 });
      await page.mouse.up();
    };

    // Drag Delta (chapter 4) straight to the top above Alpha in one gesture!
    await dragRowBeforeRow('Delta', 'Alpha');
    await expect(page.locator('.reorder-row__title')).toHaveText([
      'Delta',
      'Alpha',
      'Beta',
      'Gamma',
    ]);

    // In the same session, drag Gamma (chapter 4) above Beta!
    await dragRowBeforeRow('Gamma', 'Beta');
    await expect(page.locator('.reorder-row__title')).toHaveText([
      'Delta',
      'Alpha',
      'Gamma',
      'Beta',
    ]);

    // Tap Cancel -> reverts without saving
    await page.locator('#cancel-chapter-order-btn').click();
    await expect(page.getByTestId('chapter-reorder-mode')).toBeHidden();
    await expect(page.locator('.rec-card__title')).toHaveText([
      'Alpha',
      'Beta',
      'Gamma',
      'Delta',
    ]);

    // Re-enter Reorder Mode, drag Delta to top + Gamma above Beta, and Save Order!
    await page.locator('#reorder-chapters-btn').click();
    await dragRowBeforeRow('Delta', 'Alpha');
    await dragRowBeforeRow('Gamma', 'Beta');
    await page.locator('#save-chapter-order-btn').click();
    await expect(page.getByTestId('chapter-reorder-mode')).toBeHidden();

    await expect(page.locator('.rec-card__title')).toHaveText([
      'Delta',
      'Alpha',
      'Gamma',
      'Beta',
    ]);

    // Survives page reload cleanly
    await page.reload();
    await expect(page.locator('.rec-card__title')).toHaveText([
      'Delta',
      'Alpha',
      'Gamma',
      'Beta',
    ]);
  });
});
