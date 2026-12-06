import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BookProject,
  DriveLibraryManifestFile,
  DriveProjectMetadataFile,
  Recording,
} from '../../types/models';
import { getDefaultSettings } from '../../storage/settings';
import {
  getProject,
  getProjectCover,
  getRecording,
  getRecordingBlob,
  listProjectRecordings,
  listProjects,
  putProject,
  putProjectCover,
  putRecording,
  recoverInterruptedUploads,
  resetDbConnectionForTests,
} from '../../storage/db';
import { mergeBooksLocally } from '../../storage/bookMerge';
import { encodeWav } from '../../audio/wavEncoder';
import { blobToArrayBuffer } from '../../utils/blob';
import { DriveClient } from '../driveClient';
import {
  downloadCloudRecording,
  importSharedBookIntoLibrary,
  isUnsharedPersonalBook,
  mirrorImportedBookFromSource,
  pushProjectToDrive,
  rescanBookDriveFolder,
  shareLocalBooksIntoSharedLibrary,
  syncAllWithDrive,
  syncMergedBookWithDrive,
  syncSingleProjectWithDrive,
} from '../syncService';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function extractMultipartJsonPayload<T>(rawBody: string): T {
  const boundary = rawBody.split('\r\n')[0].trim();
  const parts = rawBody
    .split(boundary)
    .map((p) => p.trim())
    .filter((p) => p && p !== '--');
  const payloadPart = parts[1];
  const headerSplit = payloadPart.indexOf('\r\n\r\n');
  const jsonText = headerSplit >= 0 ? payloadPart.slice(headerSplit + 4) : payloadPart;
  return JSON.parse(jsonText) as T;
}

describe('Google Drive client & two-way syncService', () => {
  beforeEach(async () => {
    await resetDbConnectionForTests();
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase('storytape-db');
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('pushes local book folder, cover.jpg, audio via resumable upload, project.json, and pulls remote cloud_only book', async () => {
    const localBook: BookProject = {
      id: 'book-local',
      title: 'The Gruffalo',
      author: 'Julia Donaldson',
      narrator: 'Dad',
      dedicatedTo: 'Mia',
      description: 'Bedtime story',
      language: 'English',
      tags: ['Bedtime'],
      coverColor: '#9E4736',
      hasCover: true,
      coverMimeType: 'image/jpeg',
      coverUpdatedAt: 1000,
      syncStatus: 'pending_upload',
      createdAt: 1000,
      updatedAt: 1000,
    };
    const localRec: Recording = {
      id: 'rec-local',
      projectId: 'book-local',
      name: 'Into the Wood',
      notes: '',
      orderIndex: 0,
      durationMs: 15000,
      mimeType: 'audio/mp4',
      extension: 'm4a',
      sampleRate: 48000,
      bitrateKbps: 320,
      channels: 1,
      fileSizeBytes: 10,
      peaks: [0.2, 0.8],
      syncStatus: 'pending_upload',
      createdAt: 1000,
      updatedAt: 1000,
    };

    await putProject(localBook);
    await putProjectCover('book-local', new Blob(['fake-jpg'], { type: 'image/jpeg' }));
    await putRecording(localRec, new Blob(['fake-audio'], { type: 'audio/mp4' }));

    const remoteMeta: DriveProjectMetadataFile = {
      schemaVersion: 1,
      id: 'book-remote',
      title: 'Room on the Broom',
      author: 'Julia Donaldson',
      narrator: 'Mom',
      dedicatedTo: 'Mia',
      description: 'Recorded on iPad',
      language: 'English',
      tags: ['Favorites'],
      coverColor: '#3D6352',
      createdAt: 2000,
      updatedAt: 3000,
      recordings: [
        {
          id: 'rec-remote',
          name: 'Chapter 1',
          notes: '',
          orderIndex: 0,
          durationMs: 25000,
          mimeType: 'audio/mp4',
          extension: 'm4a',
          sampleRate: 44100,
          bitrateKbps: 128,
          channels: 1,
          fileSizeBytes: 12,
          peaks: [0.3, 0.6],
          driveFileId: 'drive-remote-audio',
          driveFileName: '01 - Chapter 1.m4a',
          createdAt: 2000,
          updatedAt: 2000,
        },
      ],
    };

    const resumableInitCalls: string[] = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();

      // Root folder lookup
      if (url.includes('/drive/v3/files?q=') && url.includes('StoryTape')) {
        return jsonResponse({ files: [] });
      }
      // Subfolder lookup for The Gruffalo
      if (url.includes('/drive/v3/files?q=') && url.includes('The%20Gruffalo')) {
        return jsonResponse({ files: [] });
      }
      // Create folder (root or book folder)
      if (url.includes('/drive/v3/files?fields=') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { name: string };
        return jsonResponse({
          id: body.name === 'StoryTape Audiobooks' ? 'root-folder-1' : 'book-folder-1',
          name: body.name,
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      // Verify newly created local book folder
      if (url.includes('/drive/v3/files/book-folder-1?fields=') && method === 'GET') {
        return jsonResponse({
          id: 'book-folder-1',
          name: 'The Gruffalo',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      // Verify remote book folder
      if (url.includes('/drive/v3/files/remote-folder-2?fields=') && method === 'GET') {
        return jsonResponse({
          id: 'remote-folder-2',
          name: 'Room on the Broom',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      // Resumable upload init (cover.jpg or 01 - Into the Wood.m4a)
      if (url.includes('uploadType=resumable')) {
        const meta = JSON.parse(String(init?.body)) as { name: string };
        resumableInitCalls.push(meta.name);
        return new Response('', {
          status: 200,
          headers: {
            Location: `https://upload.example.com/session/${encodeURIComponent(meta.name)}`,
          },
        });
      }
      // Resumable upload PUT bytes
      if (url.startsWith('https://upload.example.com/session/') && method === 'PUT') {
        const fileName = decodeURIComponent(url.split('/').pop() || '');
        return jsonResponse({
          id: fileName === 'cover.jpg' ? 'drive-cover-1' : 'drive-audio-1',
          name: fileName,
          mimeType: 'application/octet-stream',
        });
      }
      // Multipart project.json upload
      if (url.includes('uploadType=multipart')) {
        return jsonResponse({
          id: method === 'PATCH' ? 'remote-meta-file' : 'drive-meta-1',
          name: 'project.json',
          mimeType: 'application/json',
        });
      }
      // List children of root-folder-1 (pull step)
      if (url.includes('root-folder-1') && url.includes('in+parents')) {
        return jsonResponse({
          files: [
            {
              id: 'remote-folder-2',
              name: 'Room on the Broom',
              mimeType: 'application/vnd.google-apps.folder',
              ownedByMe: true,
            },
          ],
        });
      }
      // List children of newly created book-folder-1 (pre-push pull check)
      if (url.includes('book-folder-1') && url.includes('in+parents')) {
        return jsonResponse({ files: [] });
      }
      // List children of remote-folder-2
      if (url.includes('remote-folder-2') && url.includes('in+parents')) {
        return jsonResponse({
          files: [
            { id: 'remote-meta-file', name: 'project.json', mimeType: 'application/json' },
            { id: 'drive-remote-audio', name: '01 - Chapter 1.m4a', mimeType: 'audio/mp4' },
          ],
        });
      }
      // Download remote project.json
      if (url.includes('/files/remote-meta-file?alt=media')) {
        return jsonResponse(remoteMeta);
      }
      // Download remote audio on demand
      if (url.includes('/files/drive-remote-audio?alt=media')) {
        return new Response(new Blob(['remote-m4a-bytes'], { type: 'audio/mp4' }), {
          status: 200,
        });
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const client = new DriveClient('test-token');
    const result = await syncAllWithDrive(getDefaultSettings(), undefined, client);

    expect(result.rootFolderId).toBe('root-folder-1');
    expect(result.pushedProjects).toBe(1); // Only the dirty local book; clean freshly-pulled remote book is elided
    expect(result.pushedRecordings).toBe(1);
    expect(result.pulledProjects).toBe(1);
    expect(result.errors).toEqual([]);
    expect(resumableInitCalls).toEqual(['cover.jpg', '01 - Into the Wood.m4a']);

    // Local book & recording marked synced
    const syncedBook = await getProject('book-local');
    expect(syncedBook?.syncStatus).toBe('synced');
    expect(syncedBook?.driveMetadataFileId).toBe('drive-meta-1');
    const syncedRec = await getRecording('rec-local');
    expect(syncedRec?.syncStatus).toBe('synced');
    expect(syncedRec?.driveFileId).toBe('drive-audio-1');

    // Remote book pulled as cloud_only
    const pulledBook = await getProject('book-remote');
    expect(pulledBook?.title).toBe('Room on the Broom');
    const pulledRec = await getRecording('rec-remote');
    expect(pulledRec?.syncStatus).toBe('cloud_only');

    // On-demand download caches audio locally and flips to synced
    const downloadedBlob = await downloadCloudRecording('rec-remote', client);
    expect(downloadedBlob.size).toBeGreaterThan(0);
    expect((await getRecordingBlob('rec-remote'))?.size).toBeGreaterThan(0);
    expect((await getRecording('rec-remote'))?.syncStatus).toBe('synced');

    expect(fetchMock).toHaveBeenCalled();
  });

  it('merges concurrent multi-narrator chapters conflict-safely without overwriting remote chapters', async () => {
    const sharedBook: BookProject = {
      id: 'book-collab',
      title: 'Family Bedtime Tales',
      author: 'The Smiths',
      narrator: 'Dad & Mom',
      dedicatedTo: 'Leo',
      description: 'Co-narrated audiobook',
      language: 'English',
      tags: ['Family'],
      coverColor: '#2F4562',
      hasCover: false,
      driveFolderId: 'collab-folder-1',
      driveMetadataFileId: 'collab-meta-1',
      isShared: true,
      accessRole: 'writer',
      syncStatus: 'pending_upload',
      createdAt: 1000,
      updatedAt: 5000,
    };

    const localCh1: Recording = {
      id: 'rec-ch1',
      projectId: 'book-collab',
      name: 'Chapter 1',
      notes: 'Read before bed',
      recordedBy: 'Dad',
      orderIndex: 0,
      durationMs: 18000,
      mimeType: 'audio/mp4',
      extension: 'm4a',
      sampleRate: 48000,
      bitrateKbps: 128,
      channels: 1,
      fileSizeBytes: 14,
      peaks: [0.1, 0.7],
      syncStatus: 'pending_upload',
      createdAt: 4000,
      updatedAt: 4000,
    };

    await putProject(sharedBook);
    await putRecording(localCh1, new Blob(['dad-chapter-1'], { type: 'audio/mp4' }));

    const remoteMeta: DriveProjectMetadataFile = {
      schemaVersion: 1,
      id: 'book-collab',
      title: 'Family Bedtime Tales',
      author: 'The Smiths',
      narrator: 'Dad & Mom',
      dedicatedTo: 'Leo',
      description: 'Co-narrated audiobook',
      language: 'English',
      tags: ['Family'],
      coverColor: '#2F4562',
      createdAt: 1000,
      updatedAt: 4500,
      recordings: [
        {
          id: 'rec-ch2',
          name: 'Chapter 2',
          notes: 'Recorded while traveling',
          recordedBy: 'Mom',
          orderIndex: 1,
          durationMs: 22000,
          mimeType: 'audio/mp4',
          extension: 'm4a',
          sampleRate: 48000,
          bitrateKbps: 128,
          channels: 1,
          fileSizeBytes: 16,
          peaks: [0.3, 0.9],
          driveFileId: 'drive-audio-ch2',
          driveFileName: '02 - Chapter 2.m4a',
          createdAt: 4500,
          updatedAt: 4500,
        },
      ],
    };

    const resumableInitCalls: string[] = [];
    let pushedManifest: DriveProjectMetadataFile | null = null;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();

      if (url.includes('/drive/v3/files/shared-root-1?fields=') && method === 'GET') {
        return jsonResponse({
          id: 'shared-root-1',
          name: 'Shared Family Library',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: false,
          shared: true,
          capabilities: { canEdit: true, canAddChildren: true },
        });
      }
      if (url.includes('shared-root-1') && url.includes('in+parents')) {
        return jsonResponse({
          files: [
            {
              id: 'collab-folder-1',
              name: 'Family Bedtime Tales',
              mimeType: 'application/vnd.google-apps.folder',
              ownedByMe: false,
              shared: true,
              capabilities: { canEdit: true, canAddChildren: true },
            },
          ],
        });
      }
      if (url.includes('/drive/v3/files/collab-folder-1?fields=') && method === 'GET') {
        return jsonResponse({
          id: 'collab-folder-1',
          name: 'Family Bedtime Tales',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: false,
          shared: true,
          capabilities: { canEdit: true, canAddChildren: true },
        });
      }
      if (url.includes('collab-folder-1') && url.includes('in+parents')) {
        return jsonResponse({
          files: [
            { id: 'collab-meta-1', name: 'project.json', mimeType: 'application/json' },
            { id: 'drive-audio-ch2', name: '02 - Chapter 2.m4a', mimeType: 'audio/mp4' },
          ],
        });
      }
      if (url.includes('/files/collab-meta-1?alt=media')) {
        return jsonResponse(remoteMeta);
      }
      if (url.includes('uploadType=resumable')) {
        const meta = JSON.parse(String(init?.body)) as { name: string };
        resumableInitCalls.push(meta.name);
        return new Response('', {
          status: 200,
          headers: {
            Location: `https://upload.example.com/session/${encodeURIComponent(meta.name)}`,
          },
        });
      }
      if (url.startsWith('https://upload.example.com/session/') && method === 'PUT') {
        const fileName = decodeURIComponent(url.split('/').pop() || '');
        return jsonResponse({
          id: 'drive-audio-ch1',
          name: fileName,
          mimeType: 'audio/mp4',
        });
      }
      if (url.includes('uploadType=multipart')) {
        pushedManifest = extractMultipartJsonPayload<DriveProjectMetadataFile>(
          String(init?.body),
        );
        return jsonResponse({
          id: 'collab-meta-1',
          name: 'project.json',
          mimeType: 'application/json',
        });
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const settings = {
      ...getDefaultSettings(),
      driveRootFolderId: 'shared-root-1',
      driveLibraryMode: 'shared' as const,
      driveAccessRole: 'writer' as const,
    };

    const client = new DriveClient('test-token');
    const result = await syncAllWithDrive(settings, undefined, client);

    expect(result.errors).toEqual([]);
    expect(result.pulledProjects).toBe(1);
    expect(result.pushedProjects).toBe(1);
    expect(result.pushedRecordings).toBe(1);
    expect(resumableInitCalls).toEqual(['01 - Chapter 1.m4a']);

    // Chapter 2 from Mom was pulled and merged as cloud_only with recordedBy preserved
    const mergedCh2 = await getRecording('rec-ch2');
    expect(mergedCh2).toBeDefined();
    expect(mergedCh2?.syncStatus).toBe('cloud_only');
    expect(mergedCh2?.recordedBy).toBe('Mom');
    expect(mergedCh2?.driveFileId).toBe('drive-audio-ch2');

    // Chapter 1 from Dad was uploaded and marked synced
    const syncedCh1 = await getRecording('rec-ch1');
    expect(syncedCh1?.syncStatus).toBe('synced');
    expect(syncedCh1?.recordedBy).toBe('Dad');
    expect(syncedCh1?.driveFileId).toBe('drive-audio-ch1');

    // Merged project.json pushed to Drive contains BOTH chapters
    expect(pushedManifest).not.toBeNull();
    const manifestRecs = pushedManifest!.recordings;
    expect(manifestRecs).toHaveLength(2);
    expect(manifestRecs.find((r) => r.id === 'rec-ch1')).toMatchObject({
      name: 'Chapter 1',
      recordedBy: 'Dad',
      driveFileId: 'drive-audio-ch1',
    });
    expect(manifestRecs.find((r) => r.id === 'rec-ch2')).toMatchObject({
      name: 'Chapter 2',
      recordedBy: 'Mom',
      driveFileId: 'drive-audio-ch2',
    });
  });

  it('respects deletion tombstones so deleted chapters are not resurrected and are removed on push', async () => {
    const bookWithTombstone: BookProject = {
      id: 'book-tomb',
      title: 'The Hobbit',
      author: 'J.R.R. Tolkien',
      narrator: 'Dad',
      dedicatedTo: 'Mia',
      description: '',
      language: 'English',
      tags: [],
      coverColor: '#3D6352',
      hasCover: false,
      driveFolderId: 'tomb-folder-1',
      driveMetadataFileId: 'tomb-meta-1',
      deletedRecordingIds: ['rec-deleted'],
      syncStatus: 'pending_upload',
      createdAt: 1000,
      updatedAt: 5000,
    };

    const keptRec: Recording = {
      id: 'rec-kept',
      projectId: 'book-tomb',
      name: 'An Unexpected Party',
      notes: '',
      recordedBy: 'Dad',
      orderIndex: 0,
      durationMs: 30000,
      mimeType: 'audio/mp4',
      extension: 'm4a',
      sampleRate: 44100,
      bitrateKbps: 128,
      channels: 1,
      fileSizeBytes: 20,
      peaks: [0.2, 0.5],
      driveFileId: 'drive-kept-audio',
      driveFileName: '01 - An Unexpected Party.m4a',
      syncStatus: 'synced',
      createdAt: 1000,
      updatedAt: 1000,
    };

    await putProject(bookWithTombstone);
    await putRecording(keptRec);

    // Remote project.json still lists the deleted chapter alongside the kept one
    const remoteMeta: DriveProjectMetadataFile = {
      schemaVersion: 1,
      id: 'book-tomb',
      title: 'The Hobbit',
      author: 'J.R.R. Tolkien',
      narrator: 'Dad',
      dedicatedTo: 'Mia',
      description: '',
      language: 'English',
      tags: [],
      coverColor: '#3D6352',
      createdAt: 1000,
      updatedAt: 6000,
      recordings: [
        {
          id: 'rec-kept',
          name: 'An Unexpected Party',
          notes: '',
          recordedBy: 'Dad',
          orderIndex: 0,
          durationMs: 30000,
          mimeType: 'audio/mp4',
          extension: 'm4a',
          sampleRate: 44100,
          bitrateKbps: 128,
          channels: 1,
          fileSizeBytes: 20,
          peaks: [0.2, 0.5],
          driveFileId: 'drive-kept-audio',
          driveFileName: '01 - An Unexpected Party.m4a',
          createdAt: 1000,
          updatedAt: 1000,
        },
        {
          id: 'rec-deleted',
          name: 'Outtake To Remove',
          notes: '',
          recordedBy: 'Dad',
          orderIndex: 1,
          durationMs: 9000,
          mimeType: 'audio/mp4',
          extension: 'm4a',
          sampleRate: 44100,
          bitrateKbps: 128,
          channels: 1,
          fileSizeBytes: 8,
          peaks: [0.1],
          driveFileId: 'drive-deleted-audio',
          driveFileName: '02 - Outtake To Remove.m4a',
          createdAt: 2000,
          updatedAt: 2000,
        },
      ],
    };

    let pushedManifest: DriveProjectMetadataFile | null = null;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();

      if (url.includes('/drive/v3/files/personal-root?fields=') && method === 'GET') {
        return jsonResponse({
          id: 'personal-root',
          name: 'StoryTape Audiobooks',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('personal-root') && url.includes('in+parents')) {
        return jsonResponse({
          files: [
            {
              id: 'tomb-folder-1',
              name: 'The Hobbit',
              mimeType: 'application/vnd.google-apps.folder',
              ownedByMe: true,
            },
          ],
        });
      }
      if (url.includes('/drive/v3/files/tomb-folder-1?fields=') && method === 'GET') {
        return jsonResponse({
          id: 'tomb-folder-1',
          name: 'The Hobbit',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('tomb-folder-1') && url.includes('in+parents')) {
        return jsonResponse({
          files: [
            { id: 'tomb-meta-1', name: 'project.json', mimeType: 'application/json' },
            { id: 'drive-kept-audio', name: '01 - An Unexpected Party.m4a', mimeType: 'audio/mp4' },
            { id: 'drive-deleted-audio', name: '02 - Outtake To Remove.m4a', mimeType: 'audio/mp4' },
          ],
        });
      }
      if (url.includes('/files/tomb-meta-1?alt=media')) {
        return jsonResponse(remoteMeta);
      }
      if (url.includes('uploadType=multipart')) {
        pushedManifest = extractMultipartJsonPayload<DriveProjectMetadataFile>(
          String(init?.body),
        );
        return jsonResponse({
          id: 'tomb-meta-1',
          name: 'project.json',
          mimeType: 'application/json',
        });
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const settings = {
      ...getDefaultSettings(),
      driveRootFolderId: 'personal-root',
    };

    const client = new DriveClient('test-token');
    const result = await syncAllWithDrive(settings, undefined, client);

    expect(result.errors).toEqual([]);
    // Deleted recording was NOT resurrected locally
    expect(await getRecording('rec-deleted')).toBeUndefined();
    expect(await getRecording('rec-kept')).toBeDefined();

    // Tombstone preserved locally and pushed manifest removes rec-deleted
    const updatedProject = await getProject('book-tomb');
    expect(updatedProject?.deletedRecordingIds).toEqual(['rec-deleted']);

    expect(pushedManifest).not.toBeNull();
    expect(pushedManifest!.recordings.map((r) => r.id)).toEqual(['rec-kept']);
    expect(pushedManifest!.deletedRecordingIds).toEqual(['rec-deleted']);
  });

  it('protects read-only Listener (reader) folders by pulling as reader and never uploading', async () => {
    const remoteReadOnlyMeta: DriveProjectMetadataFile = {
      schemaVersion: 1,
      id: 'book-readonly',
      title: 'Grandpa Folktales',
      author: 'Traditional',
      narrator: 'Grandpa',
      dedicatedTo: 'Everyone',
      description: 'Read-only shared collection',
      language: 'English',
      tags: ['Classics'],
      coverColor: '#A6722E',
      createdAt: 1000,
      updatedAt: 2000,
      recordings: [
        {
          id: 'rec-ro-1',
          name: 'The Fox and the Crow',
          notes: '',
          recordedBy: 'Grandpa',
          orderIndex: 0,
          durationMs: 20000,
          mimeType: 'audio/mp4',
          extension: 'm4a',
          sampleRate: 44100,
          bitrateKbps: 128,
          channels: 1,
          fileSizeBytes: 15,
          peaks: [0.2, 0.6],
          driveFileId: 'drive-ro-audio-1',
          driveFileName: '01 - The Fox and the Crow.m4a',
          createdAt: 1000,
          updatedAt: 2000,
        },
      ],
    };

    // Even if there is an unlinked local book while connected to a read-only shared library,
    // syncAllWithDrive must not attempt any uploads into the read-only folder.
    await putProject({
      id: 'book-local-unlinked',
      title: 'Local Draft',
      author: '',
      narrator: '',
      dedicatedTo: '',
      description: '',
      language: '',
      tags: [],
      coverColor: '#9E4736',
      hasCover: false,
      syncStatus: 'local_only',
      createdAt: 1500,
      updatedAt: 1500,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();

      if (url.includes('/drive/v3/files/readonly-root-1?fields=') && method === 'GET') {
        return jsonResponse({
          id: 'readonly-root-1',
          name: 'Grandpa Shared Library',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: false,
          shared: true,
          capabilities: { canEdit: false, canAddChildren: false },
        });
      }
      if (url.includes('readonly-root-1') && url.includes('in+parents')) {
        return jsonResponse({
          files: [
            {
              id: 'readonly-book-folder-1',
              name: 'Grandpa Folktales',
              mimeType: 'application/vnd.google-apps.folder',
              ownedByMe: false,
              shared: true,
              capabilities: { canEdit: false, canAddChildren: false },
            },
          ],
        });
      }
      if (url.includes('readonly-book-folder-1') && url.includes('in+parents')) {
        return jsonResponse({
          files: [
            { id: 'readonly-meta-1', name: 'project.json', mimeType: 'application/json' },
            { id: 'drive-ro-audio-1', name: '01 - The Fox and the Crow.m4a', mimeType: 'audio/mp4' },
          ],
        });
      }
      if (url.includes('/files/readonly-meta-1?alt=media')) {
        return jsonResponse(remoteReadOnlyMeta);
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const client = new DriveClient('test-token');
    const uploadBinarySpy = vi.spyOn(client, 'uploadBinaryResumable');
    const uploadJsonSpy = vi.spyOn(client, 'uploadJsonFile');

    const settings = {
      ...getDefaultSettings(),
      driveRootFolderId: 'readonly-root-1',
      driveLibraryMode: 'shared' as const,
      driveAccessRole: 'reader' as const,
    };

    const result = await syncAllWithDrive(settings, undefined, client);

    expect(result.errors).toEqual([]);
    expect(result.rootAccessRole).toBe('reader');
    expect(result.pulledProjects).toBe(1);
    expect(result.pushedProjects).toBe(0);
    expect(result.pushedRecordings).toBe(0);

    // Pulled book & chapter have reader role and cloud_only status
    const pulledBook = await getProject('book-readonly');
    expect(pulledBook?.accessRole).toBe('reader');
    expect(pulledBook?.isShared).toBe(true);
    expect(pulledBook?.syncStatus).toBe('synced');

    const pulledRec = await getRecording('rec-ro-1');
    expect(pulledRec?.syncStatus).toBe('cloud_only');
    expect(pulledRec?.recordedBy).toBe('Grandpa');

    // NEVER calls uploadBinaryResumable or uploadJsonFile on read-only folders
    expect(uploadBinarySpy).not.toHaveBeenCalled();
    expect(uploadJsonSpy).not.toHaveBeenCalled();
  });

  it('pulls an individually linked shared book via settings.sharedBookFolders alongside the personal library', async () => {
    const personalMeta: DriveProjectMetadataFile = {
      schemaVersion: 1,
      id: 'book-personal',
      title: 'My Personal Book',
      author: 'Me',
      narrator: 'Me',
      dedicatedTo: '',
      description: '',
      language: 'English',
      tags: [],
      coverColor: '#9E4736',
      createdAt: 1000,
      updatedAt: 1000,
      recordings: [
        {
          id: 'rec-personal-1',
          name: 'Intro',
          notes: '',
          orderIndex: 0,
          durationMs: 12000,
          mimeType: 'audio/mp4',
          extension: 'm4a',
          sampleRate: 44100,
          bitrateKbps: 128,
          channels: 1,
          fileSizeBytes: 10,
          peaks: [0.3],
          driveFileId: 'drive-personal-audio-1',
          driveFileName: '01 - Intro.m4a',
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
    };

    const linkedSharedMeta: DriveProjectMetadataFile = {
      schemaVersion: 1,
      id: 'book-linked-shared',
      title: 'Aunt Clara Stories',
      author: 'Clara',
      narrator: 'Aunt Clara',
      dedicatedTo: 'Family',
      description: 'Individually shared book link',
      language: 'English',
      tags: ['Shared'],
      coverColor: '#683B54',
      createdAt: 2000,
      updatedAt: 2500,
      recordings: [
        {
          id: 'rec-linked-1',
          name: 'Summer by the Lake',
          notes: '',
          recordedBy: 'Aunt Clara',
          orderIndex: 0,
          durationMs: 24000,
          mimeType: 'audio/mp4',
          extension: 'm4a',
          sampleRate: 48000,
          bitrateKbps: 128,
          channels: 1,
          fileSizeBytes: 18,
          peaks: [0.4, 0.8],
          driveFileId: 'drive-linked-audio-1',
          driveFileName: '01 - Summer by the Lake.m4a',
          createdAt: 2000,
          updatedAt: 2500,
        },
      ],
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();

      // Personal library root
      if (url.includes('/drive/v3/files/personal-root-1?fields=') && method === 'GET') {
        return jsonResponse({
          id: 'personal-root-1',
          name: 'StoryTape Audiobooks',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('personal-root-1') && url.includes('in+parents')) {
        return jsonResponse({
          files: [
            {
              id: 'personal-book-folder-1',
              name: 'My Personal Book',
              mimeType: 'application/vnd.google-apps.folder',
              ownedByMe: true,
              shared: false,
            },
          ],
        });
      }
      if (url.includes('/drive/v3/files/personal-book-folder-1?fields=') && method === 'GET') {
        return jsonResponse({
          id: 'personal-book-folder-1',
          name: 'My Personal Book',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
          shared: false,
        });
      }
      if (url.includes('personal-book-folder-1') && url.includes('in+parents')) {
        return jsonResponse({
          files: [
            { id: 'personal-meta-1', name: 'project.json', mimeType: 'application/json' },
            { id: 'drive-personal-audio-1', name: '01 - Intro.m4a', mimeType: 'audio/mp4' },
          ],
        });
      }
      if (url.includes('/files/personal-meta-1?alt=media')) {
        return jsonResponse(personalMeta);
      }

      // Individually linked shared book folder (outside personal-root-1)
      if (url.includes('/drive/v3/files/linked-book-folder-9?fields=') && method === 'GET') {
        return jsonResponse({
          id: 'linked-book-folder-9',
          name: 'Aunt Clara Stories',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: false,
          shared: true,
          capabilities: { canEdit: false, canAddChildren: false },
        });
      }
      if (url.includes('linked-book-folder-9') && url.includes('in+parents')) {
        return jsonResponse({
          files: [
            { id: 'linked-meta-9', name: 'project.json', mimeType: 'application/json' },
            {
              id: 'drive-linked-audio-1',
              name: '01 - Summer by the Lake.m4a',
              mimeType: 'audio/mp4',
            },
          ],
        });
      }
      if (url.includes('/files/linked-meta-9?alt=media')) {
        return jsonResponse(linkedSharedMeta);
      }

      // Multipart update for personal book metadata
      if (url.includes('uploadType=multipart')) {
        return jsonResponse({
          id: 'personal-meta-1',
          name: 'project.json',
          mimeType: 'application/json',
        });
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const client = new DriveClient('test-token');
    const uploadBinarySpy = vi.spyOn(client, 'uploadBinaryResumable');
    const uploadJsonSpy = vi.spyOn(client, 'uploadJsonFile');

    const settings = {
      ...getDefaultSettings(),
      driveRootFolderId: 'personal-root-1',
      driveLibraryMode: 'personal' as const,
      sharedBookFolders: [
        {
          folderId: 'linked-book-folder-9',
          title: 'Aunt Clara Stories',
          role: 'reader' as const,
          addedAt: 2000,
        },
      ],
    };

    const result = await syncAllWithDrive(settings, undefined, client);

    expect(result.errors).toEqual([]);
    expect(result.pulledProjects).toBe(2);
    expect(result.pushedProjects).toBe(0); // Neither freshly pulled clean personal book nor read-only linked book needs re-pushing

    // Personal book pulled as owner
    const personalBook = await getProject('book-personal');
    expect(personalBook?.title).toBe('My Personal Book');
    expect(personalBook?.accessRole).toBe('owner');
    expect(personalBook?.isShared).toBe(false);

    // Individually linked shared book pulled alongside personal library
    const linkedBook = await getProject('book-linked-shared');
    expect(linkedBook?.title).toBe('Aunt Clara Stories');
    expect(linkedBook?.driveFolderId).toBe('linked-book-folder-9');
    expect(linkedBook?.isShared).toBe(true);
    expect(linkedBook?.accessRole).toBe('reader');

    const linkedRec = await getRecording('rec-linked-1');
    expect(linkedRec?.syncStatus).toBe('cloud_only');
    expect(linkedRec?.recordedBy).toBe('Aunt Clara');

    // No uploads targeted either the read-only linked book folder or the clean personal book
    expect(uploadBinarySpy).not.toHaveBeenCalled();
    expect(uploadJsonSpy).not.toHaveBeenCalled();
  });

  it('imports a colleague book copy server-side via files.copy, caches cover, records importedFrom, and never writes to the source folder', async () => {
    const sourceMeta: DriveProjectMetadataFile = {
      schemaVersion: 1,
      id: 'colleague-book-id',
      title: 'Dragon Stories',
      author: 'Alex',
      narrator: 'Alex',
      dedicatedTo: 'Kids',
      description: 'Bedtime dragon adventures.',
      language: 'English',
      tags: ['Fantasy'],
      coverColor: '#3D6352',
      coverFileName: 'cover.jpg',
      coverMimeType: 'image/jpeg',
      coverUpdatedAt: 1500,
      createdAt: 1000,
      updatedAt: 2000,
      recordings: [
        {
          id: 'src-rec-1',
          name: 'The Silver Egg',
          notes: 'Chapter 1',
          recordedBy: 'Alex',
          orderIndex: 0,
          durationMs: 4200,
          mimeType: 'audio/mp4',
          extension: 'm4a',
          sampleRate: 48000,
          bitrateKbps: 128,
          channels: 1,
          fileSizeBytes: 64,
          peaks: [0.3, 0.7],
          driveFileId: 'src-audio-1',
          driveFileName: '01 - The Silver Egg.m4a',
          createdAt: 1100,
          updatedAt: 1100,
        },
        {
          id: 'src-rec-deleted',
          name: 'Deleted Take',
          notes: '',
          recordedBy: 'Alex',
          orderIndex: 1,
          durationMs: 1000,
          mimeType: 'audio/mp4',
          extension: 'm4a',
          sampleRate: 48000,
          channels: 1,
          fileSizeBytes: 32,
          peaks: [0.2],
          driveFileId: 'src-audio-deleted',
          driveFileName: '02 - Deleted Take.m4a',
          createdAt: 1200,
          updatedAt: 1200,
        },
      ],
      deletedRecordingIds: ['src-rec-deleted'],
    };

    const copyCalls: Array<{ sourceId: string; name: string; parentId: string }> = [];
    const writeTargets: string[] = [];
    let uploadedManifest: DriveProjectMetadataFile | null = null;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();

      // Own family root folder
      if (url.includes('/drive/v3/files/family-root-1?fields=') && method === 'GET') {
        return jsonResponse({
          id: 'family-root-1',
          name: 'StoryTape Audiobooks',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('family-root-1') && url.includes('in+parents') && method === 'GET') {
        return jsonResponse({ files: [] });
      }

      // Colleague source folder (read-only)
      if (url.includes('/drive/v3/files/colleague-folder-1?fields=') && method === 'GET') {
        return jsonResponse({
          id: 'colleague-folder-1',
          name: 'Dragon Stories',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: false,
          shared: true,
          capabilities: { canEdit: false, canAddChildren: false },
        });
      }
      if (url.includes('colleague-folder-1') && url.includes('in+parents') && method === 'GET') {
        return jsonResponse({
          files: [
            { id: 'src-meta-1', name: 'project.json', mimeType: 'application/json' },
            { id: 'src-cover-1', name: 'cover.jpg', mimeType: 'image/jpeg' },
            { id: 'src-audio-1', name: '01 - The Silver Egg.m4a', mimeType: 'audio/mp4' },
          ],
        });
      }
      if (url.includes('/files/src-meta-1?alt=media') && method === 'GET') {
        return jsonResponse(sourceMeta);
      }
      if (url.includes('/files/src-cover-1?alt=media') && method === 'GET') {
        return new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
          status: 200,
          headers: { 'Content-Type': 'image/jpeg' },
        });
      }

      // Create destination folder inside family-root-1
      if (url.includes('/drive/v3/files?fields=') && method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}')) as {
          name: string;
          parents?: string[];
        };
        if (body.parents?.[0]) writeTargets.push(body.parents[0]);
        return jsonResponse({
          id: 'copied-book-folder-1',
          name: body.name,
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }

      // Server-side copyFile
      const copyMatch = url.match(/\/drive\/v3\/files\/([^/?]+)\/copy/);
      if (copyMatch && method === 'POST') {
        const sourceId = decodeURIComponent(copyMatch[1]);
        const body = JSON.parse(String(init?.body || '{}')) as {
          name: string;
          parents: string[];
        };
        copyCalls.push({ sourceId, name: body.name, parentId: body.parents[0] });
        writeTargets.push(body.parents[0]);
        return jsonResponse({
          id: `copied-${sourceId}`,
          name: body.name,
          mimeType: sourceId.includes('cover') ? 'image/jpeg' : 'audio/mp4',
        });
      }

      // Multipart upload of copied project.json
      if (url.includes('uploadType=multipart') && method === 'POST') {
        uploadedManifest = extractMultipartJsonPayload<DriveProjectMetadataFile>(
          String(init?.body || ''),
        );
        return jsonResponse({
          id: 'copied-meta-1',
          name: 'project.json',
          mimeType: 'application/json',
        });
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const client = new DriveClient('test-token');
    const settings = {
      ...getDefaultSettings(),
      driveRootFolderId: 'family-root-1',
      driveLibraryMode: 'personal' as const,
    };

    const result = await importSharedBookIntoLibrary('colleague-folder-1', settings, {
      currentUserEmail: 'bogdan@example.com',
      clientOverride: client,
    });

    expect(result.alreadyExisted).toBe(false);
    expect(result.copiedChapters).toBe(1);
    expect(result.title).toBe('Dragon Stories');

    // Server-side files.copy copied cover + non-deleted chapter into copied-book-folder-1
    expect(copyCalls).toEqual([
      { sourceId: 'src-cover-1', name: 'cover.jpg', parentId: 'copied-book-folder-1' },
      {
        sourceId: 'src-audio-1',
        name: '01 - The Silver Egg.m4a',
        parentId: 'copied-book-folder-1',
      },
    ]);

    // Zero writes ever hit colleague-folder-1
    expect(writeTargets).not.toContain('colleague-folder-1');

    // Local project has fresh ID, Drive ownership, importedFrom metadata, and cached cover
    const importedProject = await getProject(result.projectId);
    expect(importedProject).toBeTruthy();
    expect(importedProject?.id).not.toBe('colleague-book-id');
    expect(importedProject?.driveFolderId).toBe('copied-book-folder-1');
    expect(importedProject?.accessRole).toBe('owner');
    expect(importedProject?.importedFrom?.folderId).toBe('colleague-folder-1');
    expect(importedProject?.importedFrom?.importedByEmail).toBe('bogdan@example.com');
    expect(importedProject?.importedFrom?.sourceUnavailable).toBe(false);

    const coverBlob = await getProjectCover(result.projectId);
    expect(coverBlob).toBeTruthy();

    const recs = await listProjectRecordings(result.projectId);
    expect(recs).toHaveLength(1);
    expect(recs[0].id).not.toBe('src-rec-1');
    expect(recs[0].sourceRecordingId).toBe('src-rec-1');
    expect(recs[0].driveFileId).toBe('copied-src-audio-1');
    expect(recs[0].recordedBy).toBe('Alex');

    // Uploaded manifest inside family Drive carries importedFrom and sourceRecordingId
    expect(uploadedManifest).toBeTruthy();
    expect((uploadedManifest as unknown as DriveProjectMetadataFile).importedFrom?.folderId).toBe(
      'colleague-folder-1',
    );
    expect((uploadedManifest as unknown as DriveProjectMetadataFile).recordings[0]?.sourceRecordingId).toBe(
      'src-rec-1',
    );
  });

  it('falls back to download + resumable upload when server-side files.copy fails during import', async () => {
    const sourceMeta: DriveProjectMetadataFile = {
      schemaVersion: 1,
      id: 'colleague-book-fallback',
      title: 'Fallback Tale',
      author: 'Alex',
      narrator: 'Alex',
      dedicatedTo: '',
      description: '',
      language: 'English',
      tags: [],
      coverColor: '#2F4562',
      createdAt: 1000,
      updatedAt: 2000,
      recordings: [
        {
          id: 'src-fb-1',
          name: 'Opening',
          notes: '',
          recordedBy: 'Alex',
          orderIndex: 0,
          durationMs: 2500,
          mimeType: 'audio/mp4',
          extension: 'm4a',
          sampleRate: 48000,
          channels: 1,
          fileSizeBytes: 8,
          peaks: [0.5],
          driveFileId: 'src-fb-audio-1',
          driveFileName: '01 - Opening.m4a',
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
    };

    let resumableUploadCount = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();

      if (url.includes('/drive/v3/files/family-root-fb?fields=') && method === 'GET') {
        return jsonResponse({
          id: 'family-root-fb',
          name: 'StoryTape Audiobooks',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('family-root-fb') && url.includes('in+parents') && method === 'GET') {
        return jsonResponse({ files: [] });
      }
      if (url.includes('/drive/v3/files/colleague-fb?fields=') && method === 'GET') {
        return jsonResponse({
          id: 'colleague-fb',
          name: 'Fallback Tale',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: false,
          shared: true,
          capabilities: { canEdit: false, canAddChildren: false },
        });
      }
      if (url.includes('colleague-fb') && url.includes('in+parents') && method === 'GET') {
        return jsonResponse({
          files: [
            { id: 'src-fb-meta', name: 'project.json', mimeType: 'application/json' },
            { id: 'src-fb-audio-1', name: '01 - Opening.m4a', mimeType: 'audio/mp4' },
          ],
        });
      }
      if (url.includes('/files/src-fb-meta?alt=media') && method === 'GET') {
        return jsonResponse(sourceMeta);
      }
      if (url.includes('/drive/v3/files?fields=') && method === 'POST') {
        return jsonResponse({
          id: 'copied-fb-folder',
          name: 'Fallback Tale',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('/copy') && method === 'POST') {
        return jsonResponse({ error: { message: 'Copy restricted' } }, 403);
      }
      if (url.includes('/files/src-fb-audio-1?alt=media') && method === 'GET') {
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { 'Content-Type': 'audio/mp4' },
        });
      }
      if (url.includes('uploadType=resumable') && method === 'POST') {
        return new Response('', {
          status: 200,
          headers: { Location: 'https://upload.fallback.test/put/1' },
        });
      }
      if (url === 'https://upload.fallback.test/put/1' && method === 'PUT') {
        resumableUploadCount += 1;
        return jsonResponse({
          id: 'reuploaded-audio-1',
          name: '01 - Opening.m4a',
          mimeType: 'audio/mp4',
        });
      }
      if (url.includes('uploadType=multipart') && method === 'POST') {
        return jsonResponse({
          id: 'copied-fb-meta',
          name: 'project.json',
          mimeType: 'application/json',
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const client = new DriveClient('test-token');
    const result = await importSharedBookIntoLibrary(
      'colleague-fb',
      { ...getDefaultSettings(), driveRootFolderId: 'family-root-fb' },
      { currentUserEmail: 'bogdan@example.com', clientOverride: client },
    );

    expect(result.copiedChapters).toBe(1);
    expect(resumableUploadCount).toBe(1);
    const recs = await listProjectRecordings(result.projectId);
    expect(recs[0]?.driveFileId).toBe('reuploaded-audio-1');
  });

  it('mirrors new chapters and upstream deletions into the family copy, skips non-importer family devices, and survives source 404 revocation', async () => {
    const importedBook: BookProject = {
      id: 'book-imported-local',
      title: 'Dragon Stories',
      author: 'Alex',
      narrator: 'Alex',
      dedicatedTo: '',
      description: '',
      language: 'English',
      tags: [],
      coverColor: '#3D6352',
      hasCover: false,
      driveFolderId: 'family-copy-folder-1',
      driveMetadataFileId: 'family-copy-meta-1',
      isShared: false,
      accessRole: 'owner',
      importedFrom: {
        folderId: 'colleague-src-folder',
        sourceTitle: 'Dragon Stories',
        sourceProjectId: 'colleague-book-id',
        importedByEmail: 'bogdan@example.com',
        importedAt: 1000,
        lastMirrorSyncAt: 1000,
        sourceUnavailable: false,
      },
      syncStatus: 'synced',
      createdAt: 1000,
      updatedAt: 2000,
    };

    const existingCopiedRec: Recording = {
      id: 'local-copy-rec-1',
      projectId: importedBook.id,
      sourceRecordingId: 'src-rec-1',
      name: 'The Silver Egg',
      notes: '',
      recordedBy: 'Alex',
      orderIndex: 0,
      durationMs: 3000,
      mimeType: 'audio/mp4',
      extension: 'm4a',
      sampleRate: 48000,
      channels: 1,
      fileSizeBytes: 50,
      peaks: [0.4],
      driveFileId: 'family-audio-1',
      driveFileName: '01 - The Silver Egg.m4a',
      syncStatus: 'cloud_only',
      createdAt: 1000,
      updatedAt: 1000,
    };

    await putProject(importedBook);
    await putRecording(existingCopiedRec);

    // 1. Non-importer family member (wife@example.com) silently skips upstream Drive requests!
    const wifeFetchSpy = vi.spyOn(globalThis, 'fetch');
    const wifeClient = new DriveClient('wife-token');
    const wifeSkipRes = await mirrorImportedBookFromSource(wifeClient, importedBook, {
      currentUserEmail: 'wife@example.com',
    });
    expect(wifeSkipRes).toEqual({
      updated: false,
      copiedChapters: 0,
      removedChapters: 0,
    });
    expect(wifeFetchSpy).not.toHaveBeenCalled();
    wifeFetchSpy.mockRestore();

    // 2. Importer (bogdan@example.com) mirrors Chapter 2 + upstream deletion of Chapter 1
    let sourceRevoked = false;
    const trashedIds: string[] = [];
    const copiedSourceIds: string[] = [];
    let latestFamilyManifest: DriveProjectMetadataFile = {
      schemaVersion: 1,
      id: importedBook.id,
      title: importedBook.title,
      author: importedBook.author,
      narrator: importedBook.narrator,
      dedicatedTo: '',
      description: '',
      language: 'English',
      tags: [],
      coverColor: '#3D6352',
      importedFrom: importedBook.importedFrom,
      createdAt: 1000,
      updatedAt: 2000,
      recordings: [
        {
          id: existingCopiedRec.id,
          sourceRecordingId: existingCopiedRec.sourceRecordingId,
          name: existingCopiedRec.name,
          notes: '',
          recordedBy: 'Alex',
          orderIndex: 0,
          durationMs: 3000,
          mimeType: 'audio/mp4',
          extension: 'm4a',
          sampleRate: 48000,
          channels: 1,
          fileSizeBytes: 50,
          peaks: [0.4],
          driveFileId: 'family-audio-1',
          driveFileName: '01 - The Silver Egg.m4a',
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
    };

    const updatedSourceMeta: DriveProjectMetadataFile = {
      schemaVersion: 1,
      id: 'colleague-book-id',
      title: 'Dragon Stories',
      author: 'Alex',
      narrator: 'Alex',
      dedicatedTo: '',
      description: 'Updated with Chapter 2',
      language: 'English',
      tags: [],
      coverColor: '#3D6352',
      deletedRecordingIds: ['src-rec-1'],
      createdAt: 1000,
      updatedAt: 5000,
      recordings: [
        {
          id: 'src-rec-2',
          name: 'The Ember Bridge',
          notes: 'New chapter!',
          recordedBy: 'Alex',
          orderIndex: 0,
          durationMs: 4000,
          mimeType: 'audio/mp4',
          extension: 'm4a',
          sampleRate: 48000,
          channels: 1,
          fileSizeBytes: 80,
          peaks: [0.6, 0.8],
          driveFileId: 'src-audio-2',
          driveFileName: '01 - The Ember Bridge.m4a',
          createdAt: 4000,
          updatedAt: 4000,
        },
      ],
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();

      if (url.includes('/drive/v3/files/colleague-src-folder?fields=') && method === 'GET') {
        if (sourceRevoked) {
          return jsonResponse({ error: { message: 'Not found' } }, 404);
        }
        return jsonResponse({
          id: 'colleague-src-folder',
          name: 'Dragon Stories',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: false,
          shared: true,
        });
      }
      if (url.includes('colleague-src-folder') && url.includes('in+parents') && method === 'GET') {
        return jsonResponse({
          files: [
            { id: 'src-meta', name: 'project.json', mimeType: 'application/json' },
            { id: 'src-audio-2', name: '01 - The Ember Bridge.m4a', mimeType: 'audio/mp4' },
          ],
        });
      }
      if (url.includes('/files/src-meta?alt=media') && method === 'GET') {
        return jsonResponse(updatedSourceMeta);
      }

      if (url.includes('/drive/v3/files/family-copy-folder-1?fields=') && method === 'GET') {
        return jsonResponse({
          id: 'family-copy-folder-1',
          name: 'Dragon Stories',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('family-copy-folder-1') && url.includes('in+parents') && method === 'GET') {
        return jsonResponse({
          files: [
            { id: 'family-copy-meta-1', name: 'project.json', mimeType: 'application/json' },
          ],
        });
      }
      if (url.includes('/files/family-copy-meta-1?alt=media') && method === 'GET') {
        return jsonResponse(latestFamilyManifest);
      }

      const copyMatch = url.match(/\/drive\/v3\/files\/([^/?]+)\/copy/);
      if (copyMatch && method === 'POST') {
        const srcId = decodeURIComponent(copyMatch[1]);
        copiedSourceIds.push(srcId);
        return jsonResponse({
          id: `copied-${srcId}`,
          name: '01 - The Ember Bridge.m4a',
          mimeType: 'audio/mp4',
        });
      }

      const patchMatch = url.match(/\/drive\/v3\/files\/([^/?]+)$/);
      if (patchMatch && method === 'PATCH') {
        const targetId = decodeURIComponent(patchMatch[1]);
        const body = JSON.parse(String(init?.body || '{}')) as { trashed?: boolean };
        if (body.trashed) trashedIds.push(targetId);
        return jsonResponse({ id: targetId });
      }

      if (url.includes('uploadType=multipart') && method === 'PATCH') {
        latestFamilyManifest = extractMultipartJsonPayload<DriveProjectMetadataFile>(
          String(init?.body || ''),
        );
        return jsonResponse({
          id: 'family-copy-meta-1',
          name: 'project.json',
          mimeType: 'application/json',
        });
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const importerClient = new DriveClient('bogdan-token');
    const mirrorRes = await mirrorImportedBookFromSource(importerClient, importedBook, {
      currentUserEmail: 'bogdan@example.com',
    });

    expect(mirrorRes.updated).toBe(true);
    expect(mirrorRes.copiedChapters).toBe(1);
    expect(mirrorRes.removedChapters).toBe(1);
    expect(mirrorRes.sourceUnavailable).toBe(false);
    expect(copiedSourceIds).toEqual(['src-audio-2']);
    expect(trashedIds).toEqual(['family-audio-1']);

    const afterRecs = await listProjectRecordings(importedBook.id);
    expect(afterRecs).toHaveLength(1);
    expect(afterRecs[0].name).toBe('The Ember Bridge');
    expect(afterRecs[0].sourceRecordingId).toBe('src-rec-2');

    const afterBook = await getProject(importedBook.id);
    expect(afterBook?.deletedRecordingIds).toContain('local-copy-rec-1');
    expect(afterBook?.description).toBe('Updated with Chapter 2');

    // 3. Upstream source is revoked (404) -> copy stays 100% intact and marks sourceUnavailable!
    sourceRevoked = true;
    const revokedRes = await mirrorImportedBookFromSource(importerClient, afterBook!, {
      currentUserEmail: 'bogdan@example.com',
    });
    expect(revokedRes.sourceUnavailable).toBe(true);
    expect(revokedRes.updated).toBe(false);

    const preservedBook = await getProject(importedBook.id);
    expect(preservedBook?.importedFrom?.sourceUnavailable).toBe(true);
    const preservedRecs = await listProjectRecordings(importedBook.id);
    expect(preservedRecs).toHaveLength(1);
    expect(preservedRecs[0].name).toBe('The Ember Bridge');
  });

  it('skips pushing unshared personal books during shared library sync and copies/uploads them into the shared root only when explicitly shared', async () => {
    // 1. Existing Drive-synced personal book (like "Mica sirenă" in "Own StoryTape Audiobooks")
    const personalSyncedBook: BookProject = {
      id: 'book-personal-synced',
      title: 'Mica sirenă',
      author: 'H. C. Andersen',
      narrator: 'Mom',
      dedicatedTo: '',
      description: 'Recorded before joining shared library',
      language: 'Romanian',
      tags: [],
      coverColor: '#3D6352',
      hasCover: true,
      coverMimeType: 'image/jpeg',
      coverUpdatedAt: 1000,
      driveFolderId: 'personal-book-folder-1',
      driveMetadataFileId: 'personal-meta-1',
      driveCoverFileId: 'personal-cover-1',
      isShared: false,
      accessRole: 'owner',
      syncStatus: 'synced',
      createdAt: 1000,
      updatedAt: 1000,
    };
    const personalSyncedRec: Recording = {
      id: 'rec-personal-1',
      projectId: personalSyncedBook.id,
      name: 'Chapter 1',
      notes: '',
      recordedBy: 'Mom',
      orderIndex: 0,
      durationMs: 4000,
      mimeType: 'audio/mp4',
      extension: 'm4a',
      sampleRate: 44100,
      channels: 1,
      fileSizeBytes: 128,
      peaks: [0.4],
      driveFileId: 'personal-audio-1',
      driveFileName: '01 - Chapter 1.m4a',
      syncStatus: 'synced',
      createdAt: 1000,
      updatedAt: 1000,
    };

    // 2. Local-only personal book (never synced to Drive before)
    const personalLocalBook: BookProject = {
      id: 'book-personal-local',
      title: 'Bedtime Rhymes',
      author: '',
      narrator: 'Mom',
      dedicatedTo: '',
      description: '',
      language: '',
      tags: [],
      coverColor: '#9E4736',
      hasCover: false,
      isShared: false,
      accessRole: 'owner',
      syncStatus: 'local_only',
      createdAt: 1100,
      updatedAt: 1100,
    };
    const personalLocalRec: Recording = {
      id: 'rec-local-1',
      projectId: personalLocalBook.id,
      name: 'Lullaby',
      notes: '',
      recordedBy: 'Mom',
      orderIndex: 0,
      durationMs: 2500,
      mimeType: 'audio/mp4',
      extension: 'm4a',
      sampleRate: 44100,
      channels: 1,
      fileSizeBytes: 12,
      peaks: [0.2],
      driveFileName: '01 - Lullaby.m4a',
      syncStatus: 'local_only',
      createdAt: 1100,
      updatedAt: 1100,
    };

    await putProject(personalSyncedBook);
    await putProjectCover(
      personalSyncedBook.id,
      new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' }),
    );
    await putRecording(
      personalSyncedRec,
      new Blob([new Uint8Array([4, 5, 6])], { type: 'audio/mp4' }),
    );

    await putProject(personalLocalBook);
    await putRecording(
      personalLocalRec,
      new Blob([new Uint8Array([7, 8, 9])], { type: 'audio/mp4' }),
    );

    expect(isUnsharedPersonalBook(personalSyncedBook)).toBe(true);
    expect(isUnsharedPersonalBook(personalLocalBook)).toBe(true);

    const createdFolders: Array<{ id: string; name: string; parents?: string[] }> = [];
    const copiedFiles: Array<{ srcId: string; name: string; parents?: string[] }> = [];
    const uploadedBinaries: Array<{ name: string; parents?: string[] }> = [];
    const uploadedManifests: Array<{ parentId?: string; manifest: DriveProjectMetadataFile }> = [];
    let folderCounter = 0;
    let uploadCounter = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();

      // Verify shared root folder
      if (url.includes('/drive/v3/files/shared-root-family?fields=') && method === 'GET') {
        return jsonResponse({
          id: 'shared-root-family',
          name: 'StoryTape Audiobooks',
          mimeType: 'application/vnd.google-apps.folder',
          parents: ['other-root'],
          ownedByMe: false,
          shared: true,
          capabilities: { canEdit: true, canAddChildren: true, canShare: true },
        });
      }

      // Verify existing personal book folder -> lives inside personal root, NOT shared root
      if (url.includes('/drive/v3/files/personal-book-folder-1?fields=') && method === 'GET') {
        return jsonResponse({
          id: 'personal-book-folder-1',
          name: 'Mica sirenă',
          mimeType: 'application/vnd.google-apps.folder',
          parents: ['personal-own-root'],
          ownedByMe: true,
          shared: false,
          capabilities: { canEdit: true, canAddChildren: true, canShare: true },
        });
      }

      // List children of shared root or findFolderByName -> empty initially
      if (url.includes('/drive/v3/files?q=') && method === 'GET') {
        return jsonResponse({ files: [] });
      }

      // Create book subfolder inside shared-root-family
      if (url.includes('/drive/v3/files?fields=') && method === 'POST') {
        folderCounter += 1;
        const body = JSON.parse(String(init?.body || '{}')) as {
          name: string;
          parents?: string[];
        };
        const created = {
          id: `shared-book-sub-${folderCounter}`,
          name: body.name,
          mimeType: 'application/vnd.google-apps.folder',
          parents: body.parents,
          ownedByMe: true,
          shared: true,
          capabilities: { canEdit: true, canAddChildren: true, canShare: true },
        };
        createdFolders.push(created);
        return jsonResponse(created);
      }

      // Server-side files.copy for already-synced personal cover/audio
      const copyMatch = url.match(/\/drive\/v3\/files\/([^/?]+)\/copy/);
      if (copyMatch && method === 'POST') {
        const srcId = decodeURIComponent(copyMatch[1]);
        const body = JSON.parse(String(init?.body || '{}')) as {
          name: string;
          parents?: string[];
        };
        copiedFiles.push({ srcId, name: body.name, parents: body.parents });
        return jsonResponse({
          id: `copied-${srcId}`,
          name: body.name,
          mimeType: srcId.includes('cover') ? 'image/jpeg' : 'audio/mp4',
        });
      }

      // Resumable upload init for local-only recording
      if (url.includes('uploadType=resumable') && method === 'POST') {
        uploadCounter += 1;
        const body = JSON.parse(String(init?.body || '{}')) as {
          name: string;
          parents?: string[];
        };
        uploadedBinaries.push({ name: body.name, parents: body.parents });
        return new Response(null, {
          status: 200,
          headers: {
            Location: `https://upload.example.test/session/${uploadCounter}`,
          },
        });
      }
      if (url.startsWith('https://upload.example.test/session/') && method === 'PUT') {
        const idx = url.split('/').pop();
        return jsonResponse({
          id: `uploaded-bin-${idx}`,
          name: '01 - Lullaby.m4a',
          mimeType: 'audio/mp4',
        });
      }

      // Multipart JSON project.json upload (POST = fresh file in shared subfolder)
      if (url.includes('uploadType=multipart') && method === 'POST') {
        const raw = String(init?.body || '');
        const boundary = raw.split('\r\n')[0].trim();
        const parts = raw
          .split(boundary)
          .map((p) => p.trim())
          .filter((p) => p && p !== '--');
        const metaPart = parts[0].slice(parts[0].indexOf('\r\n\r\n') + 4);
        const metaObj = JSON.parse(metaPart) as { parents?: string[] };
        const manifest = extractMultipartJsonPayload<DriveProjectMetadataFile>(raw);
        uploadedManifests.push({
          parentId: metaObj.parents?.[0],
          manifest,
        });
        return jsonResponse({
          id: `shared-meta-${uploadedManifests.length}`,
          name: 'project.json',
          mimeType: 'application/json',
        });
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const sharedSettings = {
      ...getDefaultSettings(),
      driveLibraryMode: 'shared' as const,
      driveRootFolderId: 'shared-root-family',
      driveSharedFolderName: 'StoryTape Audiobooks',
      driveAccessRole: 'writer' as const,
    };

    const client = new DriveClient('mom-token');

    // Step A: Routine syncAllWithDrive MUST NOT silently upload unshared personal books
    const syncRes = await syncAllWithDrive(sharedSettings, undefined, client);
    expect(syncRes.errors).toEqual([]);
    expect(syncRes.pushedProjects).toBe(0);
    expect(createdFolders).toHaveLength(0);
    expect(copiedFiles).toHaveLength(0);
    expect(uploadedBinaries).toHaveLength(0);

    // Step B: User explicitly chooses to share both existing personal books into the shared library
    const shareRes = await shareLocalBooksIntoSharedLibrary(
      [personalSyncedBook.id, personalLocalBook.id],
      sharedSettings,
      { clientOverride: client },
    );

    expect(shareRes.errors).toEqual([]);
    expect(shareRes.sharedProjects).toBe(2);
    expect(shareRes.sharedRecordings).toBe(2);

    // Both subfolders created directly inside shared-root-family
    expect(createdFolders).toEqual([
      expect.objectContaining({
        id: 'shared-book-sub-1',
        name: 'Mica sirenă',
        parents: ['shared-root-family'],
      }),
      expect.objectContaining({
        id: 'shared-book-sub-2',
        name: 'Bedtime Rhymes',
        parents: ['shared-root-family'],
      }),
    ]);

    // Previously Drive-synced book's cover + chapter copied server-side into shared subfolder
    expect(copiedFiles).toEqual([
      {
        srcId: 'personal-cover-1',
        name: 'cover.jpg',
        parents: ['shared-book-sub-1'],
      },
      {
        srcId: 'personal-audio-1',
        name: '01 - Chapter 1.m4a',
        parents: ['shared-book-sub-1'],
      },
    ]);

    // Local-only book's chapter uploaded directly into its shared subfolder
    expect(uploadedBinaries).toEqual([
      {
        name: '01 - Lullaby.m4a',
        parents: ['shared-book-sub-2'],
      },
    ]);

    // Both local BookProjects are now marked isShared: true and point to the new shared subfolders
    const updatedSynced = await getProject(personalSyncedBook.id);
    expect(updatedSynced).toMatchObject({
      driveFolderId: 'shared-book-sub-1',
      driveMetadataFileId: 'shared-meta-1',
      driveCoverFileId: 'copied-personal-cover-1',
      isShared: true,
      accessRole: 'writer',
      syncStatus: 'synced',
    });
    expect(isUnsharedPersonalBook(updatedSynced!)).toBe(false);

    const updatedLocal = await getProject(personalLocalBook.id);
    expect(updatedLocal).toMatchObject({
      driveFolderId: 'shared-book-sub-2',
      driveMetadataFileId: 'shared-meta-2',
      isShared: true,
      accessRole: 'writer',
      syncStatus: 'synced',
    });
    expect(isUnsharedPersonalBook(updatedLocal!)).toBe(false);

    const updatedSyncedRec = await getRecording(personalSyncedRec.id);
    expect(updatedSyncedRec?.driveFileId).toBe('copied-personal-audio-1');
    const updatedLocalRec = await getRecording(personalLocalRec.id);
    expect(updatedLocalRec?.driveFileId).toBe('uploaded-bin-1');
  });

  it('rescans a book Drive folder to discover dropped audio files, remove deleted cloud_only orphans, pick up cover, update project.json, and hydrate metadata on download', async () => {
    const book: BookProject = {
      id: 'book-rescan-1',
      title: 'Rescan Tales',
      author: 'Storyteller',
      narrator: '',
      dedicatedTo: '',
      description: '',
      language: '',
      tags: [],
      coverColor: '#3D6352',
      hasCover: false,
      driveFolderId: 'rescan-folder-1',
      driveMetadataFileId: 'rescan-meta-1',
      accessRole: 'owner',
      syncStatus: 'synced',
      createdAt: 1000,
      updatedAt: 2000,
    };

    const existingSynced: Recording = {
      id: 'rec-existing-1',
      projectId: book.id,
      name: 'Intro',
      notes: '',
      orderIndex: 0,
      durationMs: 5000,
      mimeType: 'audio/mp4',
      extension: 'm4a',
      sampleRate: 48000,
      channels: 1,
      fileSizeBytes: 500,
      peaks: [0.3],
      driveFileId: 'drive-existing-1',
      driveFileName: '01 - Intro.m4a',
      syncStatus: 'synced',
      createdAt: 1000,
      updatedAt: 1000,
    };

    const deletedCloudOrphan: Recording = {
      id: 'rec-orphan-1',
      projectId: book.id,
      name: 'Removed In Drive',
      notes: '',
      orderIndex: 1,
      durationMs: 3000,
      mimeType: 'audio/mpeg',
      extension: 'mp3',
      sampleRate: 44100,
      channels: 1,
      fileSizeBytes: 300,
      peaks: [],
      driveFileId: 'drive-deleted-gone',
      driveFileName: '02 - Removed In Drive.mp3',
      syncStatus: 'cloud_only',
      createdAt: 1100,
      updatedAt: 1100,
    };

    await putProject(book);
    await putRecording(existingSynced, new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/mp4' }));
    await putRecording(deletedCloudOrphan);

    const existingMeta: DriveProjectMetadataFile = {
      schemaVersion: 1,
      id: book.id,
      title: book.title,
      author: book.author,
      narrator: '',
      dedicatedTo: '',
      description: '',
      language: '',
      tags: [],
      coverColor: book.coverColor,
      createdAt: 1000,
      updatedAt: 2000,
      recordings: [
        {
          id: existingSynced.id,
          name: existingSynced.name,
          notes: '',
          orderIndex: 0,
          durationMs: 5000,
          mimeType: 'audio/mp4',
          extension: 'm4a',
          sampleRate: 48000,
          channels: 1,
          fileSizeBytes: 500,
          peaks: [0.3],
          driveFileId: 'drive-existing-1',
          driveFileName: '01 - Intro.m4a',
          createdAt: 1000,
          updatedAt: 1000,
        },
        {
          id: deletedCloudOrphan.id,
          name: deletedCloudOrphan.name,
          notes: '',
          orderIndex: 1,
          durationMs: 3000,
          mimeType: 'audio/mpeg',
          extension: 'mp3',
          sampleRate: 44100,
          channels: 1,
          fileSizeBytes: 300,
          peaks: [],
          driveFileId: 'drive-deleted-gone',
          driveFileName: '02 - Removed In Drive.mp3',
          createdAt: 1100,
          updatedAt: 1100,
        },
      ],
    };

    const pcm = new Float32Array(8000);
    for (let i = 0; i < pcm.length; i += 1) {
      pcm[i] = Math.sin((2 * Math.PI * 220 * i) / 8000) * 0.5;
    }
    const droppedWavBlob = encodeWav([pcm], 8000, 16);
    const droppedWavBytes = new Uint8Array(await blobToArrayBuffer(droppedWavBlob));

    let pushedManifest: DriveProjectMetadataFile | null = null;
    let resumableUploadCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();

      if (url.includes('/drive/v3/files/rescan-root?fields=') && method === 'GET') {
        return jsonResponse({
          id: 'rescan-root',
          name: 'StoryTape Audiobooks',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('/drive/v3/files/rescan-folder-1?fields=') && method === 'GET') {
        return jsonResponse({
          id: 'rescan-folder-1',
          name: 'Rescan Tales',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('rescan-folder-1') && url.includes('in+parents') && method === 'GET') {
        return jsonResponse({
          files: [
            { id: 'rescan-meta-1', name: 'project.json', mimeType: 'application/json' },
            { id: 'drive-cover-new', name: 'cover.jpg', mimeType: 'image/jpeg' },
            { id: 'drive-existing-1', name: '01 - Intro.m4a', mimeType: 'audio/mp4', size: '500' },
            { id: 'drive-dropped-10', name: 'Chapter 10 - Finale.mp3', mimeType: 'audio/mpeg', size: '48000' },
            { id: 'drive-dropped-2', name: '02 - Forest_Walk.wav', mimeType: 'audio/wav', size: String(droppedWavBytes.byteLength) },
            { id: 'drive-ignored-txt', name: 'script.txt', mimeType: 'text/plain', size: '42' },
          ],
        });
      }
      if (url.includes('/files/rescan-meta-1?alt=media') && method === 'GET') {
        return jsonResponse(existingMeta);
      }
      if (url.includes('/files/drive-cover-new?alt=media') && method === 'GET') {
        return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
          status: 200,
          headers: { 'Content-Type': 'image/jpeg' },
        });
      }
      if (url.includes('/files/drive-dropped-2?alt=media') && method === 'GET') {
        return new Response(droppedWavBytes, {
          status: 200,
          headers: { 'Content-Type': 'audio/wav' },
        });
      }
      if (url.includes('uploadType=resumable')) {
        resumableUploadCalls += 1;
        return jsonResponse({ id: 'unexpected' });
      }
      if (url.includes('uploadType=multipart')) {
        pushedManifest = extractMultipartJsonPayload<DriveProjectMetadataFile>(
          String(init?.body || ''),
        );
        return jsonResponse({
          id: 'rescan-meta-1',
          name: 'project.json',
          mimeType: 'application/json',
        });
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const client = new DriveClient('test-token');
    const settings = {
      ...getDefaultSettings(),
      driveRootFolderId: 'rescan-root',
      defaultNarrator: 'Dad',
    };

    const res = await rescanBookDriveFolder(book.id, settings, undefined, client);
    expect(res).toEqual({
      rootFolderId: 'rescan-root',
      folderFound: true,
      addedChapters: 2,
      removedOrphans: 1,
      updatedCover: true,
    });
    expect(resumableUploadCalls).toBe(0);

    // Deleted cloud_only orphan was removed and tombstoned; dropped audio naturally sorted
    const recs = await listProjectRecordings(book.id);
    expect(recs.map((r) => r.name)).toEqual([
      'Intro',
      'Forest Walk',
      'Chapter 10 - Finale',
    ]);
    expect(recs.map((r) => r.orderIndex)).toEqual([0, 1, 2]);
    expect(recs[1]).toMatchObject({
      extension: 'wav',
      mimeType: 'audio/wav',
      driveFileId: 'drive-dropped-2',
      driveFileName: '02 - Forest_Walk.wav',
      syncStatus: 'cloud_only',
      recordedBy: 'Dad',
    });
    expect(recs[2]).toMatchObject({
      extension: 'mp3',
      mimeType: 'audio/mpeg',
      driveFileId: 'drive-dropped-10',
      driveFileName: 'Chapter 10 - Finale.mp3',
      syncStatus: 'cloud_only',
      fileSizeBytes: 48000,
    });

    // Cover was discovered and cached locally; project.json updated with all 3 chapters
    expect(await getProjectCover(book.id)).toBeTruthy();
    expect(pushedManifest).not.toBeNull();
    expect(pushedManifest!.recordings.map((r) => r.name)).toEqual([
      'Intro',
      'Forest Walk',
      'Chapter 10 - Finale',
    ]);
    expect(pushedManifest!.deletedRecordingIds).toContain('rec-orphan-1');

    // Playing/downloading the Drive-discovered WAV chapter hydrates exact duration, sample rate, bit depth, and peaks
    const downloadedBlob = await downloadCloudRecording(recs[1].id, client);
    expect(downloadedBlob.size).toBe(droppedWavBlob.size);
    const hydratedRec = await getRecording(recs[1].id);
    expect(hydratedRec?.syncStatus).toBe('synced');
    expect(hydratedRec?.durationMs).toBe(1000);
    expect(hydratedRec?.sampleRate).toBe(8000);
    expect(hydratedRec?.bitDepth).toBe(16);
    expect((hydratedRec?.peaks.length ?? 0)).toBeGreaterThan(0);
  });

  it('skips rescanBookDriveFolder on read-only Listener books without issuing Drive writes', async () => {
    const roBook: BookProject = {
      id: 'book-rescan-ro',
      title: 'Listener Book',
      author: '',
      narrator: '',
      dedicatedTo: '',
      description: '',
      language: '',
      tags: [],
      coverColor: '#3D6352',
      hasCover: false,
      driveFolderId: 'ro-rescan-folder',
      isShared: true,
      accessRole: 'reader',
      syncStatus: 'synced',
      createdAt: 1000,
      updatedAt: 1000,
    };
    await putProject(roBook);

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const client = new DriveClient('test-token');
    const res = await rescanBookDriveFolder(
      roBook.id,
      getDefaultSettings(),
      undefined,
      client,
    );
    expect(res.skippedReadOnly).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('resolves embedded MP4 metadata via HTTP Range, inserts at 1-based track slot, and deduplicates by md5Checksum and title+size during rescanBookDriveFolder', async () => {
    const encodeAscii = (s: string): Uint8Array => {
      const out = new Uint8Array(s.length);
      for (let i = 0; i < s.length; i += 1) out[i] = s.charCodeAt(i) & 0xff;
      return out;
    };
    const concatBytes = (parts: Uint8Array[]): Uint8Array => {
      const total = parts.reduce((sum, p) => sum + p.length, 0);
      const out = new Uint8Array(total);
      let off = 0;
      for (const p of parts) {
        out.set(p, off);
        off += p.length;
      }
      return out;
    };
    const makeBox = (type: string, payload: Uint8Array): Uint8Array => {
      const buf = new Uint8Array(8 + payload.length);
      new DataView(buf.buffer).setUint32(0, buf.length, false);
      buf.set(encodeAscii(type), 4);
      buf.set(payload, 8);
      return buf;
    };
    const makeDataAtom = (text: string): Uint8Array => {
      const textBytes = new TextEncoder().encode(text);
      const payload = new Uint8Array(8 + textBytes.length);
      new DataView(payload.buffer).setUint32(0, 1, false);
      payload.set(textBytes, 8);
      return makeBox('data', payload);
    };
    const buildM4a = (opts: {
      title: string;
      comment: string;
      artist: string;
      mdatBytes: number;
    }): Uint8Array => {
      const ftyp = makeBox('ftyp', encodeAscii('mp42\x00\x00\x00\x00isommp42'));
      const mdat = makeBox('mdat', new Uint8Array(opts.mdatBytes));
      const ilst = makeBox(
        'ilst',
        concatBytes([
          makeBox('\xA9ART', makeDataAtom(opts.artist)),
          makeBox('\xA9nam', makeDataAtom(opts.title)),
          makeBox('\xA9cmt', makeDataAtom(opts.comment)),
        ]),
      );
      const meta = makeBox(
        'meta',
        concatBytes([new Uint8Array(4), makeBox('hdlr', new Uint8Array(26)), ilst]),
      );
      const moov = makeBox(
        'moov',
        concatBytes([
          makeBox('mvhd', new Uint8Array(100)),
          makeBox('trak', new Uint8Array(256)),
          makeBox('udta', meta),
        ]),
      );
      return concatBytes([ftyp, mdat, moov]);
    };

    const ch2Bytes = buildM4a({
      title: '2026-11-15 15.30.08',
      comment: '2. domnul wormud cel mai grozav vânzător de mașini',
      artist: 'Bogdan',
      mdatBytes: 64 * 1024,
    });
    const ch3Bytes = buildM4a({
      title: '2026-11-15 21.34.10',
      comment: '3. pălăria și lipiciul',
      artist: 'Bogdan',
      mdatBytes: 256 * 1024,
    });

    const book: BookProject = {
      id: 'book-matilda-rescan',
      title: 'Matilda',
      author: 'Roald Dahl',
      narrator: '',
      dedicatedTo: '',
      description: '',
      language: 'Romanian',
      tags: [],
      coverColor: '#3D6352',
      hasCover: false,
      driveFolderId: 'matilda-folder',
      driveMetadataFileId: 'matilda-meta',
      accessRole: 'owner',
      syncStatus: 'synced',
      createdAt: 1000,
      updatedAt: 2000,
    };

    const rec1: Recording = {
      id: 'rec-m-1',
      projectId: book.id,
      name: 'Cititoarea',
      notes: '',
      recordedBy: 'Bogdan',
      orderIndex: 0,
      durationMs: 12000,
      mimeType: 'audio/mp4',
      extension: 'm4a',
      sampleRate: 44100,
      channels: 1,
      fileSizeBytes: 50000,
      peaks: [0.3],
      driveFileId: 'drive-ch1',
      driveFileName: '01 - Cititoarea.m4a',
      syncStatus: 'synced',
      createdAt: 1000,
      updatedAt: 1000,
    };
    const rec2: Recording = {
      id: 'rec-m-2',
      projectId: book.id,
      name: 'Domnul wormud cel mai grozav vânzător de mașini',
      notes: '',
      recordedBy: 'Bogdan',
      orderIndex: 1,
      durationMs: 10000,
      mimeType: 'audio/mp4',
      extension: 'm4a',
      sampleRate: 44100,
      channels: 1,
      fileSizeBytes: ch2Bytes.byteLength,
      peaks: [0.4],
      driveFileId: 'drive-ch2-ui',
      driveFileName: '02 - Domnul wormud cel mai grozav vânzător de mașini.m4a',
      syncStatus: 'synced',
      createdAt: 1100,
      updatedAt: 1100,
    };
    const recLav: Recording = {
      id: 'rec-m-lav',
      projectId: book.id,
      name: 'Lavender',
      notes: '',
      recordedBy: 'Bogdan',
      orderIndex: 2,
      durationMs: 8000,
      mimeType: 'audio/mp4',
      extension: 'm4a',
      sampleRate: 44100,
      channels: 1,
      fileSizeBytes: 30000,
      peaks: [0.2],
      driveFileId: 'drive-lav',
      driveFileName: '03 - Lavender.m4a',
      syncStatus: 'synced',
      createdAt: 1200,
      updatedAt: 1200,
    };

    await putProject(book);
    await putRecording(rec1, new Blob([new Uint8Array([1])], { type: 'audio/mp4' }));
    await putRecording(rec2, new Blob([ch2Bytes.buffer as ArrayBuffer], { type: 'audio/mp4' }));
    await putRecording(recLav, new Blob([new Uint8Array([3])], { type: 'audio/mp4' }));

    const manifest: DriveProjectMetadataFile = {
      schemaVersion: 1,
      id: book.id,
      title: book.title,
      author: book.author,
      narrator: '',
      dedicatedTo: '',
      description: '',
      language: 'Romanian',
      tags: [],
      coverColor: book.coverColor,
      createdAt: 1000,
      updatedAt: 2000,
      recordings: [rec1, rec2, recLav].map((r) => ({
        id: r.id,
        name: r.name,
        notes: r.notes,
        recordedBy: r.recordedBy,
        orderIndex: r.orderIndex,
        durationMs: r.durationMs,
        mimeType: r.mimeType,
        extension: r.extension,
        sampleRate: r.sampleRate,
        channels: r.channels,
        fileSizeBytes: r.fileSizeBytes,
        peaks: r.peaks,
        driveFileId: r.driveFileId,
        driveFileName: r.driveFileName!,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      })),
    };

    const rangeRequestsByFile = new Map<string, number>();
    let pushedManifest: DriveProjectMetadataFile | null = null;

    const serveRange = (
      fileId: string,
      bytes: Uint8Array,
      headers: HeadersInit | undefined,
    ): Response => {
      rangeRequestsByFile.set(
        fileId,
        (rangeRequestsByFile.get(fileId) ?? 0) + 1,
      );
      const rangeHeader =
        headers instanceof Headers
          ? headers.get('Range')
          : Array.isArray(headers)
            ? headers.find(([k]) => k.toLowerCase() === 'range')?.[1]
            : (headers as Record<string, string> | undefined)?.Range;
      const m = rangeHeader?.match(/bytes=(\d+)-(\d+)/);
      if (m) {
        const start = Number(m[1]);
        const end = Math.min(bytes.byteLength - 1, Number(m[2]));
        const slice = bytes.slice(start, end + 1);
        return new Response(slice.buffer as ArrayBuffer, {
          status: 206,
          headers: {
            'Content-Type': 'audio/mp4',
            'Content-Range': `bytes ${start}-${end}/${bytes.byteLength}`,
          },
        });
      }
      return new Response(bytes.buffer as ArrayBuffer, { status: 200 });
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();

      if (url.includes('/drive/v3/files/rescan-root?fields=')) {
        return jsonResponse({
          id: 'rescan-root',
          name: 'StoryTape Audiobooks',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('/drive/v3/files/matilda-folder?fields=')) {
        return jsonResponse({
          id: 'matilda-folder',
          name: 'Matilda',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('matilda-folder') && url.includes('in+parents')) {
        return jsonResponse({
          files: [
            { id: 'matilda-meta', name: 'project.json', mimeType: 'application/json' },
            { id: 'drive-ch1', name: '01 - Cititoarea.m4a', mimeType: 'audio/mp4', size: '50000', md5Checksum: 'md5-ch1' },
            { id: 'drive-ch2-ui', name: '02 - Domnul wormud cel mai grozav vânzător de mașini.m4a', mimeType: 'audio/mp4', size: String(ch2Bytes.byteLength), md5Checksum: 'md5-ch2' },
            { id: 'drive-lav', name: '03 - Lavender.m4a', mimeType: 'audio/mp4', size: '30000', md5Checksum: 'md5-lav' },
            // Exact MD5 duplicate dropped under raw Android timestamp filename:
            { id: 'drive-ch2-raw-md5', name: '2026-11-15 15.30.08.m4a', mimeType: 'audio/mp4', size: String(ch2Bytes.byteLength), md5Checksum: 'md5-ch2' },
            // Duplicate WITHOUT md5Checksum (must still be deduplicated by resolved title + byte size):
            { id: 'drive-ch2-raw-nomd5', name: '2026-11-15 15.30.09.m4a', mimeType: 'audio/mp4', size: String(ch2Bytes.byteLength) },
            // Genuine new chapter #3 dropped under raw timestamp filename:
            { id: 'drive-ch3-raw', name: '2026-11-15 21.34.10.m4a', mimeType: 'audio/mp4', size: String(ch3Bytes.byteLength), md5Checksum: 'md5-ch3' },
          ],
        });
      }
      if (url.includes('/files/matilda-meta?alt=media')) {
        return jsonResponse(manifest);
      }
      if (url.includes('/files/drive-ch2-raw-nomd5?alt=media')) {
        return serveRange('drive-ch2-raw-nomd5', ch2Bytes, init?.headers);
      }
      if (url.includes('/files/drive-ch3-raw?alt=media')) {
        return serveRange('drive-ch3-raw', ch3Bytes, init?.headers);
      }
      if (url.includes('uploadType=multipart')) {
        pushedManifest = extractMultipartJsonPayload<DriveProjectMetadataFile>(
          String(init?.body || ''),
        );
        return jsonResponse({
          id: 'matilda-meta',
          name: 'project.json',
          mimeType: 'application/json',
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const client = new DriveClient('test-token');
    const settings = {
      ...getDefaultSettings(),
      driveRootFolderId: 'rescan-root',
    };

    const res = await rescanBookDriveFolder(book.id, settings, undefined, client);
    expect(res.addedChapters).toBe(1);
    expect(res.removedOrphans).toBe(0);

    // MD5 duplicate was skipped with ZERO Range requests!
    expect(rangeRequestsByFile.get('drive-ch2-raw-md5')).toBeUndefined();
    // New 256 KB chapter was inspected in <= 2 tiny Range requests!
    expect(rangeRequestsByFile.get('drive-ch3-raw') ?? 99).toBeLessThanOrEqual(2);

    // Chapter #3 resolved from embedded comment and inserted at slot #3 (before Lavender)!
    const recs = await listProjectRecordings(book.id);
    expect(recs.map((r) => r.name)).toEqual([
      'Cititoarea',
      'Domnul wormud cel mai grozav vânzător de mașini',
      'Pălăria și lipiciul',
      'Lavender',
    ]);
    expect(recs.map((r) => r.orderIndex)).toEqual([0, 1, 2, 3]);
    expect(recs[2].recordedBy).toBe('Bogdan');
    expect(recs[2].driveFileId).toBe('drive-ch3-raw');
    expect(pushedManifest).not.toBeNull();
    expect(
      (pushedManifest as DriveProjectMetadataFile | null)?.recordings.map(
        (r) => r.name,
      ),
    ).toEqual([
      'Cititoarea',
      'Domnul wormud cel mai grozav vânzător de mașini',
      'Pălăria și lipiciul',
      'Lavender',
    ]);
  });

  it('self-heals already-rescanned cloud_only duplicate and generic-named chapters idempotently on Rescan', async () => {
    const encodeAscii = (s: string): Uint8Array => {
      const out = new Uint8Array(s.length);
      for (let i = 0; i < s.length; i += 1) out[i] = s.charCodeAt(i) & 0xff;
      return out;
    };
    const concatBytes = (parts: Uint8Array[]): Uint8Array => {
      const total = parts.reduce((sum, p) => sum + p.length, 0);
      const out = new Uint8Array(total);
      let off = 0;
      for (const p of parts) {
        out.set(p, off);
        off += p.length;
      }
      return out;
    };
    const makeBox = (type: string, payload: Uint8Array): Uint8Array => {
      const buf = new Uint8Array(8 + payload.length);
      new DataView(buf.buffer).setUint32(0, buf.length, false);
      buf.set(encodeAscii(type), 4);
      buf.set(payload, 8);
      return buf;
    };
    const makeDataAtom = (text: string): Uint8Array => {
      const textBytes = new TextEncoder().encode(text);
      const payload = new Uint8Array(8 + textBytes.length);
      new DataView(payload.buffer).setUint32(0, 1, false);
      payload.set(textBytes, 8);
      return makeBox('data', payload);
    };
    const buildM4a = (comment: string, title: string, artist: string): Uint8Array => {
      const ftyp = makeBox('ftyp', encodeAscii('mp42\x00\x00\x00\x00isommp42'));
      const mdat = makeBox('mdat', new Uint8Array(128 * 1024));
      const ilst = makeBox(
        'ilst',
        concatBytes([
          makeBox('\xA9ART', makeDataAtom(artist)),
          makeBox('\xA9nam', makeDataAtom(title)),
          makeBox('\xA9cmt', makeDataAtom(comment)),
        ]),
      );
      const meta = makeBox(
        'meta',
        concatBytes([new Uint8Array(4), makeBox('hdlr', new Uint8Array(26)), ilst]),
      );
      const moov = makeBox(
        'moov',
        concatBytes([
          makeBox('mvhd', new Uint8Array(100)),
          makeBox('udta', meta),
        ]),
      );
      return concatBytes([ftyp, mdat, moov]);
    };

    const ch3Bytes = buildM4a(
      '3. pălăria și lipiciul',
      '2026-11-15 21.34.10',
      'Bogdan',
    );

    const book: BookProject = {
      id: 'book-matilda-heal',
      title: 'Matilda',
      author: 'Roald Dahl',
      narrator: '',
      dedicatedTo: '',
      description: '',
      language: 'Romanian',
      tags: [],
      coverColor: '#3D6352',
      hasCover: false,
      driveFolderId: 'matilda-heal-folder',
      driveMetadataFileId: 'matilda-heal-meta',
      accessRole: 'owner',
      syncStatus: 'synced',
      createdAt: 1000,
      updatedAt: 2000,
    };

    const initialRecs: Recording[] = [
      {
        id: 'rec-h-1',
        projectId: book.id,
        name: 'Cititoarea',
        notes: '',
        recordedBy: 'Bogdan',
        orderIndex: 0,
        durationMs: 12000,
        mimeType: 'audio/mp4',
        extension: 'm4a',
        sampleRate: 44100,
        channels: 1,
        fileSizeBytes: 50000,
        peaks: [0.3],
        driveFileId: 'drive-h-ch1',
        driveFileName: '01 - Cititoarea.m4a',
        syncStatus: 'synced',
        createdAt: 1000,
        updatedAt: 1000,
      },
      {
        id: 'rec-h-2',
        projectId: book.id,
        name: 'Domnul wormud cel mai grozav vânzător de mașini',
        notes: '',
        recordedBy: 'Bogdan',
        orderIndex: 1,
        durationMs: 10000,
        mimeType: 'audio/mp4',
        extension: 'm4a',
        sampleRate: 44100,
        channels: 1,
        fileSizeBytes: 17479833,
        peaks: [0.4],
        driveFileId: 'drive-h-ch2-ui',
        driveFileName: '02 - Domnul wormud cel mai grozav vânzător de mașini.m4a',
        syncStatus: 'synced',
        createdAt: 1100,
        updatedAt: 1100,
      },
      {
        id: 'rec-h-lav',
        projectId: book.id,
        name: 'Lavender',
        notes: '',
        recordedBy: 'Bogdan',
        orderIndex: 2,
        durationMs: 8000,
        mimeType: 'audio/mp4',
        extension: 'm4a',
        sampleRate: 44100,
        channels: 1,
        fileSizeBytes: 30000,
        peaks: [0.2],
        driveFileId: 'drive-h-lav',
        driveFileName: '03 - Lavender.m4a',
        syncStatus: 'synced',
        createdAt: 1200,
        updatedAt: 1200,
      },
      // Already-rescanned cloud_only duplicate of Chapter 2:
      {
        id: 'rec-h-dup',
        projectId: book.id,
        name: '2026-11-15 15.30.08',
        notes: '',
        recordedBy: 'Bogdan',
        orderIndex: 3,
        durationMs: 0,
        mimeType: 'audio/mp4',
        extension: 'm4a',
        sampleRate: 0,
        channels: 1,
        fileSizeBytes: 17479833,
        peaks: [],
        driveFileId: 'drive-h-ch2-raw',
        driveFileName: '2026-11-15 15.30.08.m4a',
        syncStatus: 'cloud_only',
        createdAt: 1300,
        updatedAt: 1300,
      },
      // Already-rescanned cloud_only generic-named Chapter 3 sitting at the end:
      {
        id: 'rec-h-ch3',
        projectId: book.id,
        name: '2026-11-15 21.34.10',
        notes: '',
        orderIndex: 4,
        durationMs: 0,
        mimeType: 'audio/mp4',
        extension: 'm4a',
        sampleRate: 0,
        channels: 1,
        fileSizeBytes: ch3Bytes.byteLength,
        peaks: [],
        driveFileId: 'drive-h-ch3-raw',
        driveFileName: '2026-11-15 21.34.10.m4a',
        syncStatus: 'cloud_only',
        createdAt: 1400,
        updatedAt: 1400,
      },
    ];

    await putProject(book);
    for (const r of initialRecs) {
      if (r.syncStatus === 'synced') {
        await putRecording(r, new Blob([new Uint8Array([1])], { type: 'audio/mp4' }));
      } else {
        await putRecording(r);
      }
    }

    let currentManifest: DriveProjectMetadataFile = {
      schemaVersion: 1,
      id: book.id,
      title: book.title,
      author: book.author,
      narrator: '',
      dedicatedTo: '',
      description: '',
      language: 'Romanian',
      tags: [],
      coverColor: book.coverColor,
      createdAt: 1000,
      updatedAt: 2000,
      recordings: initialRecs.map((r) => ({
        id: r.id,
        name: r.name,
        notes: r.notes,
        recordedBy: r.recordedBy,
        orderIndex: r.orderIndex,
        durationMs: r.durationMs,
        mimeType: r.mimeType,
        extension: r.extension,
        sampleRate: r.sampleRate,
        channels: r.channels,
        fileSizeBytes: r.fileSizeBytes,
        peaks: r.peaks,
        driveFileId: r.driveFileId,
        driveFileName: r.driveFileName!,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      })),
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();

      if (url.includes('/drive/v3/files/rescan-root?fields=')) {
        return jsonResponse({
          id: 'rescan-root',
          name: 'StoryTape Audiobooks',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('/drive/v3/files/matilda-heal-folder?fields=')) {
        return jsonResponse({
          id: 'matilda-heal-folder',
          name: 'Matilda',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('matilda-heal-folder') && url.includes('in+parents')) {
        return jsonResponse({
          files: [
            { id: 'matilda-heal-meta', name: 'project.json', mimeType: 'application/json' },
            { id: 'drive-h-ch1', name: '01 - Cititoarea.m4a', mimeType: 'audio/mp4', size: '50000', md5Checksum: 'md5-h-1' },
            { id: 'drive-h-ch2-ui', name: '02 - Domnul wormud cel mai grozav vânzător de mașini.m4a', mimeType: 'audio/mp4', size: '17479833', md5Checksum: 'md5-h-2' },
            { id: 'drive-h-lav', name: '03 - Lavender.m4a', mimeType: 'audio/mp4', size: '30000', md5Checksum: 'md5-h-lav' },
            { id: 'drive-h-ch2-raw', name: '2026-11-15 15.30.08.m4a', mimeType: 'audio/mp4', size: '17479833', md5Checksum: 'md5-h-2' },
            { id: 'drive-h-ch3-raw', name: '2026-11-15 21.34.10.m4a', mimeType: 'audio/mp4', size: String(ch3Bytes.byteLength), md5Checksum: 'md5-h-3' },
          ],
        });
      }
      if (url.includes('/files/matilda-heal-meta?alt=media')) {
        return jsonResponse(currentManifest);
      }
      if (url.includes('/files/drive-h-ch3-raw?alt=media')) {
        const rangeHeader = (init?.headers as Record<string, string> | undefined)?.Range;
        const m = rangeHeader?.match(/bytes=(\d+)-(\d+)/);
        if (m) {
          const start = Number(m[1]);
          const end = Math.min(ch3Bytes.byteLength - 1, Number(m[2]));
          return new Response(
            ch3Bytes.slice(start, end + 1).buffer as ArrayBuffer,
            { status: 206 },
          );
        }
        return new Response(ch3Bytes.buffer as ArrayBuffer, { status: 200 });
      }
      if (url.includes('uploadType=multipart')) {
        currentManifest = extractMultipartJsonPayload<DriveProjectMetadataFile>(
          String(init?.body || ''),
        );
        return jsonResponse({
          id: 'matilda-heal-meta',
          name: 'project.json',
          mimeType: 'application/json',
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const client = new DriveClient('test-token');
    const settings = {
      ...getDefaultSettings(),
      driveRootFolderId: 'rescan-root',
    };

    const firstRes = await rescanBookDriveFolder(book.id, settings, undefined, client);
    expect(firstRes).toMatchObject({
      addedChapters: 0,
      removedOrphans: 0,
      removedDuplicates: 1,
      updatedMetadata: 1,
    });

    const healedRecs = await listProjectRecordings(book.id);
    expect(healedRecs.map((r) => r.name)).toEqual([
      'Cititoarea',
      'Domnul wormud cel mai grozav vânzător de mașini',
      'Pălăria și lipiciul',
      'Lavender',
    ]);
    expect(healedRecs.map((r) => r.orderIndex)).toEqual([0, 1, 2, 3]);
    expect(healedRecs[2].recordedBy).toBe('Bogdan');
    expect(currentManifest.deletedRecordingIds).toContain('rec-h-dup');

    // Second Rescan is completely idempotent and never resurrects the MD5 duplicate
    const secondRes = await rescanBookDriveFolder(book.id, settings, undefined, client);
    expect(secondRes).toEqual({
      rootFolderId: 'rescan-root',
      folderFound: true,
      addedChapters: 0,
      removedOrphans: 0,
      updatedCover: false,
    });
    expect((await listProjectRecordings(book.id)).map((r) => r.name)).toEqual([
      'Cititoarea',
      'Domnul wormud cel mai grozav vânzător de mașini',
      'Pălăria și lipiciul',
      'Lavender',
    ]);
  });

  it('never binds an unlinked book to a same-named Drive folder belonging to a different project.id (ADR-05 Invariant #6)', async () => {
    const newBook: BookProject = {
      id: 'book-wife-new',
      title: 'The Gruffalo',
      author: 'Julia Donaldson',
      narrator: '',
      dedicatedTo: '',
      description: '',
      language: 'English',
      tags: [],
      coverColor: '#9E4736',
      hasCover: false,
      syncStatus: 'pending_upload',
      createdAt: 2000,
      updatedAt: 2000,
    };
    await putProject(newBook);

    const husbandMeta: DriveProjectMetadataFile = {
      schemaVersion: 1,
      id: 'book-husband-existing',
      title: 'The Gruffalo',
      author: 'Julia Donaldson',
      narrator: '',
      dedicatedTo: '',
      description: '',
      language: 'English',
      tags: [],
      coverColor: '#3D6352',
      createdAt: 1000,
      updatedAt: 1000,
      recordings: [],
    };

    const createdFolders: Array<{ name: string; parents?: string[] }> = [];
    const uploadedManifestParents: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();

      if (url.includes('/drive/v3/files/root-1?fields=') && method === 'GET') {
        return jsonResponse({
          id: 'root-1',
          name: 'StoryTape Audiobooks',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('/drive/v3/files/folder-husband?fields=') && method === 'GET') {
        return jsonResponse({
          id: 'folder-husband',
          name: 'The Gruffalo',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('/drive/v3/files/folder-wife-distinct?fields=') && method === 'GET') {
        return jsonResponse({
          id: 'folder-wife-distinct',
          name: 'The Gruffalo',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      // Name lookup finds husband's existing folder
      if (url.includes('/drive/v3/files?q=') && url.includes('The%20Gruffalo')) {
        return jsonResponse({
          files: [
            {
              id: 'folder-husband',
              name: 'The Gruffalo',
              mimeType: 'application/vnd.google-apps.folder',
              ownedByMe: true,
            },
          ],
        });
      }
      // Root folder children
      if (url.includes('/drive/v3/files?q=') && url.includes('root-1')) {
        return jsonResponse({
          files: [
            {
              id: 'folder-husband',
              name: 'The Gruffalo',
              mimeType: 'application/vnd.google-apps.folder',
              ownedByMe: true,
            },
          ],
        });
      }
      // Husband folder children
      if (url.includes('/drive/v3/files?q=') && url.includes('folder-husband')) {
        return jsonResponse({
          files: [
            {
              id: 'meta-husband',
              name: 'project.json',
              mimeType: 'application/json',
            },
          ],
        });
      }
      // Wife distinct folder children (empty initially)
      if (url.includes('/drive/v3/files?q=') && url.includes('folder-wife-distinct')) {
        return jsonResponse({ files: [] });
      }
      // Download husband's project.json
      if (url.includes('/drive/v3/files/meta-husband?alt=media')) {
        return jsonResponse(husbandMeta);
      }
      // Create new distinct folder for wife's book
      if (url.includes('/drive/v3/files?fields=') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          name: string;
          parents?: string[];
        };
        createdFolders.push(body);
        return jsonResponse({
          id: 'folder-wife-distinct',
          name: body.name,
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      // Multipart manifest uploads
      if (url.includes('uploadType=multipart')) {
        const rawBody = String(init?.body ?? '');
        const metaMatch = rawBody.match(/"parents":\["([^"]+)"\]/);
        if (metaMatch) uploadedManifestParents.push(metaMatch[1]);
        return jsonResponse({
          id: `meta-${uploadedManifestParents.length}`,
          name: 'project.json',
          mimeType: 'application/json',
        });
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const settings = { ...getDefaultSettings(), driveRootFolderId: 'root-1' };
    const client = new DriveClient('test-token');
    const result = await syncAllWithDrive(settings, undefined, client);

    expect(result.errors).toEqual([]);
    expect(createdFolders).toHaveLength(1);
    expect(createdFolders[0].name).toBe('The Gruffalo');

    const husbandLocal = await getProject('book-husband-existing');
    const wifeLocal = await getProject('book-wife-new');
    expect(husbandLocal?.driveFolderId).toBe('folder-husband');
    expect(wifeLocal?.driveFolderId).toBe('folder-wife-distinct');
    expect(wifeLocal?.driveFolderId).not.toBe(husbandLocal?.driveFolderId);
  });

  it('copies secondary Drive chapters server-side, writes library.json, trashes secondary folder, and prevents resurrection on a stale collaborator device with offline chapters', async () => {
    // Shared simulated Drive state across Device A (merges) and Device B (stale + offline chapter)
    const driveFolders = new Map<
      string,
      { id: string; name: string; trashed: boolean }
    >([
      ['root-shared', { id: 'root-shared', name: 'Family Library', trashed: false }],
      ['folder-a', { id: 'folder-a', name: 'The Gruffalo', trashed: false }],
      ['folder-b', { id: 'folder-b', name: 'Gruffalo', trashed: false }],
    ]);
    const folderManifests = new Map<string, DriveProjectMetadataFile>([
      [
        'folder-a',
        {
          schemaVersion: 1,
          id: 'book-a',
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
              id: 'rec-a1',
              name: 'Chapter 1',
              notes: '',
              recordedBy: 'Dad',
              orderIndex: 0,
              durationMs: 10000,
              mimeType: 'audio/mp4',
              extension: 'm4a',
              sampleRate: 48000,
              channels: 1,
              fileSizeBytes: 100,
              peaks: [0.5],
              driveFileId: 'file-a1',
              driveFileName: '01 - Chapter 1.m4a',
              createdAt: 1000,
              updatedAt: 1000,
            },
          ],
        },
      ],
      [
        'folder-b',
        {
          schemaVersion: 1,
          id: 'book-b',
          title: 'Gruffalo',
          author: '',
          narrator: '',
          dedicatedTo: '',
          description: '',
          language: 'English',
          tags: [],
          coverColor: '#3D6352',
          createdAt: 1100,
          updatedAt: 1100,
          recordings: [
            {
              id: 'rec-b1',
              name: 'Chapter 2',
              notes: '',
              recordedBy: 'Mom',
              orderIndex: 0,
              durationMs: 12000,
              mimeType: 'audio/mp4',
              extension: 'm4a',
              sampleRate: 48000,
              channels: 1,
              fileSizeBytes: 120,
              peaks: [0.6],
              driveFileId: 'file-b1',
              driveFileName: '01 - Chapter 2.m4a',
              createdAt: 1200,
              updatedAt: 1200,
            },
          ],
        },
      ],
    ]);
    let libraryManifest: DriveLibraryManifestFile | null = null;
    const copiedFiles: Array<{ sourceId: string; name: string; parentId: string; newId: string }> = [];
    const trashedIds: string[] = [];
    const uploadedAudioToFolders: Array<{ name: string; parentId: string; newId: string }> = [];
    let nextId = 1;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();

      // Resumable upload PUT
      if (url.startsWith('https://upload.mock/')) {
        const idx = Number(url.split('/').pop());
        const entry = uploadedAudioToFolders[idx];
        return jsonResponse({
          id: entry.newId,
          name: entry.name,
          mimeType: 'audio/mp4',
          size: '200',
        });
      }

      // Server-side files.copy
      const copyMatch = url.match(/\/drive\/v3\/files\/([^/]+)\/copy/);
      if (copyMatch && method === 'POST') {
        const sourceId = decodeURIComponent(copyMatch[1]);
        const body = JSON.parse(String(init?.body)) as {
          name: string;
          parents: string[];
        };
        const newId = `copied-${nextId++}`;
        copiedFiles.push({
          sourceId,
          name: body.name,
          parentId: body.parents[0],
          newId,
        });
        return jsonResponse({
          id: newId,
          name: body.name,
          mimeType: 'audio/mp4',
        });
      }

      // Trash or rename file/folder
      const patchMatch = url.match(/\/drive\/v3\/files\/([^/?]+)$/);
      if (patchMatch && method === 'PATCH') {
        const id = decodeURIComponent(patchMatch[1]);
        const body = JSON.parse(String(init?.body)) as {
          trashed?: boolean;
          name?: string;
        };
        if (body.trashed) {
          trashedIds.push(id);
          const f = driveFolders.get(id);
          if (f) f.trashed = true;
        }
        return jsonResponse({ id });
      }

      // Verify file/folder exists
      const verifyMatch = url.match(/\/drive\/v3\/files\/([^/?]+)\?fields=/);
      if (verifyMatch && method === 'GET') {
        const id = decodeURIComponent(verifyMatch[1]);
        const f = driveFolders.get(id);
        if (!f || f.trashed) return jsonResponse({ error: { message: 'Not found' } }, 404);
        return jsonResponse({
          id: f.id,
          name: f.name,
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
          shared: true,
          capabilities: { canEdit: true, canAddChildren: true },
        });
      }

      // List folder children
      if (
        url.includes('/drive/v3/files?q=') &&
        (url.includes('in+parents') || url.includes('in%20parents'))
      ) {
        if (url.includes('root-shared')) {
          const files: Array<Record<string, unknown>> = [];
          for (const f of driveFolders.values()) {
            if (f.id === 'root-shared' || f.trashed) continue;
            files.push({
              id: f.id,
              name: f.name,
              mimeType: 'application/vnd.google-apps.folder',
              ownedByMe: true,
              shared: true,
              capabilities: { canEdit: true, canAddChildren: true },
            });
          }
          if (libraryManifest) {
            files.push({
              id: 'lib-manifest-1',
              name: 'library.json',
              mimeType: 'application/json',
            });
          }
          return jsonResponse({ files });
        }
        for (const folderId of ['folder-a', 'folder-b']) {
          if (url.includes(folderId)) {
            const manifest = folderManifests.get(folderId);
            const files: Array<Record<string, unknown>> = [];
            if (manifest) {
              files.push({
                id: `meta-${folderId}`,
                name: 'project.json',
                mimeType: 'application/json',
              });
              for (const rec of manifest.recordings) {
                if (rec.driveFileId) {
                  files.push({
                    id: rec.driveFileId,
                    name: rec.driveFileName,
                    mimeType: rec.mimeType,
                  });
                }
              }
            }
            return jsonResponse({ files });
          }
        }
        return jsonResponse({ files: [] });
      }

      // Download JSON files
      if (url.includes('/drive/v3/files/lib-manifest-1?alt=media')) {
        return jsonResponse(libraryManifest);
      }
      if (url.includes('/drive/v3/files/meta-folder-a?alt=media')) {
        return jsonResponse(folderManifests.get('folder-a'));
      }
      if (url.includes('/drive/v3/files/meta-folder-b?alt=media')) {
        return jsonResponse(folderManifests.get('folder-b'));
      }

      // Resumable audio upload init
      if (url.includes('uploadType=resumable')) {
        const body = JSON.parse(String(init?.body)) as {
          name: string;
          parents?: string[];
        };
        const idx = uploadedAudioToFolders.length;
        uploadedAudioToFolders.push({
          name: body.name,
          parentId: body.parents?.[0] ?? 'folder-a',
          newId: `uploaded-${nextId++}`,
        });
        return new Response(null, {
          status: 200,
          headers: { Location: `https://upload.mock/${idx}` },
        });
      }

      // Multipart JSON upload (project.json or library.json)
      if (url.includes('uploadType=multipart')) {
        const rawBody = String(init?.body ?? '');
        const payload = extractMultipartJsonPayload<Record<string, unknown>>(rawBody);
        if ('mergedProjects' in payload) {
          libraryManifest = payload as unknown as DriveLibraryManifestFile;
          return jsonResponse({
            id: 'lib-manifest-1',
            name: 'library.json',
            mimeType: 'application/json',
          });
        }
        const meta = payload as unknown as DriveProjectMetadataFile;
        const targetFolderId = meta.id === 'book-a' ? 'folder-a' : 'folder-b';
        folderManifests.set(targetFolderId, meta);
        return jsonResponse({
          id: `meta-${targetFolderId}`,
          name: 'project.json',
          mimeType: 'application/json',
        });
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const settings = {
      ...getDefaultSettings(),
      driveRootFolderId: 'root-shared',
      driveLibraryMode: 'shared' as const,
      driveAccessRole: 'writer' as const,
    };
    const client = new DriveClient('test-token');

    // --- DEVICE A (Husband): syncs both books, merges book-b into book-a, syncs merge ---
    await syncAllWithDrive(settings, undefined, client);
    expect((await listProjects()).map((p) => p.id).sort()).toEqual([
      'book-a',
      'book-b',
    ]);

    await mergeBooksLocally('book-a', 'book-b', {
      chapterOrder: 'append',
      hasLinkedDrive: true,
      now: 5000,
    });
    await syncMergedBookWithDrive('book-a', settings, undefined, client);

    // Server-side copy moved file-b1 into folder-a (zero re-upload!), library.json written, folder-b trashed!
    expect(copiedFiles).toHaveLength(1);
    expect(copiedFiles[0].sourceId).toBe('file-b1');
    expect(copiedFiles[0].parentId).toBe('folder-a');
    const savedLibManifest = libraryManifest as DriveLibraryManifestFile | null;
    expect(savedLibManifest?.mergedProjects['book-b']?.intoProjectId).toBe('book-a');
    expect(trashedIds).toEqual(['folder-b']);
    expect(
      folderManifests.get('folder-a')?.recordings.map((r) => r.id),
    ).toEqual(['rec-a1', 'rec-b1']);

    // --- DEVICE B (Wife): fresh IndexedDB holding stale book-a + stale book-b + an OFFLINE chapter in book-b! ---
    await resetDbConnectionForTests();
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase('storytape-db');
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    });

    await putProject({
      id: 'book-b',
      title: 'Gruffalo',
      author: '',
      narrator: '',
      dedicatedTo: '',
      description: '',
      language: 'English',
      tags: [],
      coverColor: '#3D6352',
      hasCover: false,
      driveFolderId: 'folder-b',
      isShared: true,
      accessRole: 'writer',
      syncStatus: 'pending_upload',
      createdAt: 1100,
      updatedAt: 6000,
    });
    await putRecording(
      {
        id: 'rec-b1',
        projectId: 'book-b',
        name: 'Chapter 2',
        notes: '',
        recordedBy: 'Mom',
        orderIndex: 0,
        durationMs: 12000,
        mimeType: 'audio/mp4',
        extension: 'm4a',
        sampleRate: 48000,
        channels: 1,
        fileSizeBytes: 120,
        peaks: [0.6],
        driveFileId: 'file-b1',
        driveFileName: '01 - Chapter 2.m4a',
        syncStatus: 'synced',
        createdAt: 1200,
        updatedAt: 1200,
      },
      new Blob(['mom-ch2'], { type: 'audio/mp4' }),
    );
    await putRecording(
      {
        id: 'rec-b2-offline',
        projectId: 'book-b',
        name: 'Chapter 3 (Offline)',
        notes: 'Recorded on airplane',
        recordedBy: 'Mom',
        orderIndex: 1,
        durationMs: 9000,
        mimeType: 'audio/mp4',
        extension: 'm4a',
        sampleRate: 48000,
        channels: 1,
        fileSizeBytes: 150,
        peaks: [0.4],
        syncStatus: 'pending_upload',
        createdAt: 6000,
        updatedAt: 6000,
      },
      new Blob(['mom-offline-ch3'], { type: 'audio/mp4' }),
    );

    const wifeSync = await syncAllWithDrive(settings, undefined, client);
    expect(wifeSync.errors).toEqual([]);

    // Zero resurrection: ONLY book-a exists on Wife's phone and on Drive!
    const wifeProjects = await listProjects();
    expect(wifeProjects.map((p) => p.id)).toEqual(['book-a']);

    // Wife's offline chapter was automatically re-parented to book-a and uploaded to folder-a!
    const wifeRecs = await listProjectRecordings('book-a');
    expect(wifeRecs.map((r) => r.id)).toEqual(['rec-a1', 'rec-b1', 'rec-b2-offline']);
    expect(wifeRecs[2].recordedBy).toBe('Mom');
    expect(wifeRecs[2].syncStatus).toBe('synced');
    expect(uploadedAudioToFolders).toHaveLength(1);
    expect(uploadedAudioToFolders[0].parentId).toBe('folder-a');
    expect(
      folderManifests.get('folder-a')?.recordings.map((r) => r.id),
    ).toEqual(['rec-a1', 'rec-b1', 'rec-b2-offline']);
  });

  it('never trashes Primary Drive folder when a historical collision left both merged books sharing the same driveFolderId', async () => {
    await putProject({
      id: 'book-primary',
      title: 'Shared Collision Book',
      author: '',
      narrator: '',
      dedicatedTo: '',
      description: '',
      language: 'English',
      tags: [],
      coverColor: '#9E4736',
      hasCover: false,
      driveFolderId: 'shared-same-folder',
      syncStatus: 'synced',
      createdAt: 1000,
      updatedAt: 1000,
    });
    await putProject({
      id: 'book-secondary',
      title: 'Shared Collision Book',
      author: '',
      narrator: '',
      dedicatedTo: '',
      description: '',
      language: 'English',
      tags: [],
      coverColor: '#3D6352',
      hasCover: false,
      driveFolderId: 'shared-same-folder',
      syncStatus: 'synced',
      createdAt: 1100,
      updatedAt: 1100,
    });

    await mergeBooksLocally('book-primary', 'book-secondary', {
      hasLinkedDrive: true,
      now: 2000,
    });

    const trashedIds: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();

      if (method === 'PATCH' && url.includes('/drive/v3/files/')) {
        const body = JSON.parse(String(init?.body)) as { trashed?: boolean };
        if (body.trashed) trashedIds.push(url);
        return jsonResponse({ id: 'shared-same-folder' });
      }
      if (url.includes('/drive/v3/files/root-1?fields=')) {
        return jsonResponse({
          id: 'root-1',
          name: 'StoryTape Audiobooks',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('/drive/v3/files/shared-same-folder?fields=')) {
        return jsonResponse({
          id: 'shared-same-folder',
          name: 'Shared Collision Book',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('/drive/v3/files?q=')) {
        return jsonResponse({ files: [] });
      }
      if (url.includes('uploadType=multipart')) {
        return jsonResponse({
          id: 'meta-1',
          name: 'project.json',
          mimeType: 'application/json',
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const settings = { ...getDefaultSettings(), driveRootFolderId: 'root-1' };
    await syncMergedBookWithDrive(
      'book-primary',
      settings,
      undefined,
      new DriveClient('test-token'),
    );

    expect(trashedIds).toEqual([]);
  });

  it('adopts an existing untracked byte-identical Drive file in-place during pushProjectToDrive instead of uploading a duplicate binary', async () => {
    const { computeBytesMd5Hex } = await import('../../audio/chapterIngestion');
    const audioBytes = new Uint8Array([0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88]);
    const audioMd5 = computeBytesMd5Hex(audioBytes);

    const book: BookProject = {
      id: 'book-adopt-1',
      title: 'Matilda Adopt',
      author: 'Roald Dahl',
      narrator: '',
      dedicatedTo: '',
      description: '',
      language: '',
      tags: [],
      coverColor: '#3D6352',
      hasCover: false,
      driveFolderId: 'adopt-folder-1',
      driveMetadataFileId: 'adopt-meta-1',
      accessRole: 'owner',
      syncStatus: 'pending_upload',
      createdAt: 1000,
      updatedAt: 2000,
    };

    const importedRec: Recording = {
      id: 'rec-adopt-1',
      projectId: book.id,
      name: 'Domnul wormud',
      notes: '',
      recordedBy: 'Bogdan',
      orderIndex: 0,
      durationMs: 4000,
      mimeType: 'audio/mp4',
      extension: 'm4a',
      sampleRate: 44100,
      channels: 1,
      fileSizeBytes: audioBytes.byteLength,
      peaks: [0.4],
      syncStatus: 'pending_upload',
      createdAt: 1500,
      updatedAt: 1500,
    };

    await putProject(book);
    await putRecording(
      importedRec,
      new Blob([audioBytes.buffer as ArrayBuffer], { type: 'audio/mp4' }),
    );

    const renamedCalls: Array<{ fileId: string; name: string }> = [];
    let resumableUploadCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();

      if (url.includes('/drive/v3/files/adopt-folder-1?fields=') && method === 'GET') {
        return jsonResponse({
          id: 'adopt-folder-1',
          name: 'Matilda Adopt',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('adopt-folder-1') && url.includes('in+parents') && method === 'GET') {
        return jsonResponse({
          files: [
            { id: 'adopt-meta-1', name: 'project.json', mimeType: 'application/json' },
            // Raw file dropped in Drive earlier with exact same bytes/MD5!
            {
              id: 'drive-raw-existing',
              name: '2026-11-15 15.30.08.m4a',
              mimeType: 'audio/mp4',
              size: String(audioBytes.byteLength),
              md5Checksum: audioMd5,
            },
          ],
        });
      }
      if (url.includes('/files/adopt-meta-1?alt=media') && method === 'GET') {
        return jsonResponse({
          schemaVersion: 1,
          id: book.id,
          title: book.title,
          author: book.author,
          narrator: '',
          dedicatedTo: '',
          description: '',
          language: '',
          tags: [],
          coverColor: book.coverColor,
          createdAt: 1000,
          updatedAt: 1000,
          recordings: [],
        });
      }
      if (method === 'PATCH' && url.includes('/drive/v3/files/drive-raw-existing')) {
        const body = JSON.parse(String(init?.body || '{}')) as { name?: string };
        renamedCalls.push({ fileId: 'drive-raw-existing', name: body.name ?? '' });
        return jsonResponse({ id: 'drive-raw-existing', name: body.name });
      }
      if (url.includes('uploadType=resumable')) {
        resumableUploadCalls += 1;
        return jsonResponse({ id: 'unexpected-duplicate-upload' });
      }
      if (url.includes('uploadType=multipart')) {
        return jsonResponse({
          id: 'adopt-meta-1',
          name: 'project.json',
          mimeType: 'application/json',
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const client = new DriveClient('test-token');
    await pushProjectToDrive(client, book.id, 'root-adopt');

    // Adopted & renamed in place with ZERO duplicate resumable binary upload!
    expect(resumableUploadCalls).toBe(0);
    expect(renamedCalls).toEqual([
      { fileId: 'drive-raw-existing', name: '01 - Domnul wormud.m4a' },
    ]);
    const savedRec = await getRecording(importedRec.id);
    expect(savedRec?.driveFileId).toBe('drive-raw-existing');
    expect(savedRec?.driveFileName).toBe('01 - Domnul wormud.m4a');
    expect(savedRec?.syncStatus).toBe('synced');
  });

  it('honors cover removal LWW tombstone without resurrecting cover on pushProjectToDrive and trashes stale Drive cover', async () => {
    const book: BookProject = {
      id: 'book-cover-rm',
      title: 'Cover Removal Test',
      author: '',
      narrator: '',
      dedicatedTo: '',
      description: '',
      language: '',
      tags: [],
      coverColor: '#3D6352',
      hasCover: false,
      coverUpdatedAt: 5000, // newer than remote cover (2000)
      driveFolderId: 'cover-rm-folder',
      driveMetadataFileId: 'cover-rm-meta',
      accessRole: 'owner',
      syncStatus: 'pending_upload',
      createdAt: 1000,
      updatedAt: 5000,
    };
    await putProject(book);

    const trashedFileIds: string[] = [];
    let coverDownloaded = false;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();

      if (url.includes('/drive/v3/files/cover-rm-folder?fields=') && method === 'GET') {
        return jsonResponse({
          id: 'cover-rm-folder',
          name: 'Cover Removal Test',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('cover-rm-folder') && url.includes('in+parents') && method === 'GET') {
        return jsonResponse({
          files: [
            { id: 'cover-rm-meta', name: 'project.json', mimeType: 'application/json' },
            { id: 'old-drive-cover', name: 'cover.jpg', mimeType: 'image/jpeg' },
          ],
        });
      }
      if (url.includes('/files/cover-rm-meta?alt=media') && method === 'GET') {
        return jsonResponse({
          schemaVersion: 1,
          id: book.id,
          title: book.title,
          author: '',
          narrator: '',
          dedicatedTo: '',
          description: '',
          language: '',
          tags: [],
          coverColor: book.coverColor,
          coverFileName: 'cover.jpg',
          coverUpdatedAt: 2000,
          createdAt: 1000,
          updatedAt: 2000,
          recordings: [],
        });
      }
      if (url.includes('/files/old-drive-cover?alt=media') && method === 'GET') {
        coverDownloaded = true;
        return new Response(new Uint8Array([0xff, 0xd8]).buffer as ArrayBuffer, { status: 200 });
      }
      if (method === 'PATCH' && url.includes('/drive/v3/files/old-drive-cover')) {
        const body = JSON.parse(String(init?.body || '{}')) as { trashed?: boolean };
        if (body.trashed) trashedFileIds.push('old-drive-cover');
        return jsonResponse({ id: 'old-drive-cover' });
      }
      if (url.includes('uploadType=multipart')) {
        return jsonResponse({
          id: 'cover-rm-meta',
          name: 'project.json',
          mimeType: 'application/json',
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    await pushProjectToDrive(new DriveClient('test-token'), book.id, 'root-1');
    expect(coverDownloaded).toBe(false);
    expect(trashedFileIds).toEqual(['old-drive-cover']);
    const after = await getProject(book.id);
    expect(after?.hasCover).toBe(false);
    expect(after?.driveCoverFileId).toBeUndefined();
  });

  it('refuses to hijack a same-named Drive folder belonging to another book during rescanBookDriveFolder (ADR-05 Invariant #6)', async () => {
    const localBook: BookProject = {
      id: 'book-rescan-local-new',
      title: 'Shared Title',
      author: '',
      narrator: '',
      dedicatedTo: '',
      description: '',
      language: '',
      tags: [],
      coverColor: '#3D6352',
      hasCover: false,
      syncStatus: 'local_only',
      createdAt: 1000,
      updatedAt: 1000,
    };
    await putProject(localBook);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();

      if (url.includes('/drive/v3/files/root-guard?fields=')) {
        return jsonResponse({
          id: 'root-guard',
          name: 'StoryTape Audiobooks',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (decodeURIComponent(url).includes("name = 'Shared Title'")) {
        return jsonResponse({
          files: [
            {
              id: 'other-book-folder',
              name: 'Shared Title',
              mimeType: 'application/vnd.google-apps.folder',
              ownedByMe: true,
            },
          ],
        });
      }
      if (url.includes('other-book-folder') && url.includes('in+parents')) {
        return jsonResponse({
          files: [
            { id: 'other-book-meta', name: 'project.json', mimeType: 'application/json' },
          ],
        });
      }
      if (url.includes('/files/other-book-meta?alt=media')) {
        return jsonResponse({
          schemaVersion: 1,
          id: 'book-completely-different',
          title: 'Shared Title',
          author: '',
          narrator: '',
          dedicatedTo: '',
          description: '',
          language: '',
          tags: [],
          coverColor: '#3D6352',
          createdAt: 500,
          updatedAt: 500,
          recordings: [],
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const settings = { ...getDefaultSettings(), driveRootFolderId: 'root-guard' };
    const res = await rescanBookDriveFolder(
      localBook.id,
      settings,
      undefined,
      new DriveClient('test-token'),
    );
    expect(res.folderFound).toBe(false);
    expect((await getProject(localBook.id))?.driveFolderId).toBeUndefined();
  });

  it('elides unchanged cover.jpg and project.json writes on sync (even when remote omits coverUpdatedAt), and uploads cover only when replaced', async () => {
    const projectId = 'book-erus-cover';
    const remoteMeta: DriveProjectMetadataFile = {
      schemaVersion: 1,
      id: projectId,
      title: 'Erus și valea generozității',
      author: 'Alec Blenche',
      narrator: 'Bogdan & Claudia',
      dedicatedTo: 'Radu',
      description: 'Bedtime story',
      language: 'Romanian',
      tags: ['Family'],
      coverColor: '#3D6352',
      coverFileName: 'cover.jpg',
      // Deliberately omit coverUpdatedAt (matches real Erus manifest created by Claudia!)
      createdAt: 1000,
      updatedAt: 2000,
      recordings: [
        {
          id: 'rec-ch1',
          name: 'Chapter 1',
          notes: '',
          orderIndex: 0,
          durationMs: 12000,
          mimeType: 'audio/mp4',
          extension: 'm4a',
          sampleRate: 48000,
          bitrateKbps: 128,
          channels: 1,
          fileSizeBytes: 512,
          peaks: [0.2, 0.6],
          driveFileName: '01 - Chapter 1.m4a',
          driveFileId: 'drive-rec-ch1',
          recordedBy: 'Claudia',
          createdAt: 1500,
          updatedAt: 1500,
        },
      ],
    };

    let coverUploadCount = 0;
    let metaUploadCount = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();

      if (url.includes('/drive/v3/files/root-erus?fields=')) {
        return jsonResponse({
          id: 'root-erus',
          name: 'StoryTape Audiobooks',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('/drive/v3/files/erus-folder?fields=')) {
        return jsonResponse({
          id: 'erus-folder',
          name: 'Erus și valea generozității',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('root-erus') && url.includes('in+parents')) {
        return jsonResponse({
          files: [
            {
              id: 'erus-folder',
              name: 'Erus și valea generozității',
              mimeType: 'application/vnd.google-apps.folder',
            },
          ],
        });
      }
      if (url.includes('erus-folder') && url.includes('in+parents')) {
        return jsonResponse({
          files: [
            { id: 'erus-meta', name: 'project.json', mimeType: 'application/json' },
            { id: 'erus-cover', name: 'cover.jpg', mimeType: 'image/jpeg' },
            { id: 'drive-rec-ch1', name: '01 - Chapter 1.m4a', mimeType: 'audio/mp4' },
          ],
        });
      }
      if (url.includes('/files/erus-meta?alt=media')) {
        return jsonResponse(remoteMeta);
      }
      if (url.includes('/files/erus-cover?alt=media')) {
        return new Response(new Blob(['claudia-581kb-cover'], { type: 'image/jpeg' }), {
          status: 200,
        });
      }
      if (url.includes('uploadType=resumable')) {
        const body = JSON.parse(String(init?.body || '{}')) as { name?: string };
        if (body.name === 'cover.jpg') coverUploadCount += 1;
        return new Response('', {
          status: 200,
          headers: { Location: `https://upload.example.com/session/${body.name || 'bin'}` },
        });
      }
      if (url.startsWith('https://upload.example.com/session/')) {
        return jsonResponse({
          id: 'erus-cover',
          name: 'cover.jpg',
          mimeType: 'image/jpeg',
        });
      }
      if (url.includes('uploadType=multipart')) {
        metaUploadCount += 1;
        const payload = extractMultipartJsonPayload<DriveProjectMetadataFile>(
          String(init?.body || ''),
        );
        remoteMeta.coverUpdatedAt = payload.coverUpdatedAt;
        remoteMeta.updatedAt = payload.updatedAt;
        return jsonResponse({
          id: 'erus-meta',
          name: 'project.json',
          mimeType: 'application/json',
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const settings = { ...getDefaultSettings(), driveRootFolderId: 'root-erus' };
    const client = new DriveClient('test-token');

    // 1. Initial pull downloads cover once and does NOT synthesize a fresh coverUpdatedAt or push back
    const first = await syncAllWithDrive(settings, undefined, client);
    expect(first.errors).toEqual([]);
    expect(first.pulledProjects).toBe(1);
    expect(first.pushedProjects).toBe(0);
    expect(coverUploadCount).toBe(0);
    expect(metaUploadCount).toBe(0);

    const pulled = await getProject(projectId);
    expect(pulled?.hasCover).toBe(true);
    expect(pulled?.driveCoverFileId).toBe('erus-cover');
    expect(pulled?.coverUpdatedAt).toBeUndefined();

    // 2. Repeated single-book sync does ZERO cover uploads and ZERO project.json writes!
    const second = await syncSingleProjectWithDrive(projectId, settings, undefined, client);
    expect(second.pushedRecordings).toBe(0);
    expect(coverUploadCount).toBe(0);
    expect(metaUploadCount).toBe(0);

    // 3. Replacing the cover locally with a newer coverUpdatedAt uploads cover.jpg + updates project.json once
    await putProjectCover(projectId, new Blob(['new-cover-jpg'], { type: 'image/jpeg' }));
    await putProject({
      ...pulled!,
      hasCover: true,
      coverUpdatedAt: 9000,
      updatedAt: 9000,
      syncStatus: 'pending_upload',
    });

    const third = await syncSingleProjectWithDrive(projectId, settings, undefined, client);
    expect(third.pushedRecordings).toBe(0);
    expect(coverUploadCount).toBe(1);
    expect(metaUploadCount).toBe(1);

    // 4. Subsequent sync after cover upload is again a strict zero-write no-op
    await syncSingleProjectWithDrive(projectId, settings, undefined, client);
    expect(coverUploadCount).toBe(1);
    expect(metaUploadCount).toBe(1);
  });

  it('pulls multiple Drive books in bounded parallel, emits progressive onDataChanged, and skips pushing clean books in syncAllWithDrive', async () => {
    const cleanBooks = ['book-clean-1', 'book-clean-2'];
    const dirtyBookId = 'book-dirty-3';
    await putProject({
      id: dirtyBookId,
      title: 'Dirty Book',
      author: 'Dad',
      narrator: 'Dad',
      dedicatedTo: 'Kids',
      description: '',
      language: 'English',
      tags: [],
      coverColor: '#3D6352',
      hasCover: false,
      driveFolderId: 'folder-dirty-3',
      driveMetadataFileId: 'meta-dirty-3',
      syncStatus: 'pending_upload',
      createdAt: 1000,
      updatedAt: 5000,
    });

    let activeManifestFetches = 0;
    let peakManifestConcurrency = 0;
    const pushedMetaIds: string[] = [];
    const dataChangedEvents: Array<string | undefined> = [];

    const makeRemoteMeta = (id: string, title: string, updatedAt: number): DriveProjectMetadataFile => ({
      schemaVersion: 1,
      id,
      title,
      author: 'Dad',
      narrator: 'Dad',
      dedicatedTo: 'Kids',
      description: '',
      language: 'English',
      tags: [],
      coverColor: '#3D6352',
      createdAt: 1000,
      updatedAt,
      recordings: [],
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();

      if (url.includes('/drive/v3/files/root-par?fields=')) {
        return jsonResponse({
          id: 'root-par',
          name: 'StoryTape Audiobooks',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('root-par') && url.includes('in+parents')) {
        return jsonResponse({
          files: [
            { id: 'folder-clean-1', name: 'Clean 1', mimeType: 'application/vnd.google-apps.folder' },
            { id: 'folder-clean-2', name: 'Clean 2', mimeType: 'application/vnd.google-apps.folder' },
            { id: 'folder-dirty-3', name: 'Dirty Book', mimeType: 'application/vnd.google-apps.folder' },
          ],
        });
      }
      if (url.includes('folder-clean-1') && url.includes('in+parents')) {
        return jsonResponse({ files: [{ id: 'meta-clean-1', name: 'project.json', mimeType: 'application/json' }] });
      }
      if (url.includes('folder-clean-2') && url.includes('in+parents')) {
        return jsonResponse({ files: [{ id: 'meta-clean-2', name: 'project.json', mimeType: 'application/json' }] });
      }
      if (url.includes('folder-dirty-3') && url.includes('in+parents')) {
        return jsonResponse({ files: [{ id: 'meta-dirty-3', name: 'project.json', mimeType: 'application/json' }] });
      }
      if (url.includes('/drive/v3/files/folder-dirty-3?fields=')) {
        return jsonResponse({
          id: 'folder-dirty-3',
          name: 'Dirty Book',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('?alt=media') && url.includes('meta-')) {
        activeManifestFetches += 1;
        peakManifestConcurrency = Math.max(peakManifestConcurrency, activeManifestFetches);
        // Yield briefly on the microtask/timer queue so concurrent workers overlap deterministically
        await new Promise((r) => setTimeout(r, 15));
        activeManifestFetches -= 1;

        if (url.includes('meta-clean-1')) return jsonResponse(makeRemoteMeta('book-clean-1', 'Clean 1', 2000));
        if (url.includes('meta-clean-2')) return jsonResponse(makeRemoteMeta('book-clean-2', 'Clean 2', 2000));
        if (url.includes('meta-dirty-3')) return jsonResponse(makeRemoteMeta(dirtyBookId, 'Dirty Book', 2000));
      }
      if (url.includes('uploadType=multipart')) {
        const payload = extractMultipartJsonPayload<DriveProjectMetadataFile>(String(init?.body || ''));
        pushedMetaIds.push(payload.id);
        return jsonResponse({ id: 'meta-dirty-3', name: 'project.json', mimeType: 'application/json' });
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const settings = { ...getDefaultSettings(), driveRootFolderId: 'root-par' };
    const result = await syncAllWithDrive(
      settings,
      undefined,
      new DriveClient('test-token'),
      (pid) => {
        dataChangedEvents.push(pid);
      },
    );

    expect(result.errors).toEqual([]);
    expect(peakManifestConcurrency).toBeGreaterThanOrEqual(2);
    expect(result.pulledProjects).toBe(2);
    expect(result.pushedProjects).toBe(1);
    expect(pushedMetaIds).toEqual([dirtyBookId]);
    for (const cleanId of cleanBooks) {
      expect(await getProject(cleanId)).toBeDefined();
      expect(dataChangedEvents).toContain(cleanId);
    }
  });

  it('emits onDataChanged for newly pulled collaborator chapters before a local upload error, verifies book folder only once, and never leaves project stuck in uploading', async () => {
    const projectId = 'book-live-partial';
    await putProject({
      id: projectId,
      title: 'Erus Live Book',
      author: 'Alec',
      narrator: 'Bogdan',
      dedicatedTo: 'Radu',
      description: '',
      language: 'Romanian',
      tags: [],
      coverColor: '#3D6352',
      hasCover: false,
      driveFolderId: 'folder-live-1',
      driveMetadataFileId: 'meta-live-1',
      syncStatus: 'pending_upload',
      createdAt: 1000,
      updatedAt: 3000,
    });
    await putRecording(
      {
        id: 'rec-local-fail',
        projectId,
        name: 'Local Chapter 2',
        notes: '',
        orderIndex: 1,
        durationMs: 10000,
        mimeType: 'audio/mp4',
        extension: 'm4a',
        sampleRate: 48000,
        bitrateKbps: 128,
        channels: 1,
        fileSizeBytes: 12,
        peaks: [0.3],
        syncStatus: 'pending_upload',
        createdAt: 3000,
        updatedAt: 3000,
      },
      new Blob(['local-m4a-12'], { type: 'audio/mp4' }),
    );

    const remoteMeta: DriveProjectMetadataFile = {
      schemaVersion: 1,
      id: projectId,
      title: 'Erus Live Book',
      author: 'Alec',
      narrator: 'Bogdan',
      dedicatedTo: 'Radu',
      description: '',
      language: 'Romanian',
      tags: [],
      coverColor: '#3D6352',
      createdAt: 1000,
      updatedAt: 2500,
      recordings: [
        {
          id: 'rec-claudia-new',
          name: 'Claudia Chapter 1',
          notes: '',
          orderIndex: 0,
          durationMs: 20000,
          mimeType: 'audio/mp4',
          extension: 'm4a',
          sampleRate: 48000,
          bitrateKbps: 128,
          channels: 1,
          fileSizeBytes: 1024,
          peaks: [0.4],
          driveFileName: '01 - Claudia Chapter 1.m4a',
          driveFileId: 'drive-claudia-1',
          recordedBy: 'Claudia',
          createdAt: 2500,
          updatedAt: 2500,
        },
      ],
    };

    let folderVerifyCalls = 0;
    const observedChaptersOnLiveChange: string[][] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();

      if (url.includes('/drive/v3/files/root-live?fields=')) {
        return jsonResponse({
          id: 'root-live',
          name: 'StoryTape Audiobooks',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('root-live') && url.includes('in+parents')) {
        return jsonResponse({ files: [] });
      }
      if (url.includes('/drive/v3/files/folder-live-1?fields=')) {
        folderVerifyCalls += 1;
        return jsonResponse({
          id: 'folder-live-1',
          name: 'Erus Live Book',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('folder-live-1') && url.includes('in+parents')) {
        return jsonResponse({
          files: [
            { id: 'meta-live-1', name: 'project.json', mimeType: 'application/json' },
            { id: 'drive-claudia-1', name: '01 - Claudia Chapter 1.m4a', mimeType: 'audio/mp4' },
          ],
        });
      }
      if (url.includes('/files/meta-live-1?alt=media')) {
        return jsonResponse(remoteMeta);
      }
      if (url.includes('uploadType=resumable')) {
        throw new TypeError('Failed to fetch');
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const settings = { ...getDefaultSettings(), driveRootFolderId: 'root-live' };
    await expect(
      syncSingleProjectWithDrive(
        projectId,
        settings,
        undefined,
        new DriveClient('test-token'),
        async (pid) => {
          if (pid === projectId) {
            const recs = await listProjectRecordings(projectId);
            observedChaptersOnLiveChange.push(recs.map((r) => r.id));
          }
        },
      ),
    ).rejects.toThrow(/Failed to fetch/);

    // Folder verification happened only once (no duplicate RTT!)
    expect(folderVerifyCalls).toBe(1);
    // Live callback fired immediately after pull with Claudia's new chapter BEFORE upload failed
    expect(observedChaptersOnLiveChange.length).toBeGreaterThanOrEqual(1);
    expect(observedChaptersOnLiveChange[0]).toContain('rec-claudia-new');

    // Claudia's chapter is safely persisted in IndexedDB
    expect((await getRecording('rec-claudia-new'))?.recordedBy).toBe('Claudia');
    // Neither project nor failed recording is left stranded in 'uploading'
    expect((await getProject(projectId))?.syncStatus).toBe('error');
    expect((await getRecording('rec-local-fail'))?.syncStatus).toBe('error');
  });

  it('recovers a stranded uploading chapter whose binary already landed on Drive and adopts it in-place with zero duplicate upload', async () => {
    const { computeBytesMd5Hex } = await import('../../audio/chapterIngestion');
    const rawBytes = new Uint8Array([0x21, 0x32, 0x43, 0x54, 0x65, 0x76, 0x87, 0x98]);
    const audioMd5 = computeBytesMd5Hex(rawBytes);
    const projectId = 'book-stranded-adopt';
    const audioBytes = new Blob([rawBytes], { type: 'audio/mp4' });
    await putProject({
      id: projectId,
      title: 'My test book',
      author: 'Dad',
      narrator: 'Dad',
      dedicatedTo: 'Kids',
      description: '',
      language: 'English',
      tags: [],
      coverColor: '#3D6352',
      hasCover: false,
      driveFolderId: 'folder-adopt-1',
      driveMetadataFileId: 'meta-adopt-1',
      syncStatus: 'uploading', // stranded by mobile PWA background suspension!
      createdAt: 1000,
      updatedAt: 4000,
    });
    await putRecording(
      {
        id: 'rec-stranded-ch1',
        projectId,
        name: 'Salut si mai faci',
        notes: '',
        orderIndex: 0,
        durationMs: 15000,
        mimeType: 'audio/mp4',
        extension: 'm4a',
        sampleRate: 48000,
        bitrateKbps: 128,
        channels: 1,
        fileSizeBytes: audioBytes.size,
        peaks: [0.5],
        syncStatus: 'uploading', // stranded mid-flight after PUT completed on Drive!
        createdAt: 4000,
        updatedAt: 4000,
      },
      audioBytes,
    );

    const remoteMeta: DriveProjectMetadataFile = {
      schemaVersion: 1,
      id: projectId,
      title: 'My test book',
      author: 'Dad',
      narrator: 'Dad',
      dedicatedTo: 'Kids',
      description: '',
      language: 'English',
      tags: [],
      coverColor: '#3D6352',
      createdAt: 1000,
      updatedAt: 2000,
      recordings: [],
    };

    const uploadedManifests: DriveProjectMetadataFile[] = [];
    let resumableUploadCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method || 'GET').toUpperCase();

      if (url.includes('/drive/v3/files/root-adopt?fields=')) {
        return jsonResponse({
          id: 'root-adopt',
          name: 'StoryTape Audiobooks',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('root-adopt') && url.includes('in+parents')) {
        return jsonResponse({ files: [] });
      }
      if (url.includes('/drive/v3/files/folder-adopt-1?fields=')) {
        return jsonResponse({
          id: 'folder-adopt-1',
          name: 'My test book',
          mimeType: 'application/vnd.google-apps.folder',
          ownedByMe: true,
        });
      }
      if (url.includes('folder-adopt-1') && url.includes('in+parents')) {
        return jsonResponse({
          files: [
            { id: 'meta-adopt-1', name: 'project.json', mimeType: 'application/json' },
            {
              id: 'drive-existing-orphan-binary',
              name: '01 - Salut si mai faci.m4a',
              mimeType: 'audio/mp4',
              size: String(audioBytes.size),
              md5Checksum: audioMd5,
            },
          ],
        });
      }
      if (url.includes('/files/meta-adopt-1?alt=media')) {
        return jsonResponse(remoteMeta);
      }
      if (url.includes('uploadType=resumable')) {
        resumableUploadCalls += 1;
        throw new Error('Should adopt existing Drive binary instead of uploading a duplicate');
      }
      if (url.includes('uploadType=multipart')) {
        uploadedManifests.push(
          extractMultipartJsonPayload<DriveProjectMetadataFile>(String(init?.body || '')),
        );
        return jsonResponse({
          id: 'meta-adopt-1',
          name: 'project.json',
          mimeType: 'application/json',
        });
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    // Startup recovery un-sticks stranded rows
    const recovered = await recoverInterruptedUploads();
    expect(recovered).toBe(2);

    const settings = { ...getDefaultSettings(), driveRootFolderId: 'root-adopt' };
    const res = await syncSingleProjectWithDrive(
      projectId,
      settings,
      undefined,
      new DriveClient('test-token'),
    );

    expect(resumableUploadCalls).toBe(0);
    expect(res.pushedRecordings).toBe(0);
    const finalRec = await getRecording('rec-stranded-ch1');
    expect(finalRec?.syncStatus).toBe('synced');
    expect(finalRec?.driveFileId).toBe('drive-existing-orphan-binary');
    expect((await getProject(projectId))?.syncStatus).toBe('synced');
    expect(uploadedManifests).toHaveLength(1);
    expect(uploadedManifests[0].recordings).toHaveLength(1);
    expect(uploadedManifests[0].recordings[0].driveFileId).toBe(
      'drive-existing-orphan-binary',
    );
  });
});

