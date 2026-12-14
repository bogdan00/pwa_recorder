import type {
  ActiveDraft,
  AudioDeviceSettings,
  AudioQualitySettings,
  ChannelCountOption,
} from '../types/models';
import {
  deleteDraft,
  getDraft,
  loadDraftChunks,
  replaceDraftSnapshot,
  saveDraftChunkAndMeta,
} from '../storage/db';
import { createId, downsamplePeaks } from '../utils/format';
import { acquireMicStream } from './audioDevices';
import { BackgroundCaptureKeepalive } from './backgroundCaptureKeepalive';
import {
  buildStudioInputStrip,
  type SoftwareAutoGainController,
} from './inputStrip';
import { encodeAudio, type EncodedAudioResult } from './nativeEncoder';
import {
  type ActiveChimeCursor,
  drainRemainingChimesToInterleavedPcm,
  MAX_CONCURRENT_CHIMES,
  mixChimesIntoInterleavedPcm,
  synthesizePageTurnChime,
} from './pageTurnChime';
import {
  attachPcmCapture,
  type PcmCaptureHandle,
  teardownPcmCapture,
} from './pcmCapture';
import { PcmTimeline } from './pcmTimeline';
import { QualityMonitorClient } from './qualityMonitorClient';
import {
  type CapturedTrackSettingsSummary,
  type RecordingPerfSnapshot,
  setLastRecordingPerfSnapshot,
} from './recordingPerfTelemetry';
import type { RecordingQualityReport } from './recordingQualityAnalyzer';
import {
  attachTrackProcessorCapture,
  supportsAudioTrackProcessor,
  teardownTrackProcessorCapture,
  type TrackProcessorCaptureHandle,
} from './trackProcessorCapture';
import { encodeWav } from './wavEncoder';

export type StudioPhase = 'idle' | 'recording' | 'paused' | 'playing';

export interface StudioSnapshot {
  phase: StudioPhase;
  durationMs: number;
  playheadMs: number;
  liveLevel: number;
  peaks: number[];
  chimeMarkersMs: number[];
  canUndoTrim: boolean;
  activeDeviceLabel: string;
  actualSampleRate: number;
  channels: ChannelCountOption;
  draftId: string | null;
  captureWarning?: string | null;
}

export interface LiveWaveformState {
  phase: StudioPhase;
  durationMs: number;
  playheadMs: number;
  liveLevel: number;
  peaks: readonly number[];
  chimeMarkersMs: readonly number[];
  lastChunkPerfMs: number;
  isLiveClockActive: boolean;
}

export interface StartRecordingFeedback {
  usedFallbackDevice: boolean;
  fallbackReason?: string;
}

export interface StartRecordingOptions {
  /**
   * Opt-in iOS lock-screen looping `<audio>` + `play-and-record` audioSession workaround.
   * Defaults to `false` to prevent OS audio-session contention and choppy mic capture.
   */
  backgroundKeepalive?: boolean;
}

export interface CaptureBackendDiagnostics {
  trackProcessorActive: boolean;
  workletActive: boolean;
  scriptProcessorActive: boolean;
  outputCtxRunning: boolean;
  qualityWorkerActive: boolean;
}

const DRAFT_FLUSH_SECONDS = 5;
const LIVE_TIME_EMIT_INTERVAL_MS = 65; // ~15 Hz direct timer DOM updates (zero React re-renders)
const CAPTURE_WATCHDOG_INTERVAL_MS = 2000;
const EMPTY_PEAKS: readonly number[] = [];
const EMPTY_CHIME_MARKERS: readonly number[] = [];

function nowPerfMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

export class RecordingEngine {
  private projectId: string;
  private projectTitle: string;
  private draftId: string | null = null;
  private phase: StudioPhase = 'idle';
  private timeline: PcmTimeline | null = null;
  private playheadMs = 0;
  private liveLevel = 0;
  private lastChunkPerfMs = 0;
  private lastEmitPerfMs = 0;
  private hasEmittedFirstChunkInSession = false;
  private captureWarning: string | null = null;

  // Capture graph (mutually exclusive: TrackProcessor primary on Chromium/Android, AudioWorklet fallback on Safari/Firefox)
  private audioCtx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private inputStripNodes: AudioNode[] = [];
  private updateAutoGain:
    | ((samples: Float32Array, durationSec: number) => number)
    | null = null;
  private activeAutoGainController: SoftwareAutoGainController | null = null;
  private activeCompressorNode: DynamicsCompressorNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private captureHandle: PcmCaptureHandle | null = null;
  private trackProcessorHandle: TrackProcessorCaptureHandle | null = null;
  private activeDeviceLabel = '';

  // Dedicated Web Worker live recording quality monitor (Plan #3)
  private qualityMonitor = new QualityMonitorClient();

  // Lightweight zero-allocation take-wide telemetry (persisted across pause/resume within a take)
  private perfSessionChunks = 0;
  private perfChunkGapSumMs = 0;
  private perfChunkGapCount = 0;
  private perfMaxChunkGapMs = 0;
  private perfChunksOver60ms = 0;
  private perfPrevChunkMs = 0;
  private perfSoftwareAgcActive = false;
  private perfNativeAgcActive = false;
  private perfTrackSettings: CapturedTrackSettingsSummary | undefined;
  private perfPeakLevel = 0;
  private perfSaturatedChunks = 0;
  private perfMinCompressorReductionDb = 0;
  private perfTimestampGapCount = 0;
  private perfMaxTimestampGapMs = 0;
  private perfTakeSegments = 0;
  private perfCaptureMode: RecordingPerfSnapshot['captureMode'] = 'none';

  // iOS background/lock-screen keepalive (opt-in, OFF by default) & interruption recovery
  private bgKeepalive: BackgroundCaptureKeepalive;
  private backgroundKeepaliveEnabled = false;
  private ctxStateChangeHandler: (() => void) | null = null;
  private watchedAudioTrack: MediaStreamTrack | null = null;
  private trackEndedHandler: (() => void) | null = null;
  private trackMuteHandler: (() => void) | null = null;
  private trackUnmuteHandler: (() => void) | null = null;
  private captureVisibilityHandler: (() => void) | null = null;
  private captureWatchdogId: number | null = null;

  // Preview playback graph
  private previewSource: AudioBufferSourceNode | null = null;
  private previewStartCtxTime = 0;
  private previewStartOffsetMs = 0;
  private previewRafId: number | null = null;

  // Page-turn chime live PCM mixer queue & READY audible preview source
  private activeChimes: ActiveChimeCursor[] = [];
  private chimePreviewSource: AudioBufferSourceNode | null = null;

  // Crash-safe IndexedDB chunk accumulator
  private pendingPersistBuffers: Float32Array[] = [];
  private pendingPersistSamples = 0;
  private persistedChunkCount = 0;
  private draftPersistQueue: Promise<void> = Promise.resolve();

  // Wake Lock
  private wakeLock: WakeLockSentinel | null = null;
  private keepScreenAwake = true;

  // Monotonic cancellation epoch preventing stale in-flight beginMicCapture awaits
  // from re-entering 'recording' after pause/discard/dispose.
  private captureEpoch = 0;

  // Listeners
  private listeners = new Set<(snap: StudioSnapshot) => void>();
  private timeListeners = new Set<
    (playheadMs: number, durationMs: number) => void
  >();
  private visibilityHandler: (() => void) | null = null;
  private idleVisibilityHandler: (() => void) | null = null;

  constructor(projectId: string, projectTitle = 'StoryTape') {
    this.projectId = projectId;
    this.projectTitle = projectTitle;
    this.bgKeepalive = new BackgroundCaptureKeepalive({
      onSessionStateChange: (state) => {
        if (this.phase !== 'recording') return;
        if (state === 'interrupted') {
          void this.flushPendingDraftToDb();
        } else if (state === 'active') {
          this.attemptCaptureResume();
        }
      },
    });
    if (typeof document !== 'undefined') {
      this.idleVisibilityHandler = () => {
        if (document.visibilityState !== 'hidden') return;
        if (this.phase === 'recording') return;
        this.stopChimePreview();
        if (this.phase === 'playing') {
          this.pausePreview();
        } else {
          void this.suspendAudioContextIfIdle();
        }
      };
      document.addEventListener('visibilitychange', this.idleVisibilityHandler);
    }
  }

  subscribe(listener: (snap: StudioSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Lightweight direct-DOM clock listener fired at ~15Hz during recording and preview
   * playback (and on every snapshot transition) so the timer text updates with zero
   * React re-renders.
   */
  subscribeTime(
    listener: (playheadMs: number, durationMs: number) => void,
  ): () => void {
    this.timeListeners.add(listener);
    listener(this.playheadMs, this.timeline?.getDurationMs() ?? 0);
    return () => {
      this.timeListeners.delete(listener);
    };
  }

  /**
   * Decoupled <= 1 Hz subscription to off-main-thread Dedicated Web Worker
   * recording quality health reports.
   */
  subscribeQuality(
    listener: (report: RecordingQualityReport | null) => void,
  ): () => void {
    return this.qualityMonitor.subscribe(listener);
  }

  /**
   * Read-only diagnostic state for formal conformance and telemetry verification.
   */
  getCaptureBackendDiagnostics(): CaptureBackendDiagnostics {
    return {
      trackProcessorActive: this.trackProcessorHandle !== null,
      workletActive: this.captureHandle?.workletNode !== null && this.captureHandle?.workletNode !== undefined,
      scriptProcessorActive: this.captureHandle?.scriptNode !== null && this.captureHandle?.scriptNode !== undefined,
      outputCtxRunning: this.audioCtx?.state === 'running',
      qualityWorkerActive: this.qualityMonitor.isWorkerActive(),
    };
  }

  dismissCaptureWarning(): void {
    if (!this.captureWarning) return;
    this.captureWarning = null;
    this.emit();
  }

  getSnapshot(): StudioSnapshot {
    return {
      phase: this.phase,
      durationMs: this.timeline?.getDurationMs() ?? 0,
      playheadMs: this.playheadMs,
      liveLevel: this.liveLevel,
      peaks: this.timeline?.getPeaks() ?? [],
      chimeMarkersMs: this.timeline
        ? this.timeline.getChimeMarkersMs().slice()
        : [],
      canUndoTrim: this.timeline?.canUndoTruncate() ?? false,
      activeDeviceLabel: this.activeDeviceLabel,
      actualSampleRate: this.timeline?.sampleRate ?? 44100,
      channels: this.timeline?.channels ?? 1,
      draftId: this.draftId,
      captureWarning: this.captureWarning,
    };
  }

  /**
   * Zero-copy live waveform state read directly from the canvas rAF loop
   * at 60/120 fps without triggering React re-renders or copying the peaks array.
   */
  getLiveRenderState(): LiveWaveformState {
    const durationMs = this.timeline?.getDurationMs() ?? 0;
    let playheadMs = this.playheadMs;
    let isLiveClockActive = false;

    if (this.phase === 'recording' && this.timeline) {
      isLiveClockActive = true;
    } else if (
      this.phase === 'playing' &&
      this.audioCtx &&
      this.timeline &&
      this.previewSource
    ) {
      const elapsedMs = Math.max(
        0,
        (this.audioCtx.currentTime - this.previewStartCtxTime) * 1000,
      );
      playheadMs = Math.min(durationMs, this.previewStartOffsetMs + elapsedMs);
      isLiveClockActive = true;
    }

    return {
      phase: this.phase,
      durationMs,
      playheadMs,
      liveLevel: this.liveLevel,
      peaks: this.timeline ? this.timeline.getPeaks() : EMPTY_PEAKS,
      chimeMarkersMs: this.timeline
        ? this.timeline.getChimeMarkersMs()
        : EMPTY_CHIME_MARKERS,
      lastChunkPerfMs: this.lastChunkPerfMs,
      isLiveClockActive,
    };
  }

  private emitTime(): void {
    this.lastEmitPerfMs = nowPerfMs();
    if (this.timeListeners.size === 0) return;
    const durationMs = this.timeline?.getDurationMs() ?? 0;
    this.timeListeners.forEach((fn) => fn(this.playheadMs, durationMs));
  }

  private emit(): void {
    this.lastEmitPerfMs = nowPerfMs();
    const snap = this.getSnapshot();
    this.listeners.forEach((fn) => fn(snap));
    if (this.timeListeners.size > 0) {
      this.timeListeners.forEach((fn) => fn(snap.playheadMs, snap.durationMs));
    }
  }

  /**
   * Restore an unfinished recording draft from IndexedDB in paused state.
   */
  async loadDraft(draftId: string): Promise<boolean> {
    const draft = await getDraft(draftId);
    if (!draft) return false;
    const chunks = await loadDraftChunks(draftId);
    if (chunks.length === 0) return false;

    this.draftId = draft.id;
    this.timeline = new PcmTimeline(draft.sampleRate, draft.channels);
    this.timeline.loadFromChunks(chunks, draft.peaks);
    this.persistedChunkCount = chunks.length;
    this.phase = 'paused';
    this.playheadMs = this.timeline.getDurationMs();
    this.emit();
    return true;
  }

  /**
   * Start a fresh recording or safely append at the end of a paused take.
   */
  async startOrResumeFromEnd(
    deviceSettings: AudioDeviceSettings,
    quality: AudioQualitySettings,
    keepScreenAwake: boolean,
    options?: StartRecordingOptions,
  ): Promise<StartRecordingFeedback> {
    this.stopPreviewPlayback();
    this.keepScreenAwake = keepScreenAwake;
    this.backgroundKeepaliveEnabled = Boolean(options?.backgroundKeepalive);

    if (this.timeline) {
      // Safe default: snap playhead to end and continue appending with click-free fade-in
      this.playheadMs = this.timeline.getDurationMs();
      this.timeline.clearUndo();
      this.timeline.armResumeFadeIn();
    }

    return this.beginMicCapture(deviceSettings, quality);
  }

  /**
   * Punch-in: truncates everything after current playheadMs (15ms anti-click splice + undo snapshot)
   * and immediately resumes recording from that exact position.
   */
  async punchInFromPlayhead(
    deviceSettings: AudioDeviceSettings,
    quality: AudioQualitySettings,
    keepScreenAwake: boolean,
    options?: StartRecordingOptions,
  ): Promise<StartRecordingFeedback & { trimmedMs: number }> {
    this.syncPreviewPlayhead();
    this.stopPreviewPlayback();
    this.keepScreenAwake = keepScreenAwake;
    this.backgroundKeepaliveEnabled = Boolean(options?.backgroundKeepalive);

    let trimmedMs = 0;
    if (this.timeline) {
      const targetFrame = this.timeline.msToFrame(this.playheadMs);
      const res = this.timeline.truncateAtFrame(targetFrame);
      trimmedMs = res.trimmedMs;
      this.playheadMs = res.newDurationMs;
      await this.syncFullDraftToDb();
    }

    const feedback = await this.beginMicCapture(deviceSettings, quality);
    return { ...feedback, trimmedMs };
  }

  /**
   * Trims everything after current playheadMs (15ms smooth tail fade-out + 1-step undo snapshot)
   * without restarting the microphone — used by "Stop here" so the user can cut trailing noise
   * and immediately save the recording.
   */
  async trimToPlayhead(): Promise<{ trimmedMs: number; newDurationMs: number }> {
    this.syncPreviewPlayhead();
    this.stopPreviewPlayback();
    if (this.phase === 'recording') {
      await this.pause();
    }

    if (!this.timeline) {
      await this.suspendAudioContextIfIdle();
      return { trimmedMs: 0, newDurationMs: 0 };
    }

    const targetFrame = this.timeline.msToFrame(this.playheadMs);
    const res = this.timeline.truncateAtFrame(targetFrame);
    this.playheadMs = res.newDurationMs;
    this.phase = res.newDurationMs > 0 ? 'paused' : 'idle';
    await this.suspendAudioContextIfIdle();
    await this.syncFullDraftToDb();
    this.emit();
    return res;
  }

  /**
   * Restores the tail removed by the most recent punch-in (while paused).
   */
  async undoLastTrim(): Promise<boolean> {
    if (!this.timeline || !this.timeline.canUndoTruncate()) return false;
    if (this.phase === 'recording') {
      await this.pause();
    }
    this.stopPreviewPlayback();
    const ok = this.timeline.undoTruncate();
    if (ok) {
      const restoredDurationMs = this.timeline.getDurationMs();
      this.playheadMs = restoredDurationMs;
      this.phase = restoredDurationMs > 0 ? 'paused' : 'idle';
      await this.suspendAudioContextIfIdle();
      await this.syncFullDraftToDb();
      this.emit();
    }
    return ok;
  }

  /**
   * Queues a sample-accurate Yoto-style storybook page-turn chime directly into
   * the live recording PCM timeline (only while actively recording).
   *
   * Never opens or resumes an output AudioContext during live capture, preserving
   * zero duplex contention (`zero_duplex_output_during_track_processor`) and
   * eliminating acoustic speaker-to-mic double-ding bleed.
   */
  triggerPageTurnChime(): boolean {
    if (this.phase !== 'recording' || !this.timeline) {
      return false;
    }
    const samples = synthesizePageTurnChime(this.timeline.sampleRate);
    if (this.activeChimes.length >= MAX_CONCURRENT_CHIMES) {
      this.activeChimes.shift();
    }
    this.activeChimes.push({ samples, offsetFrames: 0 });
    this.timeline.addChimeMarker(this.timeline.getDurationMs());
    this.emit();
    return true;
  }

  /**
   * Audibly previews the synthesized Yoto-style page-turn chime when not actively
   * recording (e.g., READY state before tapping Record).
   * Strictly forbidden during active recording to preserve zero-duplex invariants.
   */
  async previewPageTurnChime(): Promise<boolean> {
    if (this.phase === 'recording') {
      return false;
    }
    const myEpoch = this.captureEpoch;
    this.stopChimePreview();
    const ctx = await this.ensureAudioContext(this.timeline?.sampleRate);
    // Re-check after async resume in case recording/discard/dispose started mid-await
    if (myEpoch !== this.captureEpoch || (this.phase as StudioPhase) === 'recording') {
      void this.suspendAudioContextIfIdle();
      return false;
    }
    const samples = synthesizePageTurnChime(ctx.sampleRate);
    const buffer = ctx.createBuffer(1, samples.length, ctx.sampleRate);
    buffer.copyToChannel(new Float32Array(samples), 0);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    this.chimePreviewSource = source;
    source.onended = () => {
      if (this.chimePreviewSource === source) {
        this.chimePreviewSource = null;
        void this.suspendAudioContextIfIdle();
      }
    };
    source.start(0);
    return true;
  }

  async pause(): Promise<void> {
    this.captureEpoch += 1;
    if (this.phase !== 'recording') return;

    this.qualityMonitor.flush();
    this.recordSessionPerfTelemetry();
    this.teardownMicCapture();
    // If a page-turn chime was tapped right before Pause, finish rendering its decay
    // cleanly into the timeline & draft buffer so it never cuts off mid-ring.
    if (this.timeline && this.activeChimes.length > 0) {
      const tail = drainRemainingChimesToInterleavedPcm(
        this.timeline.channels,
        this.timeline.sampleRate,
        this.activeChimes,
      );
      if (tail) {
        this.timeline.appendFrames(tail.pcm, tail.peaks);
        this.pendingPersistBuffers.push(tail.pcm);
        this.pendingPersistSamples += tail.pcm.length;
      }
    }
    // Apply 15ms raised-cosine tail fade-out and arm 15ms fade-in for click-free Resume
    this.timeline?.markPauseBoundary();
    this.liveLevel = 0;
    this.phase = 'paused';
    this.playheadMs = this.timeline?.getDurationMs() ?? 0;
    this.emit();

    await this.suspendAudioContextIfIdle();
    await this.flushPendingDraftToDb();
    await this.releaseWakeLock();
  }

  /**
   * Seek playhead while paused or playing (used by drag-to-scrub waveform & -5s/+5s buttons).
   * Explicitly disabled while recording so playhead always tracks the live recording tail.
   */
  seekToMs(ms: number): void {
    if (this.phase === 'recording') return;
    const safeMs = Number.isFinite(ms) ? ms : 0;
    const maxMs = this.timeline?.getDurationMs() ?? 0;
    const clamped = Math.max(0, Math.min(safeMs, maxMs));
    this.playheadMs = clamped;

    if (this.phase === 'playing') {
      this.stopPreviewPlayback();
      void this.playPreviewFromPlayhead();
      return;
    }

    this.emit();
  }

  async playPreviewFromPlayhead(): Promise<void> {
    if (!this.timeline || this.timeline.getTotalFrames() === 0) return;
    if (this.phase === 'recording') {
      await this.pause();
    }

    this.stopChimePreview();
    this.stopPreviewPlayback();

    const durationMs = this.timeline.getDurationMs();
    if (this.playheadMs >= durationMs - 40) {
      // If playhead is already at the very end, restart preview from the beginning (00:00.0)
      this.playheadMs = 0;
    }

    const ctx = await this.ensureAudioContext(this.timeline.sampleRate);
    const startFrame = this.timeline.msToFrame(this.playheadMs);
    const totalFrames = this.timeline.getTotalFrames();
    const length = totalFrames - startFrame;
    if (length <= 0) return;

    const channelData = this.timeline.extractChannelData(startFrame, totalFrames);
    const audioBuffer = ctx.createBuffer(
      this.timeline.channels,
      length,
      this.timeline.sampleRate,
    );
    for (let ch = 0; ch < this.timeline.channels; ch += 1) {
      audioBuffer.copyToChannel(new Float32Array(channelData[ch]), ch);
    }

    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(ctx.destination);

    this.previewSource = source;
    this.previewStartCtxTime = ctx.currentTime;
    this.previewStartOffsetMs = this.playheadMs;
    this.lastChunkPerfMs = nowPerfMs();
    this.phase = 'playing';

    source.onended = () => {
      if (this.previewSource !== source) return;
      this.previewSource = null;
      if (this.previewRafId !== null) {
        window.cancelAnimationFrame(this.previewRafId);
        this.previewRafId = null;
      }
      this.playheadMs = this.timeline?.getDurationMs() ?? 0;
      this.phase = 'paused';
      void this.suspendAudioContextIfIdle();
      this.emit();
    };

    source.start(0);
    this.emit();

    const step = () => {
      if (this.phase !== 'playing' || !this.audioCtx || !this.timeline) return;
      const elapsedMs = (this.audioCtx.currentTime - this.previewStartCtxTime) * 1000;
      this.playheadMs = Math.min(
        this.timeline.getDurationMs(),
        this.previewStartOffsetMs + elapsedMs,
      );
      if (nowPerfMs() - this.lastEmitPerfMs >= LIVE_TIME_EMIT_INTERVAL_MS) {
        this.emitTime();
      }
      this.previewRafId = window.requestAnimationFrame(step);
    };
    this.previewRafId = window.requestAnimationFrame(step);
  }

  pausePreview(): void {
    if (this.phase !== 'playing') return;
    this.syncPreviewPlayhead();
    this.stopPreviewPlayback();
    this.phase = 'paused';
    void this.suspendAudioContextIfIdle();
    this.emit();
  }

  async pauseForStopPrompt(): Promise<void> {
    if (this.phase === 'recording') {
      await this.pause();
    } else if (this.phase === 'playing') {
      this.pausePreview();
    }
  }

  /**
   * Non-destructively extracts up to `maxDurationSec` from the beginning of the
   * current PCM timeline for post-capture on-device chapter title intelligence (ADR-14).
   * Never runs during active capture and never mutates timeline state.
   */
  extractOpeningAudio(maxDurationSec = 40): {
    channels: Float32Array[];
    sampleRate: number;
  } | null {
    if (!this.timeline || this.timeline.getTotalFrames() === 0) {
      return null;
    }
    const sampleRate = this.timeline.sampleRate;
    const maxFrames = Math.min(
      this.timeline.getTotalFrames(),
      Math.max(1, Math.round(maxDurationSec * sampleRate)),
    );
    return {
      channels: this.timeline.extractChannelData(0, maxFrames),
      sampleRate,
    };
  }

  async finalizeAndEncode(
    quality: AudioQualitySettings,
    onProgress?: (ratio: number) => void,
    options?: { captureLocalMaster?: boolean },
  ): Promise<{
    encoded: EncodedAudioResult;
    localMaster?: {
      blob: Blob;
      sampleRate: number;
      bitDepth: 32;
      channels: ChannelCountOption;
    };
    durationMs: number;
    overviewPeaks: number[];
    deviceLabel: string;
  }> {
    if (!this.timeline || this.timeline.getTotalFrames() === 0) {
      throw new Error('No audio recorded yet.');
    }
    await this.pauseForStopPrompt();

    const durationMs = this.timeline.getDurationMs();
    const overviewPeaks = downsamplePeaks(this.timeline.getPeaks(), 140);
    const channels = this.timeline.extractChannelData();
    const sourceRate = this.timeline.sampleRate;
    const sourceChannels = this.timeline.channels;

    const encoded = await encodeAudio(
      channels,
      sourceRate,
      quality,
      options?.captureLocalMaster
        ? (ratio) => onProgress?.(Math.min(0.88, ratio * 0.88))
        : onProgress,
    );

    let localMaster:
      | {
          blob: Blob;
          sampleRate: number;
          bitDepth: 32;
          channels: ChannelCountOption;
        }
      | undefined;

    if (options?.captureLocalMaster) {
      // Uncompressed 32-bit IEEE Float WAV at raw hardware sample rate (zero resampling / zero quantization loss)
      const masterBlob = encodeWav(channels, sourceRate, 32);
      localMaster = {
        blob: masterBlob,
        sampleRate: sourceRate,
        bitDepth: 32,
        channels: sourceChannels,
      };
      onProgress?.(1);
    }

    const oldDraftId = this.draftId;
    const deviceLabel = this.activeDeviceLabel;
    this.resetInternalState();
    await this.suspendAudioContextIfIdle();

    if (oldDraftId) {
      await this.enqueueDraftPersist(() =>
        deleteDraft(oldDraftId).catch(() => {}),
      );
    }

    return { encoded, localMaster, durationMs, overviewPeaks, deviceLabel };
  }

  async discard(): Promise<void> {
    this.captureEpoch += 1;
    this.stopChimePreview();
    this.stopPreviewPlayback();
    this.teardownMicCapture();
    await this.releaseWakeLock();

    const oldDraftId = this.draftId;
    this.resetInternalState();
    await this.suspendAudioContextIfIdle();
    this.emit();

    if (oldDraftId) {
      await this.enqueueDraftPersist(() =>
        deleteDraft(oldDraftId).catch(() => {}),
      );
    }
  }

  async dispose(): Promise<void> {
    this.captureEpoch += 1;
    if (this.idleVisibilityHandler && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.idleVisibilityHandler);
      this.idleVisibilityHandler = null;
    }
    this.stopChimePreview();
    this.activeChimes = [];
    this.stopPreviewPlayback();
    this.teardownMicCapture();
    this.qualityMonitor.dispose();
    this.bgKeepalive.dispose();
    await this.flushPendingDraftToDb();
    await this.releaseWakeLock();
    if (this.audioCtx) {
      const ctx = this.audioCtx;
      this.audioCtx = null;
      await ctx.close().catch(() => {});
    }
  }

  private resetInternalState(): void {
    this.stopChimePreview();
    this.activeChimes = [];
    this.timeline = null;
    this.draftId = null;
    this.phase = 'idle';
    this.playheadMs = 0;
    this.liveLevel = 0;
    this.lastChunkPerfMs = 0;
    this.lastEmitPerfMs = 0;
    this.hasEmittedFirstChunkInSession = false;
    this.captureWarning = null;
    this.pendingPersistBuffers = [];
    this.pendingPersistSamples = 0;
    this.persistedChunkCount = 0;
    // Reset cumulative take-wide telemetry & quality monitor only for fresh/discarded/saved takes
    this.perfSessionChunks = 0;
    this.perfChunkGapSumMs = 0;
    this.perfChunkGapCount = 0;
    this.perfMaxChunkGapMs = 0;
    this.perfChunksOver60ms = 0;
    this.perfPrevChunkMs = 0;
    this.perfPeakLevel = 0;
    this.perfSaturatedChunks = 0;
    this.perfMinCompressorReductionDb = 0;
    this.perfTimestampGapCount = 0;
    this.perfMaxTimestampGapMs = 0;
    this.perfTakeSegments = 0;
    this.perfCaptureMode = 'none';
    this.qualityMonitor.reset();
  }

  private createOrGetAudioContext(desiredRate?: number): AudioContext {
    if (this.audioCtx && this.audioCtx.state !== 'closed') {
      return this.audioCtx;
    }

    const Ctor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext })
        .webkitAudioContext;

    // Always use 'interactive' low-latency mode for live mic capture (never 'playback',
    // which disables Android AAudio low-latency MMAP mode and causes 40-100ms AudioFlinger
    // bursts that underrun MediaStreamAudioSourceNode's FIFO and make waveforms jump frames).
    // Native hardware sample rate is used for fresh takes; nativeEncoder resamples cleanly on export.
    const options: AudioContextOptions = desiredRate
      ? { sampleRate: desiredRate, latencyHint: 'interactive' }
      : { latencyHint: 'interactive' };
    try {
      this.audioCtx = new Ctor(options);
    } catch {
      try {
        this.audioCtx = desiredRate
          ? new Ctor({ sampleRate: desiredRate })
          : new Ctor();
      } catch {
        this.audioCtx = new Ctor();
      }
    }
    return this.audioCtx;
  }

  private recordSessionPerfTelemetry(): void {
    if (!this.timeline || this.perfSessionChunks === 0) return;
    const ctx = this.trackProcessorHandle ? null : this.audioCtx;
    const baseLatencyMs =
      ctx && typeof ctx.baseLatency === 'number' && Number.isFinite(ctx.baseLatency)
        ? Math.round(ctx.baseLatency * 10000) / 10
        : null;
    const outputLatencyMs =
      ctx &&
      typeof (ctx as AudioContext & { outputLatency?: number }).outputLatency ===
        'number' &&
      Number.isFinite(
        (ctx as AudioContext & { outputLatency?: number }).outputLatency,
      )
        ? Math.round(
            ((ctx as AudioContext & { outputLatency?: number }).outputLatency ?? 0) *
              10000,
          ) / 10
        : null;
    const wfPerf =
      typeof window !== 'undefined'
        ? (
            window as Window & {
              __storytapeWaveformPerf?: {
                recordingRafFrames?: number;
                rafFrames?: number;
                avgFrameMs?: number;
                p95FrameMs?: number;
                severeStallsOver50ms?: number;
                playheadStallFrames?: number;
                playheadJumpFrames?: number;
                maxPlayheadStepMs?: number;
                computeP95FrameMs?: () => number;
              };
            }
          ).__storytapeWaveformPerf
        : undefined;

    const avgFrameMs = wfPerf?.avgFrameMs ?? 0;
    const p95FrameMs = wfPerf?.computeP95FrameMs
      ? wfPerf.computeP95FrameMs()
      : (wfPerf?.p95FrameMs ?? 0);

    const tpStats = this.trackProcessorHandle?.getStats() ?? null;
    const captureMode: RecordingPerfSnapshot['captureMode'] =
      this.trackProcessorHandle
        ? 'trackProcessor'
        : this.captureHandle?.workletNode
          ? 'worklet'
          : this.captureHandle?.scriptNode
            ? 'scriptProcessor'
            : this.perfCaptureMode;

    const softwareAgcFinalGainDb = tpStats
      ? tpStats.autoGainDb
      : this.activeAutoGainController
        ? Math.round(this.activeAutoGainController.getGainDb() * 10) / 10
        : null;

    const minCompReduction = Math.min(
      this.perfMinCompressorReductionDb,
      tpStats?.minCompressorReductionDb ?? 0,
    );

    setLastRecordingPerfSnapshot({
      capturedAt: new Date().toISOString(),
      durationSec: Math.round(this.timeline.getDurationMs() / 100) / 10,
      sampleRate: this.timeline.sampleRate,
      channels: this.timeline.channels,
      baseLatencyMs,
      outputLatencyMs,
      captureMode,
      deviceLabel: this.activeDeviceLabel || undefined,
      nativeAgcActive: this.perfNativeAgcActive,
      trackSettings: this.perfTrackSettings,
      softwareAgcActive: this.perfSoftwareAgcActive,
      softwareAgcFinalGainDb,
      peakLevel: Math.round(this.perfPeakLevel * 10000) / 10000,
      minCompressorReductionDb: Math.round(minCompReduction * 10) / 10,
      saturatedChunks: this.perfSaturatedChunks,
      timestampGapCount: this.perfTimestampGapCount,
      maxTimestampGapMs: Math.round(this.perfMaxTimestampGapMs * 10) / 10,
      discardedFrames: tpStats?.discardedFrames ?? null,
      takeSegments: Math.max(1, this.perfTakeSegments),
      backgroundKeepaliveEnabled: this.backgroundKeepaliveEnabled,
      chunkCount: this.perfSessionChunks,
      avgChunkGapMs:
        this.perfChunkGapCount > 0
          ? Math.round((this.perfChunkGapSumMs / this.perfChunkGapCount) * 10) / 10
          : 0,
      maxChunkGapMs: Math.round(this.perfMaxChunkGapMs * 10) / 10,
      chunksOver60ms: this.perfChunksOver60ms,
      rafFrames: wfPerf?.recordingRafFrames ?? wfPerf?.rafFrames ?? 0,
      fps: avgFrameMs > 0 ? Math.round((1000 / avgFrameMs) * 10) / 10 : 0,
      p95FrameMs: Math.round(p95FrameMs * 10) / 10,
      severeStallsOver50ms: wfPerf?.severeStallsOver50ms ?? 0,
      playheadStallFrames: wfPerf?.playheadStallFrames ?? 0,
      playheadJumpFrames: wfPerf?.playheadJumpFrames ?? 0,
      maxPlayheadStepMs: Math.round((wfPerf?.maxPlayheadStepMs ?? 0) * 10) / 10,
      qualitySummary: this.qualityMonitor.getLatestSummary(),
    });
  }

  private async resumeContextSafely(ctx: AudioContext): Promise<void> {
    if (ctx.state === 'running' || ctx.state === 'closed') return;
    await Promise.race([
      ctx.resume().catch(() => {}),
      new Promise<void>((resolve) => window.setTimeout(resolve, 1500)),
    ]);
  }

  private async ensureAudioContext(desiredRate?: number): Promise<AudioContext> {
    const ctx = this.createOrGetAudioContext(desiredRate);
    await this.resumeContextSafely(ctx);
    return ctx;
  }

  /**
   * Suspends the Web Audio AudioContext whenever Studio is neither actively
   * recording, preview-playing, nor ringing a page-turn chime preview so iOS
   * WebKit releases CoreAudio immediately when paused, idle, or backgrounded.
   */
  private async suspendAudioContextIfIdle(): Promise<void> {
    if (
      this.phase === 'recording' ||
      this.phase === 'playing' ||
      this.chimePreviewSource !== null
    ) {
      return;
    }
    const ctx = this.audioCtx;
    if (ctx && ctx.state === 'running' && typeof ctx.suspend === 'function') {
      await ctx.suspend().catch(() => {});
    }
  }

  private attemptCaptureResume(): void {
    if (this.phase !== 'recording') return;
    if (this.backgroundKeepaliveEnabled) {
      this.bgKeepalive.ensureActive();
    }
    // Never resume an AudioContext while MediaStreamTrackProcessor is active (zero duplex output contention)
    if (this.trackProcessorHandle) return;
    const ctx = this.audioCtx;
    if (!ctx) return;
    const state = ctx.state as string;
    if (state === 'closed') {
      void this.handleUnexpectedCaptureStop();
      return;
    }
    if (state === 'suspended' || state === 'interrupted') {
      void ctx.resume().catch(() => {});
    }
  }

  private async handleUnexpectedCaptureStop(): Promise<void> {
    if (this.phase !== 'recording') return;
    this.captureWarning =
      'Recording paused because the system stopped the microphone (for example, screen lock or a call). Your audio up to this point is safely saved — tap Record to keep going, or use Blackout screen while recording.';
    await this.pause();
  }

  private attachCaptureResilienceGuards(
    ctx: AudioContext | null,
    stream: MediaStream,
  ): void {
    this.detachCaptureResilienceGuards();

    // 1. AudioContext statechange (only when capturing via Web Audio; TrackProcessor keeps AudioContext closed/suspended)
    if (ctx) {
      this.ctxStateChangeHandler = () => {
        if (this.phase !== 'recording' || this.trackProcessorHandle) return;
        const state = ctx.state as string;
        if (state === 'interrupted' || state === 'suspended') {
          void this.flushPendingDraftToDb();
          this.attemptCaptureResume();
        } else if (state === 'closed') {
          void this.handleUnexpectedCaptureStop();
        }
      };
      if (typeof ctx.addEventListener === 'function') {
        ctx.addEventListener('statechange', this.ctxStateChangeHandler);
      }
    }

    // 2. MediaStreamTrack lifecycle: flush immediately on mute; cleanly auto-pause on OS track end
    const audioTrack = stream.getAudioTracks()[0] ?? null;
    if (audioTrack && typeof audioTrack.addEventListener === 'function') {
      this.watchedAudioTrack = audioTrack;
      this.trackMuteHandler = () => {
        if (this.phase !== 'recording') return;
        void this.flushPendingDraftToDb();
      };
      this.trackUnmuteHandler = () => {
        if (this.phase !== 'recording') return;
        this.attemptCaptureResume();
      };
      this.trackEndedHandler = () => {
        if (this.phase !== 'recording') return;
        void this.handleUnexpectedCaptureStop();
      };
      audioTrack.addEventListener('mute', this.trackMuteHandler);
      audioTrack.addEventListener('unmute', this.trackUnmuteHandler);
      audioTrack.addEventListener('ended', this.trackEndedHandler);
    }

    // 3. Visibilitychange: flush PCM draft immediately before OS suspends, and heal on wake
    if (typeof document !== 'undefined') {
      this.captureVisibilityHandler = () => {
        if (this.phase !== 'recording') return;
        if (document.visibilityState === 'hidden') {
          void this.flushPendingDraftToDb();
          this.attemptCaptureResume();
        } else if (document.visibilityState === 'visible') {
          if (this.watchedAudioTrack?.readyState === 'ended') {
            void this.handleUnexpectedCaptureStop();
          } else {
            this.attemptCaptureResume();
          }
        }
      };
      document.addEventListener('visibilitychange', this.captureVisibilityHandler);
    }

    // 4. Lightweight 2s watchdog for interrupted contexts or ended tracks while backgrounded
    if (typeof window !== 'undefined' && typeof window.setInterval === 'function') {
      this.captureWatchdogId = window.setInterval(() => {
        if (this.phase !== 'recording') return;
        if (this.watchedAudioTrack?.readyState === 'ended') {
          void this.handleUnexpectedCaptureStop();
          return;
        }
        if (
          !this.trackProcessorHandle &&
          this.audioCtx &&
          (this.audioCtx.state as string) !== 'running'
        ) {
          this.attemptCaptureResume();
        }
      }, CAPTURE_WATCHDOG_INTERVAL_MS);
    }
  }

  private detachCaptureResilienceGuards(): void {
    if (this.captureWatchdogId !== null && typeof window !== 'undefined') {
      window.clearInterval(this.captureWatchdogId);
      this.captureWatchdogId = null;
    }
    if (this.captureVisibilityHandler && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.captureVisibilityHandler);
      this.captureVisibilityHandler = null;
    }
    if (this.audioCtx && this.ctxStateChangeHandler && typeof this.audioCtx.removeEventListener === 'function') {
      this.audioCtx.removeEventListener('statechange', this.ctxStateChangeHandler);
    }
    this.ctxStateChangeHandler = null;

    if (this.watchedAudioTrack && typeof this.watchedAudioTrack.removeEventListener === 'function') {
      if (this.trackMuteHandler) {
        this.watchedAudioTrack.removeEventListener('mute', this.trackMuteHandler);
      }
      if (this.trackUnmuteHandler) {
        this.watchedAudioTrack.removeEventListener('unmute', this.trackUnmuteHandler);
      }
      if (this.trackEndedHandler) {
        this.watchedAudioTrack.removeEventListener('ended', this.trackEndedHandler);
      }
    }
    this.watchedAudioTrack = null;
    this.trackMuteHandler = null;
    this.trackUnmuteHandler = null;
    this.trackEndedHandler = null;
  }

  private async beginMicCapture(
    deviceSettings: AudioDeviceSettings,
    quality: AudioQualitySettings,
  ): Promise<StartRecordingFeedback> {
    const myEpoch = ++this.captureEpoch;
    this.stopChimePreview();
    this.captureWarning = null;
    const targetChannels: ChannelCountOption =
      this.timeline?.channels ?? quality.channels;
    const isNewTake = this.timeline === null;
    const preferTrackProcessor = supportsAudioTrackProcessor();

    // 1. Synchronously activate opt-in iOS background AudioSession + keepalive <audio>
    //    (only when explicitly enabled in Settings).
    //    Only create/resume AudioContext synchronously inside the user tap gesture when
    //    using the Web Audio capture path (Safari/iOS/Firefox). On Chromium/Android with
    //    MediaStreamTrackProcessor, keep AudioContext closed/suspended to avoid AAudio duplex contention.
    if (this.backgroundKeepaliveEnabled) {
      this.bgKeepalive.startSync(this.projectTitle);
    }

    let webAudioCtx: AudioContext | null = null;
    if (!preferTrackProcessor) {
      webAudioCtx = this.createOrGetAudioContext(this.timeline?.sampleRate);
      if (webAudioCtx.state !== 'running') {
        void webAudioCtx.resume().catch(() => {});
      }
    }

    // 2. Acquire microphone stream aligned to target sample rate
    const captureSampleRate =
      this.timeline?.sampleRate ??
      webAudioCtx?.sampleRate ??
      quality.sampleRate;
    let acquired: Awaited<ReturnType<typeof acquireMicStream>>;
    try {
      acquired = await acquireMicStream(
        deviceSettings,
        {
          ...quality,
          channels: targetChannels,
        },
        captureSampleRate,
      );
    } catch (err) {
      this.bgKeepalive.stop();
      void this.suspendAudioContextIfIdle();
      throw err;
    }

    // Abort cleanly if pause()/discard()/dispose()/another start superseded us mid-await
    if (myEpoch !== this.captureEpoch) {
      this.bgKeepalive.stop();
      acquired.stream.getTracks().forEach((t) => t.stop());
      void this.suspendAudioContextIfIdle();
      return {
        usedFallbackDevice: acquired.usedFallback,
        fallbackReason: acquired.fallbackReason,
      };
    }

    if (this.backgroundKeepaliveEnabled) {
      this.bgKeepalive.reinforceAfterMicAcquired();
    }

    const enableSoftwareAgc =
      quality.autoGainControl && !acquired.nativeAgcActive;
    const audioTrack = acquired.stream.getAudioTracks()[0] ?? null;

    // 3A. Primary path on Chromium/Android: direct MediaStreamTrackProcessor push capture
    //     (only when fresh take or live track sample rate matches existing draft timeline)
    const sampleRateCompatible =
      !this.timeline ||
      !acquired.actualSampleRate ||
      acquired.actualSampleRate === this.timeline.sampleRate;

    let tpHandle: TrackProcessorCaptureHandle | null = null;
    if (preferTrackProcessor && sampleRateCompatible && audioTrack) {
      // Ensure any AudioContext created earlier for preview playback is suspended so
      // Android releases the output AAudio stream during direct-track capture!
      if (
        this.audioCtx &&
        this.audioCtx.state === 'running' &&
        typeof this.audioCtx.suspend === 'function'
      ) {
        await this.audioCtx.suspend().catch(() => {});
        if (myEpoch !== this.captureEpoch) {
          this.bgKeepalive.stop();
          acquired.stream.getTracks().forEach((t) => t.stop());
          return {
            usedFallbackDevice: acquired.usedFallback,
            fallbackReason: acquired.fallbackReason,
          };
        }
      }

      const initialRate =
        this.timeline?.sampleRate ??
        acquired.actualSampleRate ??
        quality.sampleRate ??
        48000;

      tpHandle = attachTrackProcessorCapture(audioTrack, {
        channels: targetChannels,
        quality,
        enableSoftwareAgc,
        initialSampleRate: initialRate,
        isActive: () => this.phase === 'recording',
        isAborted: () => myEpoch !== this.captureEpoch,
        onSampleRateDetected: (detectedRate) => {
          if (
            this.timeline &&
            this.timeline.getTotalFrames() === 0 &&
            detectedRate >= 8000 &&
            this.timeline.sampleRate !== detectedRate
          ) {
            this.timeline = new PcmTimeline(detectedRate, targetChannels);
            this.qualityMonitor.startTake(detectedRate, targetChannels);
          }
        },
        onChunk: ({
          pcm,
          peaks,
          liveLevel,
          compressorReductionDb,
          timestampGapsDelta,
          maxTimestampGapMs,
        }) =>
          this.ingestCapturedChunk(pcm, peaks, liveLevel, {
            compressorReductionDb,
            timestampGapsDelta,
            maxTimestampGapMs,
          }),
      });
    }

    if (tpHandle) {
      this.stream = acquired.stream;
      this.activeDeviceLabel = acquired.actualDeviceLabel;
      const rate =
        this.timeline?.sampleRate ??
        acquired.actualSampleRate ??
        quality.sampleRate ??
        48000;
      if (!this.timeline) {
        this.timeline = new PcmTimeline(rate, targetChannels);
        this.draftId = createId('draft');
        this.persistedChunkCount = 0;
      }
      if (isNewTake) {
        this.qualityMonitor.startTake(this.timeline.sampleRate, targetChannels);
      }

      this.trackProcessorHandle = tpHandle;
      this.captureHandle = null;
      this.workletNode = null;
      this.updateAutoGain = null;
      this.activeAutoGainController = null;
      this.activeCompressorNode = null;
      this.perfCaptureMode = 'trackProcessor';
      this.perfSoftwareAgcActive = enableSoftwareAgc;
      this.perfNativeAgcActive = acquired.nativeAgcActive;
      this.perfTrackSettings = acquired.trackSettings;
      this.perfPrevChunkMs = 0;
      this.perfTakeSegments += 1;

      this.phase = 'recording';
      this.playheadMs = this.timeline.getDurationMs();
      const startPerf = nowPerfMs();
      this.lastChunkPerfMs = startPerf;
      this.hasEmittedFirstChunkInSession = false;
      this.attachCaptureResilienceGuards(null, this.stream);
      await this.requestWakeLock();
      if (myEpoch !== this.captureEpoch) {
        await this.releaseWakeLock();
        return {
          usedFallbackDevice: acquired.usedFallback,
          fallbackReason: acquired.fallbackReason,
        };
      }
      if (this.lastChunkPerfMs === startPerf) {
        this.lastChunkPerfMs = nowPerfMs();
      }
      this.emit();

      return {
        usedFallbackDevice: acquired.usedFallback,
        fallbackReason: acquired.fallbackReason,
      };
    }

    // 3B. Fallback path (Safari/iOS/Firefox, or sample-rate-mismatched draft resume):
    //     Low-latency interactive AudioContext + mono discrete studio strip + AudioWorkletNode
    const ctx =
      webAudioCtx ?? this.createOrGetAudioContext(this.timeline?.sampleRate);
    await this.resumeContextSafely(ctx);
    if (myEpoch !== this.captureEpoch) {
      this.bgKeepalive.stop();
      acquired.stream.getTracks().forEach((t) => t.stop());
      return {
        usedFallbackDevice: acquired.usedFallback,
        fallbackReason: acquired.fallbackReason,
      };
    }

    this.stream = acquired.stream;
    this.activeDeviceLabel = acquired.actualDeviceLabel;

    if (!this.timeline) {
      this.timeline = new PcmTimeline(ctx.sampleRate, targetChannels);
      this.draftId = createId('draft');
      this.persistedChunkCount = 0;
    }
    if (isNewTake) {
      this.qualityMonitor.startTake(this.timeline.sampleRate, targetChannels);
    }

    // Build studio input strip: Mic -> [80Hz HPF] -> Input Gain -> [Software AGC] -> [Vocal Limiter + Soft-Clip Ceiling] -> Capture
    const source = ctx.createMediaStreamSource(this.stream);
    const strip = buildStudioInputStrip(ctx, source, quality, {
      enableSoftwareAgc,
      channels: targetChannels,
    });
    this.inputStripNodes = strip.nodes;
    this.updateAutoGain = enableSoftwareAgc ? strip.updateAutoGain : null;
    this.activeAutoGainController = strip.autoGainController;
    this.activeCompressorNode = strip.compressorNode;
    this.perfSoftwareAgcActive = enableSoftwareAgc;
    this.perfNativeAgcActive = acquired.nativeAgcActive;
    this.perfTrackSettings = acquired.trackSettings;
    const tail = strip.tail;

    // Attach AudioWorkletNode (preferred) or ScriptProcessorNode fallback
    const handle = await attachPcmCapture(ctx, tail, {
      channels: targetChannels,
      isActive: () => this.phase === 'recording',
      computeFallbackPeaks: true,
      onChunk: ({ pcm, peaks, liveLevel }) =>
        this.ingestCapturedChunk(pcm, peaks, liveLevel),
    });
    if (myEpoch !== this.captureEpoch) {
      teardownPcmCapture(handle);
      this.teardownMicCapture();
      return {
        usedFallbackDevice: acquired.usedFallback,
        fallbackReason: acquired.fallbackReason,
      };
    }
    this.trackProcessorHandle = null;
    this.captureHandle = handle;
    this.workletNode = handle.workletNode;
    this.perfCaptureMode = handle.workletNode
      ? 'worklet'
      : handle.scriptNode
        ? 'scriptProcessor'
        : 'none';
    this.perfPrevChunkMs = 0;
    this.perfTakeSegments += 1;

    this.phase = 'recording';
    this.playheadMs = this.timeline.getDurationMs();
    const startPerf = nowPerfMs();
    this.lastChunkPerfMs = startPerf;
    this.hasEmittedFirstChunkInSession = false;
    this.attachCaptureResilienceGuards(ctx, this.stream);
    await this.requestWakeLock();
    if (myEpoch !== this.captureEpoch) {
      await this.releaseWakeLock();
      return {
        usedFallbackDevice: acquired.usedFallback,
        fallbackReason: acquired.fallbackReason,
      };
    }
    if (this.lastChunkPerfMs === startPerf) {
      this.lastChunkPerfMs = nowPerfMs();
    }
    this.emit();

    return {
      usedFallbackDevice: acquired.usedFallback,
      fallbackReason: acquired.fallbackReason,
    };
  }

  private ingestCapturedChunk(
    interleaved: Float32Array,
    peaks: number[],
    liveLevel: number,
    meta?: {
      compressorReductionDb?: number;
      timestampGapsDelta?: number;
      maxTimestampGapMs?: number;
    },
  ): void {
    if (!this.timeline || this.phase !== 'recording') return;
    const now = nowPerfMs();
    this.perfSessionChunks += 1;
    if (this.perfPrevChunkMs > 0) {
      const gap = now - this.perfPrevChunkMs;
      if (gap >= 0 && gap < 5000) {
        this.perfChunkGapSumMs += gap;
        this.perfChunkGapCount += 1;
        if (gap > this.perfMaxChunkGapMs) this.perfMaxChunkGapMs = gap;
        if (gap > 60) this.perfChunksOver60ms += 1;
      }
    }
    this.perfPrevChunkMs = now;

    // Update take-wide headroom, saturation, compressor reduction, and HAL gap counters
    let chunkPeak = Number.isFinite(liveLevel) ? Math.max(0, liveLevel) : 0;
    for (let i = 0; i < peaks.length; i += 1) {
      if (peaks[i] > chunkPeak) chunkPeak = peaks[i];
    }
    if (chunkPeak > this.perfPeakLevel) {
      this.perfPeakLevel = chunkPeak;
    }
    if (chunkPeak >= 0.707) {
      this.perfSaturatedChunks += 1;
    }

    const compReductionDb =
      meta && Number.isFinite(meta.compressorReductionDb)
        ? (meta.compressorReductionDb as number)
        : this.activeCompressorNode &&
            Number.isFinite(this.activeCompressorNode.reduction)
          ? this.activeCompressorNode.reduction
          : 0;
    if (compReductionDb < this.perfMinCompressorReductionDb) {
      this.perfMinCompressorReductionDb = compReductionDb;
    }

    const tsGapsDelta = meta?.timestampGapsDelta ?? 0;
    if (tsGapsDelta > 0) {
      this.perfTimestampGapCount += tsGapsDelta;
    }
    if (
      meta?.maxTimestampGapMs !== undefined &&
      meta.maxTimestampGapMs > this.perfMaxTimestampGapMs
    ) {
      this.perfMaxTimestampGapMs = meta.maxTimestampGapMs;
    }

    if (this.updateAutoGain && interleaved.length > 0) {
      const frames = Math.floor(interleaved.length / this.timeline.channels);
      if (frames > 0) {
        this.updateAutoGain(interleaved, frames / this.timeline.sampleRate);
      }
    }

    // Feed unmodified microphone audio to the off-main-thread quality monitor so
    // synthetic page-turn chimes never distort speech SNR/click/bandwidth checks.
    this.qualityMonitor.pushChunk(interleaved, {
      compressorReductionDb: compReductionDb,
      timestampGapsDelta: tsGapsDelta,
    });

    // Mix any active page-turn chime(s) non-destructively into timeline & draft PCM
    let timelinePcm = interleaved;
    let timelinePeaks = peaks;
    let displayLevel = liveLevel;
    if (this.activeChimes.length > 0) {
      const mixed = mixChimesIntoInterleavedPcm(
        interleaved,
        this.timeline.channels,
        this.timeline.sampleRate,
        this.activeChimes,
        peaks.length > 0 ? peaks.length : undefined,
      );
      timelinePcm = mixed.pcm;
      timelinePeaks = mixed.peaks;
      displayLevel = Math.max(liveLevel || 0, mixed.liveLevel);
    }

    this.timeline.appendFrames(timelinePcm, timelinePeaks);
    this.playheadMs = this.timeline.getDurationMs();
    this.liveLevel = Math.min(1, Math.max(0, displayLevel || 0));
    this.lastChunkPerfMs = now;

    // Buffer mixed PCM (including chimes) for crash-safe 5-second IndexedDB flushes
    this.pendingPersistBuffers.push(timelinePcm);
    this.pendingPersistSamples += timelinePcm.length;
    const flushThreshold =
      this.timeline.sampleRate * this.timeline.channels * DRAFT_FLUSH_SECONDS;

    if (this.pendingPersistSamples >= flushThreshold) {
      void this.flushPendingDraftToDb();
    }

    if (!this.hasEmittedFirstChunkInSession) {
      this.hasEmittedFirstChunkInSession = true;
      this.emit();
    } else if (now - this.lastEmitPerfMs >= LIVE_TIME_EMIT_INTERVAL_MS) {
      this.emitTime();
    }
  }

  private teardownMicCapture(): void {
    this.detachCaptureResilienceGuards();
    this.bgKeepalive.stop();
    this.updateAutoGain = null;
    this.activeAutoGainController = null;
    this.activeCompressorNode = null;
    for (const node of this.inputStripNodes) {
      try {
        node.disconnect();
      } catch {
        // Ignore disconnect errors
      }
    }
    this.inputStripNodes = [];

    if (this.trackProcessorHandle) {
      teardownTrackProcessorCapture(this.trackProcessorHandle);
      this.trackProcessorHandle = null;
    }

    teardownPcmCapture({
      ...(this.captureHandle ?? {}),
      workletNode: this.workletNode ?? this.captureHandle?.workletNode ?? null,
    });
    this.captureHandle = null;
    this.workletNode = null;

    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
  }

  private syncPreviewPlayhead(): void {
    if (this.phase === 'playing' && this.audioCtx && this.timeline) {
      const elapsedMs = Math.max(
        0,
        (this.audioCtx.currentTime - this.previewStartCtxTime) * 1000,
      );
      this.playheadMs = Math.min(
        this.timeline.getDurationMs(),
        this.previewStartOffsetMs + elapsedMs,
      );
    }
  }

  private stopChimePreview(): void {
    if (this.chimePreviewSource) {
      try {
        this.chimePreviewSource.onended = null;
        this.chimePreviewSource.stop();
        this.chimePreviewSource.disconnect();
      } catch {
        // Ignore if already stopped
      }
      this.chimePreviewSource = null;
    }
  }

  private stopPreviewPlayback(): void {
    if (this.previewRafId !== null) {
      window.cancelAnimationFrame(this.previewRafId);
      this.previewRafId = null;
    }
    if (this.previewSource) {
      try {
        this.previewSource.onended = null;
        this.previewSource.stop();
        this.previewSource.disconnect();
      } catch {
        // Ignore if already stopped
      }
      this.previewSource = null;
    }
  }

  private enqueueDraftPersist(task: () => Promise<void>): Promise<void> {
    const next = this.draftPersistQueue.then(task, task);
    this.draftPersistQueue = next.catch(() => {});
    return next;
  }

  private flushPendingDraftToDb(): Promise<void> {
    if (!this.draftId || !this.timeline || this.pendingPersistSamples === 0) {
      return this.draftPersistQueue;
    }
    const draftId = this.draftId;
    const buffers = this.pendingPersistBuffers;
    const totalLen = this.pendingPersistSamples;
    this.pendingPersistBuffers = [];
    this.pendingPersistSamples = 0;

    const merged = new Float32Array(totalLen);
    let offset = 0;
    for (const buf of buffers) {
      merged.set(buf, offset);
      offset += buf.length;
    }

    const chunkIdx = this.persistedChunkCount;
    this.persistedChunkCount += 1;

    const draftMeta: ActiveDraft = {
      id: draftId,
      projectId: this.projectId,
      sampleRate: this.timeline.sampleRate,
      channels: this.timeline.channels,
      totalFrames: this.timeline.getTotalFrames(),
      chunkCount: this.persistedChunkCount,
      peaks: this.timeline.getPeaks().slice(),
      updatedAt: Date.now(),
    };

    return this.enqueueDraftPersist(async () => {
      try {
        await saveDraftChunkAndMeta(draftMeta, chunkIdx, merged);
      } catch {
        // Non-fatal: recording remains safe in memory
      }
    });
  }

  private syncFullDraftToDb(): Promise<void> {
    if (!this.draftId || !this.timeline) return this.draftPersistQueue;
    this.pendingPersistBuffers = [];
    this.pendingPersistSamples = 0;

    const blocks = this.timeline.buildStorageBlocks(DRAFT_FLUSH_SECONDS);
    this.persistedChunkCount = blocks.length;

    const draftMeta: ActiveDraft = {
      id: this.draftId,
      projectId: this.projectId,
      sampleRate: this.timeline.sampleRate,
      channels: this.timeline.channels,
      totalFrames: this.timeline.getTotalFrames(),
      chunkCount: blocks.length,
      peaks: this.timeline.getPeaks().slice(),
      updatedAt: Date.now(),
    };

    return this.enqueueDraftPersist(async () => {
      try {
        await replaceDraftSnapshot(draftMeta, blocks);
      } catch {
        // Non-fatal
      }
    });
  }

  private async requestWakeLock(): Promise<void> {
    if (
      !this.keepScreenAwake ||
      this.phase !== 'recording' ||
      typeof navigator === 'undefined' ||
      !('wakeLock' in navigator)
    ) {
      return;
    }
    try {
      const sentinel = await navigator.wakeLock.request('screen');
      // If recording paused/stopped while wakeLock.request() was awaiting, release immediately
      if ((this.phase as StudioPhase) !== 'recording' || !this.keepScreenAwake) {
        await sentinel.release().catch(() => {});
        return;
      }
      if (this.wakeLock && this.wakeLock !== sentinel) {
        await this.wakeLock.release().catch(() => {});
      }
      this.wakeLock = sentinel;
      if (!this.visibilityHandler && typeof document !== 'undefined') {
        this.visibilityHandler = () => {
          if (document.visibilityState === 'visible' && this.phase === 'recording') {
            void this.requestWakeLock();
          }
        };
        document.addEventListener('visibilitychange', this.visibilityHandler);
      }
    } catch {
      // Wake lock optional (some browsers restrict it on low battery)
    }
  }

  private async releaseWakeLock(): Promise<void> {
    if (this.visibilityHandler && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityHandler);
      this.visibilityHandler = null;
    }
    if (this.wakeLock) {
      try {
        await this.wakeLock.release();
      } catch {
        // Ignore
      }
      this.wakeLock = null;
    }
  }
}
