import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeWav } from '../../audio/wavEncoder';
import {
  putProject,
  putRecording,
  putRecordingBlob,
  resetDbConnectionForTests,
} from '../../storage/db';
import type { BookProject, Recording } from '../../types/models';
import {
  PLAYER_IDLE_RELEASE_MS,
  PlayerProvider,
  usePlayer,
  type PlayerContextValue,
} from '../PlayerContext';

interface MockAudioSession {
  type: string;
  history: string[];
}

interface MockMediaSession {
  metadata: unknown;
  playbackState: MediaSessionPlaybackState;
  handlers: Map<MediaSessionAction, MediaSessionActionHandler | null>;
  setActionHandler: ReturnType<typeof vi.fn>;
}

function setDocumentVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

function installMockAudioAndMediaSessions(): {
  audioSession: MockAudioSession;
  mediaSession: MockMediaSession;
  createdAudioElements: HTMLAudioElement[];
  revokedUrls: string[];
  cleanup: () => void;
} {
  let currentSessionType = 'auto';
  const audioSession: MockAudioSession = {
    get type() {
      return currentSessionType;
    },
    set type(next: string) {
      currentSessionType = next;
      audioSession.history.push(next);
    },
    history: [],
  };

  const handlers = new Map<MediaSessionAction, MediaSessionActionHandler | null>();
  const mediaSession: MockMediaSession = {
    metadata: null,
    playbackState: 'none',
    handlers,
    setActionHandler: vi.fn(
      (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
        handlers.set(action, handler);
      },
    ),
  };

  const nav = navigator as unknown as {
    audioSession?: unknown;
    mediaSession?: unknown;
  };
  const originalAudioSession = nav.audioSession;
  const originalMediaSession = nav.mediaSession;
  const originalMediaMetadata = globalThis.MediaMetadata;

  Object.defineProperty(navigator, 'audioSession', {
    configurable: true,
    writable: true,
    value: audioSession,
  });
  Object.defineProperty(navigator, 'mediaSession', {
    configurable: true,
    writable: true,
    value: mediaSession,
  });
  vi.stubGlobal(
    'MediaMetadata',
    class MockMediaMetadata {
      title: string;
      artist: string;
      album: string;
      artwork: unknown;
      constructor(init: {
        title?: string;
        artist?: string;
        album?: string;
        artwork?: unknown;
      }) {
        this.title = init.title ?? '';
        this.artist = init.artist ?? '';
        this.album = init.album ?? '';
        this.artwork = init.artwork;
      }
    },
  );

  const createdAudioElements: Array<HTMLAudioElement & { triggerEnded: () => void }> = [];
  function MockAudio(src?: string) {
    const el = document.createElement('audio') as HTMLAudioElement & {
      triggerEnded: () => void;
    };
    if (src) el.src = src;
    let paused = true;
    let currentTime = 0;
    let duration = 60;
    let ended = false;
    const readyState = 4;

    Object.defineProperties(el, {
      paused: { configurable: true, get: () => paused },
      ended: { configurable: true, get: () => ended },
      readyState: { configurable: true, get: () => readyState },
      duration: {
        configurable: true,
        get: () => duration,
        set: (val: number) => {
          duration = val;
        },
      },
      currentTime: {
        configurable: true,
        get: () => currentTime,
        set: (val: number) => {
          currentTime = val;
        },
      },
    });
    el.load = vi.fn(() => {
      ended = false;
    });
    el.play = vi.fn(async () => {
      paused = false;
      ended = false;
      el.dispatchEvent(new Event('play'));
    });
    el.pause = vi.fn(() => {
      if (!paused) {
        paused = true;
        el.dispatchEvent(new Event('pause'));
      }
    });
    el.triggerEnded = () => {
      paused = true;
      ended = true;
      el.dispatchEvent(new Event('ended'));
    };
    createdAudioElements.push(el);
    return el;
  }
  vi.stubGlobal('Audio', MockAudio);

  let urlSeq = 0;
  const revokedUrls: string[] = [];
  vi.spyOn(URL, 'createObjectURL').mockImplementation(
    () => `blob:storytape-test-${++urlSeq}`,
  );
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
    revokedUrls.push(url);
  });

  return {
    audioSession,
    mediaSession,
    createdAudioElements,
    revokedUrls,
    cleanup() {
      if (originalAudioSession === undefined) {
        delete nav.audioSession;
      } else {
        Object.defineProperty(navigator, 'audioSession', {
          configurable: true,
          writable: true,
          value: originalAudioSession,
        });
      }
      if (originalMediaSession === undefined) {
        delete nav.mediaSession;
      } else {
        Object.defineProperty(navigator, 'mediaSession', {
          configurable: true,
          writable: true,
          value: originalMediaSession,
        });
      }
      vi.stubGlobal('MediaMetadata', originalMediaMetadata);
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    },
  };
}

async function seedBookAndChapter(): Promise<{
  project: BookProject;
  recording: Recording;
}> {
  const now = Date.now();
  const project: BookProject = {
    id: 'book-idle-test',
    title: 'Goodnight Story',
    author: 'Author',
    narrator: 'Mom',
    dedicatedTo: '',
    description: '',
    language: 'English',
    tags: [],
    coverColor: '#1f2937',
    hasCover: false,
    syncStatus: 'local_only',
    createdAt: now,
    updatedAt: now,
  };
  const wavBlob = encodeWav([new Float32Array(8000).fill(0.1)], 8000, 16);
  const recording: Recording = {
    id: 'rec-idle-1',
    projectId: project.id,
    name: 'Chapter 1',
    notes: '',
    orderIndex: 0,
    durationMs: 60_000,
    mimeType: 'audio/wav',
    extension: 'wav',
    fileSizeBytes: wavBlob.size,
    sampleRate: 8000,
    bitDepth: 16,
    channels: 1,
    peaks: [0.1, 0.2, 0.15],
    recordedBy: 'Mom',
    syncStatus: 'local_only',
    createdAt: now,
    updatedAt: now,
  };

  await putProject(project);
  await putRecording(recording);
  await putRecordingBlob(recording.id, wavBlob);
  return { project, recording };
}

function Harness({ onReady }: { onReady: (api: PlayerContextValue) => void }) {
  const api = usePlayer();
  onReady(api);
  return null;
}

describe('PlayerContext idle & background iOS audio/media session release (ADR-08, CUJ-05)', () => {
  beforeEach(async () => {
    setDocumentVisibility('visible');
    await resetDbConnectionForTests();
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase('storytape-db');
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    });
    vi.useFakeTimers({
      shouldAdvanceTime: false,
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
  });

  afterEach(() => {
    setDocumentVisibility('visible');
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('releases audioSession, mediaSession, and blob URL immediately when paused and backgrounded, then seamlessly resumes from saved position on Play', async () => {
    const mocks = installMockAudioAndMediaSessions();
    try {
      const { project, recording } = await seedBookAndChapter();
      let api!: PlayerContextValue;
      const { unmount } = render(
        <PlayerProvider>
          <Harness
            onReady={(a) => {
              api = a;
            }}
          />
        </PlayerProvider>,
      );

      // 1. Start playing -> acquires playback audioSession & lock-screen Media Session
      await act(async () => {
        await api.playChapter(project, [recording], recording.id);
      });
      expect(api.isPlaying).toBe(true);
      expect(mocks.audioSession.type).toBe('playback');
      expect(mocks.mediaSession.playbackState).toBe('playing');
      expect(mocks.mediaSession.metadata).not.toBeNull();
      expect(mocks.mediaSession.handlers.get('play')).toBeTypeOf('function');

      const audioEl = mocks.createdAudioElements[0];
      expect(audioEl.src).toContain('blob:storytape-test-');

      // 2. Active playback MUST survive locking the screen (visibilityState -> 'hidden')
      audioEl.currentTime = 24;
      await act(async () => {
        setDocumentVisibility('hidden');
      });
      expect(api.isPlaying).toBe(true);
      expect(mocks.audioSession.type).toBe('playback');
      expect(mocks.mediaSession.playbackState).toBe('playing');
      expect(audioEl.src).toContain('blob:storytape-test-');

      // 3. Return to foreground, pause at 24s, then background -> releases everything immediately
      await act(async () => {
        setDocumentVisibility('visible');
        await api.togglePlayPause();
      });
      expect(api.isPlaying).toBe(false);
      expect(mocks.mediaSession.playbackState).toBe('paused');

      await act(async () => {
        setDocumentVisibility('hidden');
      });
      expect(mocks.audioSession.type).toBe('auto');
      expect(mocks.mediaSession.playbackState).toBe('none');
      expect(mocks.mediaSession.metadata).toBeNull();
      expect(mocks.mediaSession.handlers.get('play')).toBeNull();
      expect(mocks.mediaSession.handlers.get('pause')).toBeNull();
      expect(audioEl.hasAttribute('src')).toBe(false);
      expect(mocks.revokedUrls.length).toBeGreaterThanOrEqual(1);
      // Loaded UI state & position remain preserved!
      expect(api.project?.id).toBe(project.id);
      expect(api.currentRecording?.id).toBe(recording.id);
      expect(api.currentTime).toBe(24);

      // 4. Return to foreground and tap Play -> transparently rehydrates & resumes at 24s!
      await act(async () => {
        setDocumentVisibility('visible');
        await api.togglePlayPause();
      });
      expect(api.isPlaying).toBe(true);
      expect(mocks.audioSession.type).toBe('playback');
      expect(mocks.mediaSession.playbackState).toBe('playing');
      expect(mocks.mediaSession.metadata).not.toBeNull();
      expect(audioEl.src).toContain('blob:storytape-test-');
      expect(audioEl.currentTime).toBe(24);

      unmount();
    } finally {
      mocks.cleanup();
    }
  });

  it('auto-releases paused audio/media sessions after PLAYER_IDLE_RELEASE_MS and immediately on sleep timer expiry, book completion, pauseForRecording, and closePlayer', async () => {
    const mocks = installMockAudioAndMediaSessions();
    try {
      const { project, recording } = await seedBookAndChapter();
      let api!: PlayerContextValue;
      const { unmount } = render(
        <PlayerProvider>
          <Harness
            onReady={(a) => {
              api = a;
            }}
          />
        </PlayerProvider>,
      );

      // Never-played pauseForRecording MUST NOT touch audioSession or mediaSession
      act(() => {
        api.pauseForRecording();
      });
      expect(mocks.audioSession.history).toEqual([]);
      expect(mocks.mediaSession.setActionHandler).not.toHaveBeenCalled();

      // Play then pause in foreground -> stays warm before 2m, releases cleanly at 2m
      await act(async () => {
        await api.playChapter(project, [recording], recording.id);
      });
      const audioEl = mocks.createdAudioElements[0] as HTMLAudioElement & {
        triggerEnded: () => void;
      };
      audioEl.currentTime = 15;
      await act(async () => {
        await api.togglePlayPause();
      });
      expect(mocks.audioSession.type).toBe('playback');
      expect(mocks.mediaSession.playbackState).toBe('paused');

      act(() => {
        vi.advanceTimersByTime(PLAYER_IDLE_RELEASE_MS - 1000);
      });
      expect(mocks.audioSession.type).toBe('playback');

      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(mocks.audioSession.type).toBe('auto');
      expect(mocks.mediaSession.playbackState).toBe('none');
      expect(mocks.mediaSession.metadata).toBeNull();
      expect(audioEl.hasAttribute('src')).toBe(false);

      // Re-play + 10m sleep timer expiry -> releases audioSession & mediaSession immediately
      await act(async () => {
        await api.togglePlayPause();
      });
      expect(api.isPlaying).toBe(true);
      expect(mocks.audioSession.type).toBe('playback');

      act(() => {
        api.setSleepTimer('10m');
      });
      act(() => {
        vi.advanceTimersByTime(10 * 60 * 1000);
      });
      expect(api.isPlaying).toBe(false);
      expect(mocks.audioSession.type).toBe('auto');
      expect(mocks.mediaSession.playbackState).toBe('none');
      expect(mocks.mediaSession.metadata).toBeNull();
      expect(audioEl.hasAttribute('src')).toBe(false);

      // Re-play final chapter to natural completion -> releases immediately
      await act(async () => {
        await api.togglePlayPause();
      });
      expect(mocks.audioSession.type).toBe('playback');
      act(() => {
        audioEl.triggerEnded();
      });
      expect(api.isPlaying).toBe(false);
      expect(mocks.audioSession.type).toBe('auto');
      expect(mocks.mediaSession.playbackState).toBe('none');
      expect(mocks.mediaSession.metadata).toBeNull();

      // Re-play + closePlayer -> resets everything cleanly
      await act(async () => {
        await api.togglePlayPause();
      });
      expect(mocks.audioSession.type).toBe('playback');
      act(() => {
        api.closePlayer();
      });
      expect(api.project).toBeNull();
      expect(mocks.audioSession.type).toBe('auto');
      expect(mocks.mediaSession.playbackState).toBe('none');
      expect(mocks.mediaSession.metadata).toBeNull();

      unmount();
    } finally {
      mocks.cleanup();
    }
  });
});
