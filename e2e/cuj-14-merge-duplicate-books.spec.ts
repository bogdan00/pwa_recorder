import { expect, test } from './fixtures';
import { createBook, createSilentWavBuffer } from './helpers';

test.describe('CUJ-14: Duplicate Book Prevention & Long-Press Merge Books', () => {
  test('warns on duplicate/similar book titles during creation and offers an Open Existing shortcut', async ({
    page,
  }) => {
    await page.goto('./');
    await createBook(page, {
      title: 'The Gruffalo',
      author: 'Julia Donaldson',
    });

    // Return to Library and open New Book sheet
    await page.getByRole('button', { name: 'Back to library' }).click();
    await page.locator('#new-book-fab').click();
    await expect(page.locator('#book-title-input')).toBeVisible();

    // Typing a normalized match ("gruffalo" without "The") triggers non-blocking duplicate warning
    await page.locator('#book-title-input').fill('gruffalo');
    const warning = page.getByTestId('duplicate-book-warning');
    await expect(warning).toBeVisible();
    await expect(warning).toContainText('The Gruffalo');
    await expect(warning).toContainText('0 chapters');

    // Tapping Open Existing navigates directly to the existing book
    await page.getByTestId('open-existing-duplicate-btn').click();
    await expect(page.locator('#book-title-input')).toBeHidden();
    await expect(
      page.getByRole('heading', { name: 'The Gruffalo' }),
    ).toBeVisible();

    // Back returns directly to Library (sheet entry replaced cleanly)
    await page.goBack();
    await expect(page.locator('.book-card')).toHaveCount(1);
  });

  test('long-presses book on Library to enter selection mode, selects two books, swaps & merges chapters with reload persistence', async ({
    page,
  }) => {
    await page.goto('./');

    // Book 1 (Dad's copy) with 1 imported chapter
    await createBook(page, {
      title: 'The Gruffalo',
      author: 'Julia Donaldson',
    });
    await page.locator('#import-audio-btn').click();
    await page.locator('#import-audio-file-input').setInputFiles({
      name: '01 - Into the Wood.wav',
      mimeType: 'audio/wav',
      buffer: createSilentWavBuffer(2.0),
    });
    await page.locator('#import-narrator-input').fill('Dad');
    await page.locator('#confirm-import-audio-btn').click();
    await expect(page.locator('.rec-card__title')).toHaveText(['Into the Wood']);

    // Go back to Library and create Book 2 (Mom's duplicate copy) with 1 chapter
    await page.getByRole('button', { name: 'Back to library' }).click();
    await createBook(page, {
      title: 'Gruffalo (Mom)',
      description: 'Bedtime edition',
    });
    await page.locator('#import-audio-btn').click();
    await page.locator('#import-audio-file-input').setInputFiles({
      name: '02 - Deep Dark Wood.wav',
      mimeType: 'audio/wav',
      buffer: createSilentWavBuffer(2.0),
    });
    await page.locator('#import-narrator-input').fill('Mom');
    await page.locator('#confirm-import-audio-btn').click();
    await expect(page.locator('.rec-card__title')).toHaveText(['Deep Dark Wood']);

    // Return to Library index screen
    await page.getByRole('button', { name: 'Back to library' }).click();
    const cards = page.locator('.book-card');
    await expect(cards).toHaveCount(2);

    // Long-press the first book card reactively (zero fixed sleeps!):
    // hold mouse down until selection bar appears, then release.
    const firstCard = cards.filter({ hasText: 'The Gruffalo' }).first();
    const box = await firstCard.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.down();
    await expect(page.getByTestId('library-selection-bar')).toBeVisible();
    await page.mouse.up();

    // Ghost click suppressed: stays in selection mode with 1 book selected, Merge disabled
    await expect(page.getByTestId('selection-count')).toHaveText('1 selected');
    await expect(firstCard).toHaveAttribute('data-selected', 'true');
    const mergeBtn = page.locator('#merge-selected-books-btn');
    await expect(mergeBtn).toBeDisabled();

    // Tap the second book card to select it -> Merge Books enabled
    const secondCard = cards.filter({ hasText: 'Gruffalo (Mom)' }).first();
    await secondCard.click();
    await expect(page.getByTestId('selection-count')).toHaveText('2 selected');
    await expect(secondCard).toHaveAttribute('data-selected', 'true');
    await expect(mergeBtn).toBeEnabled();

    // Open Merge Books review sheet and verify Back dismisses it cleanly (ADR-12)
    await mergeBtn.click();
    const mergeSheet = page.getByTestId('merge-books-sheet');
    await expect(mergeSheet).toBeVisible();
    await page.goBack();
    await expect(mergeSheet).toBeHidden();

    // Re-enter selection mode and open Merge Books again
    const box2 = await firstCard.boundingBox();
    await page.mouse.move(box2!.x + box2!.width / 2, box2!.y + box2!.height / 2);
    await page.mouse.down();
    await expect(page.getByTestId('library-selection-bar')).toBeVisible();
    await page.mouse.up();
    await secondCard.click();
    await mergeBtn.click();
    await expect(mergeSheet).toBeVisible();

    // Defaults to keeping earlier created book ("The Gruffalo") as Primary
    await expect(page.getByTestId('merge-primary-slot')).toContainText('The Gruffalo');
    await expect(page.getByTestId('merge-secondary-slot')).toContainText('Gruffalo (Mom)');

    // Test Swap Primary toggle and swap back
    await page.locator('#merge-swap-books-btn').click();
    await expect(page.getByTestId('merge-primary-slot')).toContainText('Gruffalo (Mom)');
    await page.locator('#merge-swap-books-btn').click();
    await expect(page.getByTestId('merge-primary-slot')).toContainText('The Gruffalo');

    // Preview lists both chapters with both narrator credits
    const preview = page.getByTestId('merge-chapter-preview');
    await expect(preview).toContainText('Into the Wood');
    await expect(preview).toContainText('Dad');
    await expect(preview).toContainText('Deep Dark Wood');
    await expect(preview).toContainText('Mom');

    // Confirm merge
    await page.locator('#confirm-merge-books-btn').click();
    await expect(mergeSheet).toBeHidden();

    // Navigates straight to merged Primary book with both chapters, combined narrator credits, and adopted description
    await expect(page.getByRole('heading', { name: 'The Gruffalo' })).toBeVisible();
    await expect(page.locator('.rec-card__title')).toHaveText([
      'Into the Wood',
      'Deep Dark Wood',
    ]);
    await expect(page.locator('.project-hero__credits')).toContainText('Dad');
    await expect(page.locator('.project-hero__credits')).toContainText('Mom');
    await expect(page.locator('.project-hero__desc')).toContainText('Bedtime edition');

    // Back returns directly to Library with only 1 book remaining
    await page.goBack();
    await expect(page.locator('.book-card')).toHaveCount(1);

    // Reload verifies full IndexedDB persistence
    await page.reload();
    await expect(page.locator('.book-card')).toHaveCount(1);
    await page.locator('.book-card').first().click();
    await expect(page.locator('.rec-card__title')).toHaveText([
      'Into the Wood',
      'Deep Dark Wood',
    ]);
  });

  test('syncs merged books with Google Drive via server-side copy, library.json redirect, and folder trash without resurrection', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      (window as unknown as Record<string, unknown>).google = {
        accounts: {
          oauth2: {
            initTokenClient: (config: {
              callback: (resp: Record<string, unknown>) => void;
            }) => ({
              requestAccessToken: () => {
                config.callback({
                  access_token: 'mock-merge-token',
                  expires_in: 3600,
                  scope: 'https://www.googleapis.com/auth/drive',
                });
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

    const wavBytes = createSilentWavBuffer(1.0);
    let folderBTrashed = false;
    let copiedToFolderA = false;
    let libraryManifestJson: Record<string, unknown> | null = null;
    let folderAManifest: Record<string, unknown> = {
      schemaVersion: 1,
      id: 'book-drive-a',
      title: 'The Gruffalo',
      author: 'Julia Donaldson',
      narrator: '',
      dedicatedTo: '',
      description: '',
      language: 'English',
      tags: [],
      coverColor: '#9E4736',
      createdAt: 1000,
      updatedAt: 1000,
      recordings: [
        {
          id: 'rec-drive-a1',
          name: 'Chapter 1',
          notes: '',
          recordedBy: 'Dad',
          orderIndex: 0,
          durationMs: 1000,
          mimeType: 'audio/wav',
          extension: 'wav',
          sampleRate: 8000,
          channels: 1,
          fileSizeBytes: wavBytes.length,
          peaks: [0.4, 0.6],
          driveFileId: 'drive-audio-a1',
          driveFileName: '01 - Chapter 1.wav',
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
    };
    let folderBManifest: Record<string, unknown> = {
      schemaVersion: 1,
      id: 'book-drive-b',
      title: 'Gruffalo Duplicate',
      author: '',
      narrator: '',
      dedicatedTo: '',
      description: '',
      language: 'English',
      tags: [],
      coverColor: '#3D6352',
      createdAt: 1500,
      updatedAt: 1500,
      recordings: [
        {
          id: 'rec-drive-b1',
          name: 'Chapter 2',
          notes: '',
          recordedBy: 'Mom',
          orderIndex: 0,
          durationMs: 1000,
          mimeType: 'audio/wav',
          extension: 'wav',
          sampleRate: 8000,
          channels: 1,
          fileSizeBytes: wavBytes.length,
          peaks: [0.5, 0.7],
          driveFileId: 'drive-audio-b1',
          driveFileName: '01 - Chapter 2.wav',
          createdAt: 1500,
          updatedAt: 1500,
        },
      ],
    };

    const parseMultipartSecondJson = (raw: string): Record<string, unknown> => {
      const boundary = raw.split('\r\n')[0].trim();
      const parts = raw
        .split(boundary)
        .map((p) => p.trim())
        .filter((p) => p && p !== '--');
      const second = parts[1] || '';
      const splitIdx = second.indexOf('\r\n\r\n');
      return JSON.parse(
        splitIdx >= 0 ? second.slice(splitIdx + 4) : second,
      ) as Record<string, unknown>;
    };

    await page.route('https://www.googleapis.com/**', async (route) => {
      const req = route.request();
      const url = req.url();
      const method = req.method();

      if (url.includes('/drive/v3/about')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            user: { displayName: 'Dad', emailAddress: 'dad@example.com' },
          }),
        });
      }

      // Server-side copy
      if (url.includes('/drive/v3/files/drive-audio-b1/copy') && method === 'POST') {
        const body = JSON.parse(req.postData() || '{}') as {
          name?: string;
          parents?: string[];
        };
        if (body.parents?.includes('folder-drive-a')) {
          copiedToFolderA = true;
        }
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'drive-audio-b1-copied',
            name: body.name || '02 - Chapter 2.wav',
            mimeType: 'audio/wav',
          }),
        });
      }

      // Trash secondary folder
      if (url.endsWith('/drive/v3/files/folder-drive-b') && method === 'PATCH') {
        const body = JSON.parse(req.postData() || '{}') as { trashed?: boolean };
        if (body.trashed) folderBTrashed = true;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ id: 'folder-drive-b' }),
        });
      }

      // Root folder lookup by name
      if (url.includes('/drive/v3/files?q=') && url.includes('StoryTape')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                id: 'root-merge',
                name: 'StoryTape Audiobooks',
                mimeType: 'application/vnd.google-apps.folder',
                ownedByMe: true,
                capabilities: { canEdit: true, canAddChildren: true },
              },
            ],
          }),
        });
      }

      // Verify folders
      if (url.includes('/drive/v3/files/root-merge?fields=')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'root-merge',
            name: 'StoryTape Audiobooks',
            mimeType: 'application/vnd.google-apps.folder',
            ownedByMe: true,
            capabilities: { canEdit: true, canAddChildren: true },
          }),
        });
      }
      if (url.includes('/drive/v3/files/folder-drive-a?fields=')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'folder-drive-a',
            name: 'The Gruffalo',
            mimeType: 'application/vnd.google-apps.folder',
            ownedByMe: true,
            capabilities: { canEdit: true, canAddChildren: true },
          }),
        });
      }
      if (url.includes('/drive/v3/files/folder-drive-b?fields=')) {
        if (folderBTrashed) {
          return route.fulfill({ status: 404, body: '{}' });
        }
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'folder-drive-b',
            name: 'Gruffalo Duplicate',
            mimeType: 'application/vnd.google-apps.folder',
            ownedByMe: true,
            capabilities: { canEdit: true, canAddChildren: true },
          }),
        });
      }

      // List children
      if (url.includes('/drive/v3/files?q=') && url.includes('root-merge')) {
        const files: Array<Record<string, unknown>> = [
          {
            id: 'folder-drive-a',
            name: 'The Gruffalo',
            mimeType: 'application/vnd.google-apps.folder',
            ownedByMe: true,
            capabilities: { canEdit: true, canAddChildren: true },
          },
        ];
        if (!folderBTrashed) {
          files.push({
            id: 'folder-drive-b',
            name: 'Gruffalo Duplicate',
            mimeType: 'application/vnd.google-apps.folder',
            ownedByMe: true,
            capabilities: { canEdit: true, canAddChildren: true },
          });
        }
        if (libraryManifestJson) {
          files.push({
            id: 'library-manifest-file',
            name: 'library.json',
            mimeType: 'application/json',
          });
        }
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ files }),
        });
      }
      if (url.includes('/drive/v3/files?q=') && url.includes('folder-drive-a')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              { id: 'meta-drive-a', name: 'project.json', mimeType: 'application/json' },
              { id: 'drive-audio-a1', name: '01 - Chapter 1.wav', mimeType: 'audio/wav' },
            ],
          }),
        });
      }
      if (url.includes('/drive/v3/files?q=') && url.includes('folder-drive-b')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              { id: 'meta-drive-b', name: 'project.json', mimeType: 'application/json' },
              { id: 'drive-audio-b1', name: '01 - Chapter 2.wav', mimeType: 'audio/wav' },
            ],
          }),
        });
      }

      // Download JSON manifests
      if (url.includes('/drive/v3/files/meta-drive-a?alt=media')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(folderAManifest),
        });
      }
      if (url.includes('/drive/v3/files/meta-drive-b?alt=media')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(folderBManifest),
        });
      }
      if (url.includes('/drive/v3/files/library-manifest-file?alt=media')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(libraryManifestJson),
        });
      }

      // Upload JSON (project.json or library.json)
      if (url.includes('uploadType=multipart')) {
        const parsed = parseMultipartSecondJson(req.postData() || '');
        if ('mergedProjects' in parsed) {
          libraryManifestJson = parsed;
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              id: 'library-manifest-file',
              name: 'library.json',
              mimeType: 'application/json',
            }),
          });
        }
        if (parsed.id === 'book-drive-b') {
          folderBManifest = parsed;
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              id: 'meta-drive-b',
              name: 'project.json',
              mimeType: 'application/json',
            }),
          });
        }
        folderAManifest = parsed;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'meta-drive-a',
            name: 'project.json',
            mimeType: 'application/json',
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

    // Connect Google Drive & pull both duplicate books
    await page.locator('#open-settings-btn').click();
    await page.getByTestId('settings-tab-drive').click();
    await page.getByRole('button', { name: 'Connect Google Drive' }).click();
    await expect(page.getByText('dad@example.com')).toBeVisible();
    await page.getByLabel('Close settings').click();

    await expect(page.locator('.book-card')).toHaveCount(2);

    // Long-press The Gruffalo, select Gruffalo Duplicate, and merge
    const cardA = page.getByTestId('book-card-book-drive-a');
    const cardB = page.getByTestId('book-card-book-drive-b');
    const box = await cardA.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.down();
    await expect(page.getByTestId('library-selection-bar')).toBeVisible();
    await page.mouse.up();

    await cardB.click();
    await page.locator('#merge-selected-books-btn').click();
    await expect(page.getByTestId('merge-books-sheet')).toBeVisible();
    await page.locator('#confirm-merge-books-btn').click();

    await expect(page.locator('.rec-card__title')).toHaveText([
      'Chapter 1',
      'Chapter 2',
    ]);

    // Verify automatic Drive sync copied file-b1 server-side, uploaded library.json, and trashed folder-b
    await expect.poll(() => copiedToFolderA).toBe(true);
    await expect.poll(() => folderBTrashed).toBe(true);
    await expect
      .poll(
        () =>
          (
            libraryManifestJson?.mergedProjects as
              | Record<string, { intoProjectId: string }>
              | undefined
          )?.['book-drive-b']?.intoProjectId,
      )
      .toBe('book-drive-a');

    // Return to Library, trigger full Drive Sync, and confirm absorbed book NEVER resurrects
    await page.getByRole('button', { name: 'Back to library' }).click();
    await expect(page.locator('.book-card')).toHaveCount(1);
    await page.getByLabel('Google Drive sync status').click();
    await expect(page.locator('.book-card')).toHaveCount(1);
  });
});
