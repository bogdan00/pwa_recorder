import { expect, test } from './fixtures';
import { createBook, createSilentWavBuffer } from './helpers';

test.describe('CUJ-12: Import Custom Audio Files into a Book', () => {
  test('opens history-backed sheet, validates mixed files, renames/reorders, imports, plays, downloads, and persists across reload', async ({
    page,
  }) => {
    await page.goto('./');
    await createBook(page, {
      title: 'The Wind in the Willows',
      author: 'Kenneth Grahame',
    });

    // 1. Open Import Audio sheet and verify browser Back dismisses it cleanly (ADR-12)
    await page.locator('#import-audio-btn').click();
    await expect(page.locator('#import-audio-sheet')).toBeVisible();

    await page.goBack();
    await expect(page.locator('#import-audio-sheet')).toBeHidden();
    await expect(
      page.getByRole('heading', { name: 'The Wind in the Willows' }),
    ).toBeVisible();

    // 2. Re-open and pick multiple valid audio files + 1 invalid non-audio file
    await page.locator('#import-audio-btn').click();
    await expect(page.locator('#import-audio-sheet')).toBeVisible();

    const wav1 = createSilentWavBuffer(4.0);
    const wav2 = createSilentWavBuffer(4.0);

    await page.locator('#import-audio-file-input').setInputFiles([
      {
        name: 'Chapter 10 - Homecoming.wav',
        mimeType: 'audio/wav',
        buffer: wav2,
      },
      {
        name: 'readme.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('not an audio file', 'utf8'),
      },
      {
        name: '01 - The_River_Bank.wav',
        mimeType: 'audio/wav',
        buffer: wav1,
      },
    ]);

    // Natural sort puts 01 - The_River_Bank before Chapter 10 - Homecoming; invalid file is flagged
    const riverInput = page.getByLabel(
      'Chapter title for 01 - The_River_Bank.wav',
    );
    const homeInput = page.getByLabel(
      'Chapter title for Chapter 10 - Homecoming.wav',
    );
    await expect(riverInput).toHaveValue('The River Bank');
    await expect(homeInput).toHaveValue('Chapter 10 - Homecoming');
    await expect(page.locator('#import-audio-sheet')).toContainText(
      /1 unsupported file skipped/i,
    );
    await expect(
      page.locator('#import-audio-sheet [role="alert"]'),
    ).toContainText(/unsupported file type/i);

    // Edit title, reorder queued chapters, and set narrator attribution
    await riverInput.fill('Prologue — The River Bank');
    await page.getByLabel('Move Chapter 10 - Homecoming up').click();
    await page.locator('#import-narrator-input').fill('Grandpa');

    // Submit import
    const confirmBtn = page.locator('#confirm-import-audio-btn');
    await expect(confirmBtn).toContainText('Import 2 Chapters');
    await confirmBtn.click();

    // Sheet closes and chapters appear in chosen order with narrator attribution
    await expect(page.locator('#import-audio-sheet')).toBeHidden();
    const titles = page.locator('.rec-card__title');
    await expect(titles).toHaveText([
      'Chapter 10 - Homecoming',
      'Prologue — The River Bank',
    ]);
    await expect(page.locator('.project-hero__credits')).toContainText(
      'Read by Grandpa',
    );

    // 3. Play imported chapter in the Audiobook Player without playback errors
    await page
      .getByRole('button', { name: /Play Chapter 10 - Homecoming/i })
      .click();
    const miniPlayer = page.getByTestId('mini-player-bar');
    await expect(miniPlayer).toBeVisible();
    await expect(miniPlayer).toContainText('Chapter 10 - Homecoming');
    await miniPlayer.getByLabel('Pause audiobook').click();

    // Expand full-screen player and confirm imported chapters play and switch cleanly
    await miniPlayer
      .getByLabel('Open player for Chapter 10 - Homecoming')
      .click();
    const playerSheet = page.getByTestId('audio-player-sheet');
    await expect(playerSheet).toBeVisible();
    await expect(playerSheet).toContainText('Chapter 1 of 2');
    await expect(playerSheet).toContainText('Read by Grandpa');
    await expect(playerSheet.locator('[role="alert"]')).toHaveCount(0);

    await page.getByLabel('Next chapter').click();
    await expect(playerSheet).toContainText('Chapter 2 of 2');
    await expect(playerSheet).toContainText('Prologue — The River Bank');
    await expect(playerSheet.locator('[role="alert"]')).toHaveCount(0);

    await page.getByLabel('Minimize player').click();
    await expect(playerSheet).toBeHidden();

    // 4. Download imported chapter preserves filename & original extension
    const downloadPromise = page.waitForEvent('download');
    await page
      .getByLabel('More actions for Chapter 10 - Homecoming')
      .click();
    await page.getByRole('menuitem', { name: 'Download Audio' }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe(
      '01 - Chapter 10 - Homecoming.wav',
    );

    // 5. Reload and verify chapters, titles, order, and narrator survive persistence
    await page.reload();
    await expect(page.locator('.rec-card__title')).toHaveText([
      'Chapter 10 - Homecoming',
      'Prologue — The River Bank',
    ]);
    await expect(page.locator('.project-hero__credits')).toContainText(
      'Read by Grandpa',
    );
  });

  test('uploads imported custom audio chapter to Google Drive with original extension and MIME type', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      (window as unknown as Record<string, unknown>).google = {
        accounts: {
          oauth2: {
            initTokenClient: (cfg: {
              callback: (resp: {
                access_token: string;
                expires_in: number;
                scope: string;
              }) => void;
            }) => ({
              requestAccessToken: () => {
                cfg.callback({
                  access_token: 'e2e-import-drive-token',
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

    const uploadedFiles: Array<{ name: string; mimeType?: string }> = [];

    await page.route('https://www.googleapis.com/**', async (route) => {
      const req = route.request();
      const url = req.url();
      const method = req.method();

      if (url.includes('/drive/v3/about')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            user: {
              displayName: 'Import Parent',
              emailAddress: 'import-parent@example.com',
            },
          }),
        });
      }

      if (url.includes('uploadType=resumable')) {
        const body = JSON.parse(req.postData() || '{}') as {
          name?: string;
          mimeType?: string;
        };
        const name = body.name || 'file.bin';
        uploadedFiles.push({ name, mimeType: body.mimeType });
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
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'drive-meta-import',
            name: 'project.json',
            mimeType: 'application/json',
          }),
        });
      }

      if (url.includes('/drive/v3/files') && method === 'POST') {
        const body = JSON.parse(req.postData() || '{}') as { name?: string };
        const id =
          body.name === 'StoryTape Audiobooks'
            ? 'drive-root-import'
            : 'drive-book-import';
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

      if (url.includes('/drive/v3/files/drive-root-import?fields=')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'drive-root-import',
            name: 'StoryTape Audiobooks',
            mimeType: 'application/vnd.google-apps.folder',
            trashed: false,
            capabilities: { canAddChildren: true, canEdit: true },
          }),
        });
      }

      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ files: [] }),
      });
    });

    await page.route('https://upload.example.com/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: 'drive-uploaded-import-1',
          name: '01 - Bedtime Tape.wav',
          mimeType: 'audio/wav',
        }),
      }),
    );

    await page.goto('./');

    // Connect Google Drive
    await page.locator('#open-settings-btn').click();
    await page.getByTestId('settings-tab-drive').click();
    await page.getByRole('button', { name: 'Connect Google Drive' }).click();
    await expect(page.getByText('import-parent@example.com')).toBeVisible();
    await page.getByLabel('Close settings').click();

    // Create book & import an existing WAV chapter
    await createBook(page, { title: 'Bedtime Archives' });
    await page.locator('#import-audio-btn').click();
    await expect(page.locator('#import-audio-sheet')).toBeVisible();

    await page.locator('#import-audio-file-input').setInputFiles({
      name: '01 - Bedtime_Tape.wav',
      mimeType: 'audio/wav',
      buffer: createSilentWavBuffer(1.0),
    });

    await expect(
      page.getByLabel('Chapter title for 01 - Bedtime_Tape.wav'),
    ).toHaveValue('Bedtime Tape');
    await page.locator('#confirm-import-audio-btn').click();

    await expect(page.locator('#import-audio-sheet')).toBeHidden();
    await expect(page.locator('.rec-card__title')).toHaveText(['Bedtime Tape']);

    // Verify automatic Drive sync uploaded the imported file with proper name & MIME
    await expect
      .poll(() =>
        uploadedFiles.some(
          (f) => f.name === '01 - Bedtime Tape.wav' && f.mimeType === 'audio/wav',
        ),
      )
      .toBe(true);
    await expect(
      page.getByLabel('Synced to Google Drive'),
    ).toBeVisible();
  });

  test('hides Import Audio button on read-only Listener shared books', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      (window as unknown as Record<string, unknown>).google = {
        accounts: {
          oauth2: {
            initTokenClient: (cfg: {
              callback: (resp: {
                access_token: string;
                expires_in: number;
                scope: string;
              }) => void;
            }) => ({
              requestAccessToken: () => {
                cfg.callback({
                  access_token: 'e2e-reader-token',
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

    const roFolderId = 'ro-book-import-guard';
    const metaPayload = {
      schemaVersion: 1,
      id: 'book-ro-import-guard',
      title: 'Grandma’s Lullabies',
      author: 'Traditional',
      narrator: 'Grandma',
      dedicatedTo: '',
      description: '',
      language: '',
      tags: [],
      coverColor: '#3D6352',
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
      recordings: [
        {
          id: 'rec-ro-1',
          name: 'Twinkle Star',
          notes: '',
          recordedBy: 'Grandma',
          orderIndex: 0,
          durationMs: 1500,
          mimeType: 'audio/wav',
          extension: 'wav',
          sampleRate: 8000,
          channels: 1,
          fileSizeBytes: 24044,
          peaks: [0.3, 0.5, 0.4],
          driveFileId: 'ro-audio-1',
          driveFileName: '01 - Twinkle Star.wav',
          createdAt: 1700000000000,
          updatedAt: 1700000000000,
        },
      ],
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
            user: { displayName: 'Listener', emailAddress: 'listener@example.com' },
          }),
        });
      }
      if (url.includes('/drive/v3/files') && method === 'POST') {
        const body = JSON.parse(req.postData() || '{}') as { name?: string };
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'drive-root-ro',
            name: body.name || 'StoryTape Audiobooks',
            mimeType: 'application/vnd.google-apps.folder',
          }),
        });
      }
      if (url.includes('/drive/v3/files/drive-root-ro?')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'drive-root-ro',
            name: 'StoryTape Audiobooks',
            mimeType: 'application/vnd.google-apps.folder',
            trashed: false,
            capabilities: { canAddChildren: true, canEdit: true },
          }),
        });
      }
      if (url.includes(`/drive/v3/files/${roFolderId}?`)) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: roFolderId,
            name: 'Grandma’s Lullabies',
            mimeType: 'application/vnd.google-apps.folder',
            trashed: false,
            capabilities: { canAddChildren: false, canEdit: false },
          }),
        });
      }
      if (url.includes(roFolderId) && url.includes('in+parents')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              { id: 'ro-meta-1', name: 'project.json', mimeType: 'application/json' },
              { id: 'ro-audio-1', name: '01 - Twinkle Star.wav', mimeType: 'audio/wav' },
            ],
          }),
        });
      }
      if (url.includes('/drive/v3/files/ro-meta-1?alt=media')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(metaPayload),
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
    await expect(page.getByText('listener@example.com')).toBeVisible();

    await page
      .locator('#join-folder-input')
      .fill(
        `https://bogdan00.github.io/pwa_recorder/#/join?folderId=${roFolderId}&name=Grandma&scope=book&role=reader`,
      );
    await page.locator('#settings-join-folder-btn').click();
    await expect(page.getByTestId('settings-collab-box')).toContainText(
      'Grandma’s Lullabies',
    );
    await page.getByLabel('Close settings').click();

    await page.getByRole('button', { name: /Grandma’s Lullabies/i }).click();
    await expect(page.locator('.project-readonly-banner')).toContainText(
      'Listener mode',
    );
    await expect(page.locator('#record-chapter-btn')).toBeHidden();
    await expect(page.locator('#import-audio-btn')).toBeHidden();
    await expect(page.locator('#rescan-drive-btn')).toBeHidden();
  });

  test('rescans the book Google Drive folder to discover dropped audio files, updates project.json, hydrates metadata on play, and persists across reload', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      (window as unknown as Record<string, unknown>).google = {
        accounts: {
          oauth2: {
            initTokenClient: (cfg: {
              callback: (resp: {
                access_token: string;
                expires_in: number;
                scope: string;
              }) => void;
            }) => ({
              requestAccessToken: () => {
                cfg.callback({
                  access_token: 'e2e-rescan-drive-token',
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

    const droppedWav1 = createSilentWavBuffer(3.0);
    const droppedWav2 = createSilentWavBuffer(3.0);
    let driveHasDroppedFiles = false;
    let savedManifestJson: string | null = null;
    let manifestUpdates = 0;
    let resumableUploadsAfterRescan = 0;

    await page.route('https://www.googleapis.com/**', async (route) => {
      const req = route.request();
      const url = req.url();
      const method = req.method();

      if (url.includes('/drive/v3/about')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            user: {
              displayName: 'Drive Parent',
              emailAddress: 'drive-parent@example.com',
            },
          }),
        });
      }

      if (url.includes('uploadType=resumable')) {
        if (driveHasDroppedFiles) resumableUploadsAfterRescan += 1;
        return route.fulfill({
          status: 200,
          headers: {
            Location: 'https://upload.example.com/session/rescan',
            'Access-Control-Expose-Headers': 'Location',
          },
          body: '',
        });
      }

      if (url.includes('uploadType=multipart')) {
        const raw = req.postData() || '';
        const boundary = raw.split('\r\n')[0].trim();
        const parts = raw
          .split(boundary)
          .map((p) => p.trim())
          .filter((p) => p && p !== '--');
        const payloadPart = parts[1] || '';
        const splitIdx = payloadPart.indexOf('\r\n\r\n');
        if (splitIdx >= 0) {
          savedManifestJson = payloadPart.slice(splitIdx + 4);
        }
        manifestUpdates += 1;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'rescan-meta-e2e',
            name: 'project.json',
            mimeType: 'application/json',
          }),
        });
      }

      if (url.includes('/drive/v3/files') && method === 'POST') {
        const body = JSON.parse(req.postData() || '{}') as { name?: string };
        const id =
          body.name === 'StoryTape Audiobooks'
            ? 'rescan-root-e2e'
            : 'rescan-book-e2e';
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id,
            name: body.name,
            mimeType: 'application/vnd.google-apps.folder',
            ownedByMe: true,
          }),
        });
      }

      if (url.includes('/drive/v3/files/rescan-root-e2e?')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'rescan-root-e2e',
            name: 'StoryTape Audiobooks',
            mimeType: 'application/vnd.google-apps.folder',
            trashed: false,
            ownedByMe: true,
            capabilities: { canAddChildren: true, canEdit: true },
          }),
        });
      }

      if (url.includes('/drive/v3/files/rescan-book-e2e?')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'rescan-book-e2e',
            name: 'Secret Garden',
            mimeType: 'application/vnd.google-apps.folder',
            trashed: false,
            ownedByMe: true,
            capabilities: { canAddChildren: true, canEdit: true },
          }),
        });
      }

      if (url.includes('rescan-book-e2e') && url.includes('in+parents')) {
        const baseFiles = savedManifestJson
          ? [{ id: 'rescan-meta-e2e', name: 'project.json', mimeType: 'application/json' }]
          : [];
        const droppedFiles = driveHasDroppedFiles
          ? [
              {
                id: 'dropped-audio-10',
                name: 'Chapter 10 - Epilogue.wav',
                mimeType: 'audio/wav',
                size: String(droppedWav2.byteLength),
              },
              {
                id: 'dropped-audio-2',
                name: '01 - Behind_the_Ivy.wav',
                mimeType: 'audio/wav',
                size: String(droppedWav1.byteLength),
              },
              {
                id: 'dropped-notes-txt',
                name: 'notes.txt',
                mimeType: 'text/plain',
                size: '16',
              },
            ]
          : [];
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ files: [...baseFiles, ...droppedFiles] }),
        });
      }

      if (url.includes('/drive/v3/files/rescan-meta-e2e?alt=media')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: savedManifestJson || '{}',
        });
      }

      if (url.includes('/drive/v3/files/dropped-audio-2?alt=media')) {
        return route.fulfill({
          status: 200,
          contentType: 'audio/wav',
          body: droppedWav1,
        });
      }

      if (url.includes('/drive/v3/files/dropped-audio-10?alt=media')) {
        return route.fulfill({
          status: 200,
          contentType: 'audio/wav',
          body: droppedWav2,
        });
      }

      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ files: [] }),
      });
    });

    await page.goto('./');

    // Connect Google Drive
    await page.locator('#open-settings-btn').click();
    await page.getByTestId('settings-tab-drive').click();
    await page.getByRole('button', { name: 'Connect Google Drive' }).click();
    await expect(page.getByText('drive-parent@example.com')).toBeVisible();
    await page.getByLabel('Close settings').click();

    // Create book & wait for initial sync to establish its Drive folder
    await createBook(page, { title: 'Secret Garden' });
    await expect(page.locator('#sync-book-btn')).toContainText('Synced');
    const updatesBeforeRescan = manifestUpdates;

    // Simulate user dropping 2 WAV files + 1 non-audio file directly into the book's Drive folder
    driveHasDroppedFiles = true;

    // Tap Rescan in the Chapters header
    await page.locator('#rescan-drive-btn').click();

    // Newly discovered chapters appear in natural order (non-audio notes.txt ignored)
    const titles = page.locator('.rec-card__title');
    await expect(titles).toHaveText([
      'Behind the Ivy',
      'Chapter 10 - Epilogue',
    ]);
    expect(resumableUploadsAfterRescan).toBe(0);
    expect(manifestUpdates).toBeGreaterThan(updatesBeforeRescan);

    // Play the first Drive-discovered chapter -> downloads, hydrates duration (00:03), and plays cleanly
    await page
      .getByRole('button', { name: /Play Behind the Ivy/i })
      .click();
    const miniPlayer = page.getByTestId('mini-player-bar');
    await expect(miniPlayer).toBeVisible();
    await expect(miniPlayer).toContainText('Behind the Ivy');
    await miniPlayer.getByLabel('Pause audiobook').click();

    // Verify metadata hydrated in IndexedDB and survives reload
    await page.reload();
    await expect(page.locator('.rec-card__title')).toHaveText([
      'Behind the Ivy',
      'Chapter 10 - Epilogue',
    ]);
    await expect(page.locator('.rec-card').first()).toContainText('00:03');
  });

  test('loads chapter title, notes, narrator, and chapter ordering from embedded audio description tags when filenames are timestamps', async ({
    page,
  }) => {
    const createTaggedWav = (info: Record<string, string>): Buffer => {
      const base = createSilentWavBuffer(1.2);
      const subChunks: Buffer[] = [Buffer.from('INFO', 'ascii')];
      for (const [id, value] of Object.entries(info)) {
        const val = Buffer.from(`${value}\0`, 'utf8');
        const pad = val.length % 2;
        const chunk = Buffer.alloc(8 + val.length + pad);
        chunk.write(id, 0, 'ascii');
        chunk.writeUInt32LE(val.length, 4);
        val.copy(chunk, 8);
        subChunks.push(chunk);
      }
      const listBody = Buffer.concat(subChunks);
      const listChunk = Buffer.alloc(8 + listBody.length);
      listChunk.write('LIST', 0, 'ascii');
      listChunk.writeUInt32LE(listBody.length, 4);
      listBody.copy(listChunk, 8);

      const combined = Buffer.concat([base, listChunk]);
      // Update RIFF chunk total size
      combined.writeUInt32LE(combined.length - 8, 4);
      return combined;
    };

    const ch2Wav = createTaggedWav({
      INAM: '2026-11-15 15.10.00',
      ICMT: '2. domnul wormwood\nRecorded on external app',
      IART: 'Bogdan',
    });
    const ch1Wav = createTaggedWav({
      INAM: '2026-11-15 15.16.03',
      ICMT: '1. cititoarea',
      IART: 'Bogdan',
    });

    await page.goto('./');
    await createBook(page, { title: 'Matilda External', author: 'Roald Dahl' });

    await page.locator('#import-audio-btn').click();
    await expect(page.locator('#import-audio-sheet')).toBeVisible();

    // Notice 15.10.00 sorts BEFORE 15.16.03 by filename, but embedded comments say "2." and "1."
    await page.locator('#import-audio-file-input').setInputFiles([
      {
        name: '2026-11-15 15.10.00.wav',
        mimeType: 'audio/wav',
        buffer: ch2Wav,
      },
      {
        name: '2026-11-15 15.16.03.wav',
        mimeType: 'audio/wav',
        buffer: ch1Wav,
      },
    ]);

    const item0 = page.getByTestId('import-item-0');
    const item1 = page.getByTestId('import-item-1');
    await expect(item0).toHaveAttribute('data-status', 'ready');
    await expect(item1).toHaveAttribute('data-status', 'ready');

    // Auto-sorted by embedded track numbers (1 before 2) and named from embedded descriptions!
    await expect(item0.locator('.import-item__title-input')).toHaveValue(
      'Cititoarea',
    );
    await expect(item1.locator('.import-item__title-input')).toHaveValue(
      'Domnul wormwood',
    );
    await expect(item0.getByTestId('import-item-tag-badge')).toContainText(
      'From audio tag',
    );
    await expect(item1.locator('.import-item__notes-input')).toHaveValue(
      'Recorded on external app',
    );
    await expect(page.locator('#import-narrator-input')).toHaveValue('Bogdan');

    await page.locator('#confirm-import-audio-btn').click();
    await expect(page.locator('#import-audio-sheet')).toBeHidden();

    // Imported chapters appear in embedded chapter order with clean titles & persisted notes
    await expect(page.locator('.rec-card__title')).toHaveText([
      'Cititoarea',
      'Domnul wormwood',
    ]);
    await expect(page.locator('.rec-card').nth(0)).toContainText('Bogdan');

    // Reload to verify persistence
    await page.reload();
    await expect(page.locator('.rec-card__title')).toHaveText([
      'Cititoarea',
      'Domnul wormwood',
    ]);

    // Now import a third chapter ("3. palaria") first so book has [Cititoarea, Domnul wormwood, Palaria],
    // then import a chapter prefixed "2. ..." into the middle -> must insert at Chapter #2 (not at the end!)
    const ch3Wav = createTaggedWav({
      INAM: '2026-11-15 16.00.00',
      ICMT: '3. palaria si lipiciul',
      IART: 'Bogdan',
    });
    await page.locator('#import-audio-btn').click();
    await page.locator('#import-audio-file-input').setInputFiles([
      {
        name: '2026-11-15 16.00.00.wav',
        mimeType: 'audio/wav',
        buffer: ch3Wav,
      },
    ]);
    await expect(page.getByTestId('import-item-0')).toHaveAttribute(
      'data-status',
      'ready',
    );
    await page.locator('#confirm-import-audio-btn').click();
    await expect(page.locator('#import-audio-sheet')).toBeHidden();
    await expect(page.locator('.rec-card__title')).toHaveText([
      'Cititoarea',
      'Domnul wormwood',
      'Palaria si lipiciul',
    ]);

    // Import a new "2. domnul wormud cel mai grozav..." into this 3-chapter book -> inserts right at #2!
    const insertAt2Wav = createTaggedWav({
      INAM: '2026-11-15 15.30.08',
      ICMT: '2. domnul wormud cel mai grozav vânzător de mașini',
      IART: 'Bogdan',
    });
    await page.locator('#import-audio-btn').click();
    await page.locator('#import-audio-file-input').setInputFiles([
      {
        name: '2026-11-15 15.30.08.wav',
        mimeType: 'audio/wav',
        buffer: insertAt2Wav,
      },
    ]);
    const midItem = page.getByTestId('import-item-0');
    await expect(midItem).toHaveAttribute('data-status', 'ready');
    await expect(page.getByTestId('import-item-slot-0')).toHaveText('02');
    await expect(midItem.getByTestId('import-item-tag-badge')).toContainText(
      'Inserts at #2',
    );
    await page.locator('#confirm-import-audio-btn').click();
    await expect(page.locator('#import-audio-sheet')).toBeHidden();

    await expect(page.locator('.rec-card__title')).toHaveText([
      'Cititoarea',
      'Domnul wormud cel mai grozav vânzător de mașini',
      'Domnul wormwood',
      'Palaria si lipiciul',
    ]);

    await page.reload();
    await expect(page.locator('.rec-card__title')).toHaveText([
      'Cititoarea',
      'Domnul wormud cel mai grozav vânzător de mașini',
      'Domnul wormwood',
      'Palaria si lipiciul',
    ]);
  });

  test('Drive Rescan reads embedded MP4 tags via HTTP Range, inserts at embedded track slot, and prevents duplicates', async ({
    page,
  }) => {
    const makeBox = (type: string, payload: Buffer): Buffer => {
      const hdr = Buffer.alloc(8);
      hdr.writeUInt32BE(8 + payload.length, 0);
      hdr.write(type, 4, 'latin1');
      return Buffer.concat([hdr, payload]);
    };
    const makeDataAtom = (text: string): Buffer => {
      const textBuf = Buffer.from(text, 'utf8');
      const hdr = Buffer.alloc(8);
      hdr.writeUInt32BE(1, 0); // UTF-8
      return makeBox('data', Buffer.concat([hdr, textBuf]));
    };
    const buildTaggedM4a = (opts: {
      title: string;
      comment: string;
      artist: string;
      mdatBytes?: number;
    }): Buffer => {
      const ftyp = makeBox('ftyp', Buffer.from('mp42\x00\x00\x00\x00isommp42', 'latin1'));
      const mdat = makeBox('mdat', Buffer.alloc(opts.mdatBytes ?? 128 * 1024));
      const ilst = makeBox(
        'ilst',
        Buffer.concat([
          makeBox('\xA9ART', makeDataAtom(opts.artist)),
          makeBox('\xA9nam', makeDataAtom(opts.title)),
          makeBox('\xA9cmt', makeDataAtom(opts.comment)),
        ]),
      );
      const meta = makeBox(
        'meta',
        Buffer.concat([Buffer.alloc(4), makeBox('hdlr', Buffer.alloc(26)), ilst]),
      );
      const moov = makeBox(
        'moov',
        Buffer.concat([
          makeBox('mvhd', Buffer.alloc(100)),
          makeBox('udta', meta),
        ]),
      );
      return Buffer.concat([ftyp, mdat, moov]);
    };

    const ch1M4a = buildTaggedM4a({
      title: '2026-11-15 15.16.03',
      comment: '1. cititoarea',
      artist: 'Bogdan',
      mdatBytes: 4096,
    });
    const ch2M4a = buildTaggedM4a({
      title: '2026-11-15 21.34.10',
      comment: '2. pălăria și lipiciul',
      artist: 'Bogdan',
      mdatBytes: 128 * 1024,
    });

    await page.addInitScript(() => {
      (window as unknown as Record<string, unknown>).google = {
        accounts: {
          oauth2: {
            initTokenClient: (cfg: {
              callback: (resp: {
                access_token: string;
                expires_in: number;
                scope: string;
              }) => void;
            }) => ({
              requestAccessToken: () => {
                cfg.callback({
                  access_token: 'e2e-rescan-tags-token',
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

    const folderId = 'matilda-e2e-folder';
    const metaId = 'matilda-e2e-meta';
    let manifestJson = JSON.stringify({
      schemaVersion: 1,
      id: 'book-matilda-e2e',
      title: 'Matilda Drive',
      author: 'Roald Dahl',
      narrator: '',
      dedicatedTo: '',
      description: '',
      language: 'Romanian',
      tags: [],
      coverColor: '#3D6352',
      createdAt: 1000,
      updatedAt: 2000,
      recordings: [
        {
          id: 'rec-e2e-1',
          name: 'Cititoarea',
          notes: '',
          recordedBy: 'Bogdan',
          orderIndex: 0,
          durationMs: 5000,
          mimeType: 'audio/mp4',
          extension: 'm4a',
          sampleRate: 44100,
          channels: 1,
          fileSizeBytes: ch1M4a.byteLength,
          peaks: [0.3],
          driveFileId: 'drive-e2e-ch1',
          driveFileName: '01 - Cititoarea.m4a',
          createdAt: 1000,
          updatedAt: 1000,
        },
        {
          id: 'rec-e2e-3',
          name: 'Lavender',
          notes: '',
          recordedBy: 'Bogdan',
          orderIndex: 1,
          durationMs: 4000,
          mimeType: 'audio/mp4',
          extension: 'm4a',
          sampleRate: 44100,
          channels: 1,
          fileSizeBytes: 8000,
          peaks: [0.2],
          driveFileId: 'drive-e2e-lav',
          driveFileName: '02 - Lavender.m4a',
          createdAt: 1200,
          updatedAt: 1200,
        },
      ],
    });

    let rangeRequestsForCh2 = 0;

    await page.route('https://www.googleapis.com/**', async (route) => {
      const req = route.request();
      const url = req.url();
      const method = req.method();

      if (url.includes('/drive/v3/about')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            user: {
              displayName: 'Bogdan',
              emailAddress: 'bogdan@example.com',
            },
          }),
        });
      }

      if (url.includes('uploadType=multipart')) {
        const raw = req.postData() || '';
        const boundary = raw.split('\r\n')[0].trim();
        const parts = raw
          .split(boundary)
          .map((p) => p.trim())
          .filter((p) => p && p !== '--');
        const payloadPart = parts[1] || '';
        const splitIdx = payloadPart.indexOf('\r\n\r\n');
        if (splitIdx >= 0) {
          manifestJson = payloadPart.slice(splitIdx + 4);
        }
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: metaId,
            name: 'project.json',
            mimeType: 'application/json',
          }),
        });
      }

      if (
        method === 'GET' &&
        decodeURIComponent(url).includes("name = 'StoryTape Audiobooks'")
      ) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                id: 'root-e2e-tags',
                name: 'StoryTape Audiobooks',
                mimeType: 'application/vnd.google-apps.folder',
                ownedByMe: true,
              },
            ],
          }),
        });
      }

      if (url.includes('/drive/v3/files/root-e2e-tags?')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'root-e2e-tags',
            name: 'StoryTape Audiobooks',
            mimeType: 'application/vnd.google-apps.folder',
            trashed: false,
            ownedByMe: true,
            capabilities: { canAddChildren: true, canEdit: true },
          }),
        });
      }

      if (url.includes('root-e2e-tags') && url.includes('in+parents')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                id: folderId,
                name: 'Matilda Drive',
                mimeType: 'application/vnd.google-apps.folder',
                ownedByMe: true,
                capabilities: { canAddChildren: true, canEdit: true },
              },
            ],
          }),
        });
      }

      if (url.includes(`/drive/v3/files/${folderId}?`)) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: folderId,
            name: 'Matilda Drive',
            mimeType: 'application/vnd.google-apps.folder',
            trashed: false,
            ownedByMe: true,
            capabilities: { canAddChildren: true, canEdit: true },
          }),
        });
      }

      if (url.includes(folderId) && url.includes('in+parents')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              { id: metaId, name: 'project.json', mimeType: 'application/json' },
              {
                id: 'drive-e2e-ch1',
                name: '01 - Cititoarea.m4a',
                mimeType: 'audio/mp4',
                size: String(ch1M4a.byteLength),
                md5Checksum: 'e2e-md5-ch1',
              },
              {
                id: 'drive-e2e-lav',
                name: '02 - Lavender.m4a',
                mimeType: 'audio/mp4',
                size: '8000',
                md5Checksum: 'e2e-md5-lav',
              },
              // Exact duplicate of ch1 under raw timestamp name -> MUST BE SKIPPED!
              {
                id: 'drive-e2e-ch1-dup',
                name: '2026-11-15 15.16.03.m4a',
                mimeType: 'audio/mp4',
                size: String(ch1M4a.byteLength),
                md5Checksum: 'e2e-md5-ch1',
              },
              // New chapter #2 under raw timestamp name -> MUST resolve title & insert at #2!
              {
                id: 'drive-e2e-ch2-raw',
                name: '2026-11-15 21.34.10.m4a',
                mimeType: 'audio/mp4',
                size: String(ch2M4a.byteLength),
                md5Checksum: 'e2e-md5-ch2',
              },
            ],
          }),
        });
      }

      if (url.includes(`/drive/v3/files/${metaId}?alt=media`)) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: manifestJson,
        });
      }

      if (url.includes('/drive/v3/files/drive-e2e-ch2-raw?alt=media')) {
        rangeRequestsForCh2 += 1;
        const rangeHdr = req.headers()['range'] || '';
        const m = rangeHdr.match(/bytes=(\d+)-(\d+)/);
        if (m) {
          const start = Number(m[1]);
          const end = Math.min(ch2M4a.byteLength - 1, Number(m[2]));
          return route.fulfill({
            status: 206,
            contentType: 'audio/mp4',
            headers: {
              'Content-Range': `bytes ${start}-${end}/${ch2M4a.byteLength}`,
            },
            body: ch2M4a.subarray(start, end + 1),
          });
        }
        return route.fulfill({
          status: 200,
          contentType: 'audio/mp4',
          body: ch2M4a,
        });
      }

      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ files: [] }),
      });
    });

    await page.goto('./');

    // Connect Google Drive -> pulls Matilda Drive (with Cititoarea + Lavender)
    await page.locator('#open-settings-btn').click();
    await page.getByTestId('settings-tab-drive').click();
    await page.getByRole('button', { name: 'Connect Google Drive' }).click();
    await expect(page.getByText('bogdan@example.com')).toBeVisible();
    await page.getByLabel('Close settings').click();

    await page.getByRole('button', { name: /Matilda Drive/i }).click();
    await expect(page.locator('.rec-card__title')).toHaveText([
      'Cititoarea',
      'Lavender',
    ]);

    // Tap Rescan -> skips duplicate ch1, resolves "Pălăria și lipiciul" via Range, inserts at #2!
    await page.locator('#rescan-drive-btn').click();
    await expect(page.locator('.rec-card__title')).toHaveText([
      'Cititoarea',
      'Pălăria și lipiciul',
      'Lavender',
    ]);
    expect(rangeRequestsForCh2).toBeGreaterThanOrEqual(1);
    expect(rangeRequestsForCh2).toBeLessThanOrEqual(2);

    // Reload -> clean 3-chapter order persists with zero duplicates
    await page.reload();
    await expect(page.locator('.rec-card__title')).toHaveText([
      'Cititoarea',
      'Pălăria și lipiciul',
      'Lavender',
    ]);
  });
});
