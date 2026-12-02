import type { ChannelCountOption } from '../types/models';
import { softLimitSample } from './inputStrip';
import { PEAKS_PER_SECOND } from './pcmTimeline';

/**
 * Total duration of the synthesized storybook page-turn bell chime in ms.
 * Short and musical so it signals a page turn clearly without dragging over narration.
 */
export const PAGE_TURN_CHIME_DURATION_MS = 680;

/** Raised-cosine attack duration in ms (C1-smooth onset -> zero click/step discontinuity). */
export const PAGE_TURN_CHIME_ATTACK_MS = 4;

/** Raised-cosine tail fade-out duration in ms (smooth return to exact 0.0). */
export const PAGE_TURN_CHIME_RELEASE_MS = 30;

/**
 * Bedtime-safe studio peak target (-8.9 dBFS linear).
 * Strictly below SOFTWARE_AGC_PEAK_CEILING (0.56) and SOFT_CLIP_THRESHOLD (0.7071),
 * while clearly audible alongside -21 dBFS speech narration on phones and Yoto Players.
 */
export const PAGE_TURN_CHIME_TARGET_PEAK = 0.36;

/** Maximum overlapping chimes allowed if the narrator double-taps rapidly. */
export const MAX_CONCURRENT_CHIMES = 4;

export interface ActiveChimeCursor {
  readonly samples: Float32Array;
  offsetFrames: number;
}

interface BellPartial {
  readonly freqHz: number;
  readonly amplitude: number;
  readonly decayTauSec: number;
}

/**
 * Warm Yoto-inspired storybook bell / glockenspiel modal partials (E6 center).
 * Combines a singing E6 fundamental, cozy E5 warmth, friendly B6 fifth shimmer,
 * crystalline E7 octave ring, authentic 2.756x struck-bar bell mode, and a delicate mallet sparkle.
 */
const STORYBOOK_BELL_PARTIALS: readonly BellPartial[] = [
  { freqHz: 659.25, amplitude: 0.15, decayTauSec: 0.16 },   // E5 warm body
  { freqHz: 1318.51, amplitude: 1.0, decayTauSec: 0.22 },   // E6 singing bell fundamental
  { freqHz: 1975.53, amplitude: 0.13, decayTauSec: 0.14 },  // B6 warm fifth shimmer
  { freqHz: 2637.02, amplitude: 0.36, decayTauSec: 0.135 }, // E7 bright chime octave
  { freqHz: 3633.8, amplitude: 0.14, decayTauSec: 0.072 },  // 2.756x physical chime bar mode
  { freqHz: 5247.7, amplitude: 0.06, decayTauSec: 0.02 },   // Soft mallet strike transient
];

const CHIME_CACHE = new Map<number, Float32Array>();
const MAX_CHIME_CACHE_ENTRIES = 8;

function sanitizeSampleRate(sampleRate: number): number {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) return 48000;
  return Math.max(1000, Math.min(192000, Math.round(sampleRate)));
}

/**
 * Synthesizes (and caches per integer sample rate) a mono Float32Array containing
 * the warm Yoto-inspired storybook page-turn bell chime.
 *
 * Guaranteed invariants:
 * - Every sample is finite and strictly within [-PAGE_TURN_CHIME_TARGET_PEAK, +PAGE_TURN_CHIME_TARGET_PEAK]
 * - C1-smooth raised-cosine attack (4 ms) and release (30 ms), starting and ending at 0.0
 * - Zero aliasing: partials >= 0.45 * sampleRate are omitted automatically
 * - Near-zero DC offset
 */
export function synthesizePageTurnChime(rawSampleRate: number): Float32Array {
  const sampleRate = sanitizeSampleRate(rawSampleRate);
  const cached = CHIME_CACHE.get(sampleRate);
  if (cached) return cached;

  const totalFrames = Math.max(
    8,
    Math.round((PAGE_TURN_CHIME_DURATION_MS / 1000) * sampleRate),
  );
  const out = new Float32Array(totalFrames);

  const nyquistLimit = sampleRate * 0.45;
  const activePartials: BellPartial[] = STORYBOOK_BELL_PARTIALS.filter(
    (p) => p.freqHz < nyquistLimit,
  );
  if (activePartials.length === 0) {
    // Low-rate test fallback (e.g. 1000 Hz deterministic formal harness)
    activePartials.push({
      freqHz: sampleRate * 0.25,
      amplitude: 1.0,
      decayTauSec: 0.2,
    });
  }

  const attackFrames = Math.max(
    1,
    Math.min(
      Math.floor(totalFrames / 4),
      Math.round((PAGE_TURN_CHIME_ATTACK_MS / 1000) * sampleRate),
    ),
  );
  const releaseFrames = Math.max(
    1,
    Math.min(
      Math.floor(totalFrames / 2),
      Math.round((PAGE_TURN_CHIME_RELEASE_MS / 1000) * sampleRate),
    ),
  );
  const releaseStart = totalFrames - releaseFrames;

  const twoPi = 2 * Math.PI;
  const invRate = 1 / sampleRate;

  // 1. Additive modal bell synthesis with smooth raised-cosine attack & release
  for (let i = 0; i < totalFrames; i += 1) {
    const t = i * invRate;
    let env = 1;
    if (i < attackFrames) {
      env *= 0.5 * (1 - Math.cos((Math.PI * i) / attackFrames));
    }
    if (i >= releaseStart) {
      const u = (totalFrames - 1 - i) / Math.max(1, releaseFrames);
      env *= 0.5 * (1 - Math.cos(Math.PI * u));
    }

    let sum = 0;
    for (let p = 0; p < activePartials.length; p += 1) {
      const partial = activePartials[p];
      sum +=
        partial.amplitude *
        Math.exp(-t / partial.decayTauSec) *
        Math.sin(twoPi * partial.freqHz * t);
    }
    out[i] = sum * env;
  }

  // 2. Remove any tiny residual DC mean (windowed so endpoints remain strictly 0)
  let mean = 0;
  for (let i = 0; i < totalFrames; i += 1) {
    mean += out[i];
  }
  mean /= totalFrames;
  if (Math.abs(mean) > 1e-7) {
    for (let i = 0; i < totalFrames; i += 1) {
      let win = 1;
      if (i < attackFrames) {
        win *= 0.5 * (1 - Math.cos((Math.PI * i) / attackFrames));
      }
      if (i >= releaseStart) {
        const u = (totalFrames - 1 - i) / Math.max(1, releaseFrames);
        win *= 0.5 * (1 - Math.cos(Math.PI * u));
      }
      out[i] -= mean * win;
    }
  }

  // 3. Normalize peak cleanly to PAGE_TURN_CHIME_TARGET_PEAK (-8.9 dBFS)
  let peak = 0;
  for (let i = 0; i < totalFrames; i += 1) {
    const a = Math.abs(out[i]);
    if (a > peak) peak = a;
  }
  if (peak > 1e-9) {
    const scale = PAGE_TURN_CHIME_TARGET_PEAK / peak;
    for (let i = 0; i < totalFrames; i += 1) {
      out[i] *= scale;
    }
  }
  out[0] = 0;
  out[totalFrames - 1] = 0;

  if (CHIME_CACHE.size >= MAX_CHIME_CACHE_ENTRIES) {
    const oldestKey = CHIME_CACHE.keys().next().value;
    if (oldestKey !== undefined) {
      CHIME_CACHE.delete(oldestKey);
    }
  }
  CHIME_CACHE.set(sampleRate, out);
  return out;
}

/**
 * Computes 50 peaks/sec summary bars and chunk peak level from interleaved PCM.
 */
function computeInterleavedChunkPeaks(
  interleaved: Float32Array,
  channels: ChannelCountOption,
  sampleRate: number,
  targetPeakCount?: number,
): { peaks: number[]; liveLevel: number } {
  const frameCount = Math.floor(interleaved.length / channels);
  if (frameCount <= 0) {
    return { peaks: [], liveLevel: 0 };
  }

  const desiredCount =
    targetPeakCount && targetPeakCount > 0
      ? targetPeakCount
      : Math.max(1, Math.round((frameCount / Math.max(1, sampleRate)) * PEAKS_PER_SECOND));
  const peaks: number[] = [];
  let maxOverall = 0;

  for (let p = 0; p < desiredCount; p += 1) {
    const startFrame = Math.floor((p * frameCount) / desiredCount);
    const endFrame = Math.max(
      startFrame + 1,
      Math.floor(((p + 1) * frameCount) / desiredCount),
    );
    let bucketMax = 0;
    for (let f = startFrame; f < endFrame && f < frameCount; f += 1) {
      const base = f * channels;
      for (let ch = 0; ch < channels; ch += 1) {
        const a = Math.abs(interleaved[base + ch]);
        if (a > bucketMax) bucketMax = a;
      }
    }
    if (bucketMax > maxOverall) maxOverall = bucketMax;
    peaks.push(Math.min(1, bucketMax));
  }

  return { peaks, liveLevel: Math.min(1, maxOverall) };
}

/**
 * Pure non-mutating mix of active page-turn chimes into an incoming interleaved mic PCM chunk.
 *
 * - Never mutates `rawInterleaved` (so Software AGC and QualityMonitor inspect pure mic audio).
 * - Passes every mixed sample through `softLimitSample` so voice + overlapping chimes
 *   never clip past SOFT_CLIP_CEILING (-1.0 dBFS).
 * - Advances and prunes completed `activeChimes` cursors in-place.
 */
export function mixChimesIntoInterleavedPcm(
  rawInterleaved: Float32Array,
  channels: ChannelCountOption,
  sampleRate: number,
  activeChimes: ActiveChimeCursor[],
  originalPeakCount?: number,
): { pcm: Float32Array; peaks: number[]; liveLevel: number } {
  const frameCount = Math.floor(rawInterleaved.length / channels);
  const mixed = new Float32Array(rawInterleaved.length);
  mixed.set(rawInterleaved);

  if (frameCount <= 0 || activeChimes.length === 0) {
    const stats = computeInterleavedChunkPeaks(
      mixed,
      channels,
      sampleRate,
      originalPeakCount,
    );
    return { pcm: mixed, ...stats };
  }

  for (let f = 0; f < frameCount; f += 1) {
    let chimeSum = 0;
    for (let c = 0; c < activeChimes.length; c += 1) {
      const cursor = activeChimes[c];
      const idx = cursor.offsetFrames + f;
      if (idx < cursor.samples.length) {
        chimeSum += cursor.samples[idx];
      }
    }
    if (chimeSum !== 0) {
      const base = f * channels;
      for (let ch = 0; ch < channels; ch += 1) {
        mixed[base + ch] = softLimitSample(mixed[base + ch] + chimeSum);
      }
    }
  }

  // Advance cursors and prune finished chimes
  let writeIdx = 0;
  for (let c = 0; c < activeChimes.length; c += 1) {
    const cursor = activeChimes[c];
    cursor.offsetFrames += frameCount;
    if (cursor.offsetFrames < cursor.samples.length) {
      activeChimes[writeIdx] = cursor;
      writeIdx += 1;
    }
  }
  activeChimes.length = writeIdx;

  const stats = computeInterleavedChunkPeaks(
    mixed,
    channels,
    sampleRate,
    originalPeakCount,
  );
  return { pcm: mixed, ...stats };
}

/**
 * Renders any remaining tail of active chime(s) into a standalone interleaved PCM buffer
 * and clears `activeChimes`. Used when the narrator taps Pause immediately after tapping
 * Page ding so the chime rings out cleanly instead of getting truncated mid-ring.
 */
export function drainRemainingChimesToInterleavedPcm(
  channels: ChannelCountOption,
  sampleRate: number,
  activeChimes: ActiveChimeCursor[],
): { pcm: Float32Array; peaks: number[] } | null {
  if (activeChimes.length === 0) return null;

  let maxRemainingFrames = 0;
  for (let c = 0; c < activeChimes.length; c += 1) {
    const rem = activeChimes[c].samples.length - activeChimes[c].offsetFrames;
    if (rem > maxRemainingFrames) maxRemainingFrames = rem;
  }
  if (maxRemainingFrames <= 0) {
    activeChimes.length = 0;
    return null;
  }

  const pcm = new Float32Array(maxRemainingFrames * channels);
  for (let f = 0; f < maxRemainingFrames; f += 1) {
    let chimeSum = 0;
    for (let c = 0; c < activeChimes.length; c += 1) {
      const cursor = activeChimes[c];
      const idx = cursor.offsetFrames + f;
      if (idx < cursor.samples.length) {
        chimeSum += cursor.samples[idx];
      }
    }
    if (chimeSum !== 0) {
      const limited = softLimitSample(chimeSum);
      const base = f * channels;
      for (let ch = 0; ch < channels; ch += 1) {
        pcm[base + ch] = limited;
      }
    }
  }

  activeChimes.length = 0;
  const { peaks } = computeInterleavedChunkPeaks(pcm, channels, sampleRate);
  return { pcm, peaks };
}
