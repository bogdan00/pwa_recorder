import { afterEach, describe, expect, it, vi } from 'vitest';
import { DriveClient } from '../driveClient';

describe('DriveClient access proposals API', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lists pending access proposals from Drive v3 API', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          accessProposals: [
            {
              proposalId: 'prop-1',
              requesterEmailAddress: 'uncle@example.com',
              recipientEmailAddress: 'uncle@example.com',
              rolesAndViews: [{ role: 'reader' }],
              requestMessage: 'Please let me listen to bedtime stories!',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const client = new DriveClient('test-token');
    const proposals = await client.listAccessProposals('folder-123');

    expect(proposals).toHaveLength(1);
    expect(proposals[0].proposalId).toBe('prop-1');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://www.googleapis.com/drive/v3/files/folder-123/accessproposals',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer test-token',
        }),
      }),
    );
  });

  it('returns an empty list gracefully when listAccessProposals returns 403 or 404', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('Forbidden', { status: 403 }))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new DriveClient('test-token');
    await expect(client.listAccessProposals('folder-403')).resolves.toEqual([]);
    await expect(client.listAccessProposals('folder-404')).resolves.toEqual([]);
  });

  it('resolves access proposals with ACCEPT (including role array) and DENY', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new DriveClient('test-token');

    await client.resolveAccessProposal('folder-123', 'prop-accept', {
      action: 'ACCEPT',
      role: 'reader',
      sendNotification: true,
    });

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://www.googleapis.com/drive/v3/files/folder-123/accessproposals/prop-accept:resolve',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          action: 'ACCEPT',
          sendNotification: true,
          role: ['reader'],
        }),
      }),
    );

    await client.resolveAccessProposal('folder-123', 'prop-deny', {
      action: 'DENY',
      sendNotification: false,
    });

    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://www.googleapis.com/drive/v3/files/folder-123/accessproposals/prop-deny:resolve',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          action: 'DENY',
          sendNotification: false,
        }),
      }),
    );
  });
});

describe('DriveClient resumable upload telemetry & request timeouts', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('logs upload_put_ok telemetry when resumable binary PUT succeeds', async () => {
    const { clearSyncDebugLog, getSyncDebugLog } = await import('../debugLog');
    clearSyncDebugLog();

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('', {
          status: 200,
          headers: {
            Location: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=sess-1',
          },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'uploaded-audio-1',
            name: '01 - Chapter.m4a',
            mimeType: 'audio/mp4',
            size: '12',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const client = new DriveClient('test-token');
    const uploaded = await client.uploadBinaryResumable(
      '01 - Chapter.m4a',
      'audio/mp4',
      'folder-1',
      new Blob(['audio-bytes!'], { type: 'audio/mp4' }),
    );

    expect(uploaded.id).toBe('uploaded-audio-1');
    const logs = getSyncDebugLog();
    const putOk = logs.find(
      (e) => e.category === 'drive_api' && e.event === 'upload_put_ok',
    );
    expect(putOk).toBeDefined();
    expect(putOk?.detail).toMatchObject({
      fileName: '01 - Chapter.m4a',
      fileId: 'uploaded-audio-1',
      status: 200,
    });
  });

  it('logs upload_put_error telemetry when resumable binary PUT returns HTTP error', async () => {
    const { clearSyncDebugLog, getSyncDebugLog } = await import('../debugLog');
    clearSyncDebugLog();

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('', {
          status: 200,
          headers: {
            Location: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=sess-err',
          },
        }),
      )
      .mockResolvedValueOnce(new Response('Backend Error', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new DriveClient('test-token');
    await expect(
      client.uploadBinaryResumable(
        '02 - Chapter.m4a',
        'audio/mp4',
        'folder-1',
        new Blob(['audio-bytes!'], { type: 'audio/mp4' }),
      ),
    ).rejects.toThrow(/Backend Error|503/);

    const logs = getSyncDebugLog();
    const putErr = logs.find(
      (e) => e.category === 'drive_api' && e.event === 'upload_put_error',
    );
    expect(putErr).toBeDefined();
    expect(putErr?.detail).toMatchObject({
      fileName: '02 - Chapter.m4a',
      status: 503,
    });
  });

  it('aborts hung Drive metadata requests via timeout signal and throws a descriptive timeout error', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new DriveClient('test-token');
    const pending = client.verifyFileExists('hung-file');
    const assertion = expect(pending).rejects.toThrow(/timed out/i);

    await vi.advanceTimersByTimeAsync(31_000);
    await assertion;
  });
});
