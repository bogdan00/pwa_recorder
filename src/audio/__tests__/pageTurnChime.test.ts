import { describe, expect, it } from 'vitest';
import { SOFT_CLIP_CEILING, SOFT_CLIP_THRESHOLD } from '../inputStrip';
import {
  type ActiveChimeCursor,
  drainRemainingChimesToInterleavedPcm,
  mixChimesIntoInterleavedPcm,
  PAGE_TURN_CHIME_DURATION_MS,
  PAGE_TURN_CHIME_TARGET_PEAK,
  synthesizePageTurnChime,
} from '../pageTurnChime';

describe('pageTurnChime', () => {
  it('synthesizes a smooth, DC-free, peak-calibrated Yoto-style bell chime across sample rates', () => {
    for (const sampleRate of [1000, 8000, 16000, 44100, 48000, 96000]) {
      const chime = synthesizePageTurnChime(sampleRate);
      const expectedFrames = Math.round(
        (PAGE_TURN_CHIME_DURATION_MS / 1000) * sampleRate,
      );
      expect(chime.length).toBe(expectedFrames);

      // Endpoints strictly 0 -> zero step-click at splice onset/offset
      expect(chime[0]).toBe(0);
      expect(chime[chime.length - 1]).toBe(0);

      let peak = 0;
      let sum = 0;
      for (let i = 0; i < chime.length; i += 1) {
        const s = chime[i];
        expect(Number.isFinite(s)).toBe(true);
        const a = Math.abs(s);
        if (a > peak) peak = a;
        sum += s;
      }

      // Calibrated strictly to target peak (-8.9 dBFS), well below soft-clip knee (-3 dBFS)
      expect(peak).toBeCloseTo(PAGE_TURN_CHIME_TARGET_PEAK, 4);
      expect(peak).toBeLessThan(SOFT_CLIP_THRESHOLD);

      // Near-zero DC offset
      expect(Math.abs(sum / chime.length)).toBeLessThan(1e-3);

      // Energy decays naturally toward the tail (first half louder than last 10%)
      const tailStart = Math.floor(chime.length * 0.9);
      let tailPeak = 0;
      for (let i = tailStart; i < chime.length; i += 1) {
        const a = Math.abs(chime[i]);
        if (a > tailPeak) tailPeak = a;
      }
      expect(tailPeak).toBeLessThan(peak * 0.25);
    }

    // Caches per integer sample rate (same Float32Array reference)
    expect(synthesizePageTurnChime(48000)).toBe(synthesizePageTurnChime(48000));
  });

  it('has a smooth raised-cosine onset without abrupt sample-to-sample step clicks at 48 kHz', () => {
    const chime = synthesizePageTurnChime(48000);
    // First 20 samples (~0.4 ms) ramp gently from 0
    for (let i = 1; i < 20; i += 1) {
      expect(Math.abs(chime[i] - chime[i - 1])).toBeLessThan(0.01);
    }
  });

  it('mixes active chimes into mono and stereo PCM without mutating raw mic input and enforces SOFT_CLIP_CEILING', () => {
    const sampleRate = 48000;
    const chime = synthesizePageTurnChime(sampleRate);

    // 1. Mono mix with loud voice + 4 overlapping chimes -> bounded <= SOFT_CLIP_CEILING
    const rawMono = new Float32Array(2400).fill(0.65);
    const rawMonoCopy = rawMono.slice();
    const cursors: ActiveChimeCursor[] = [
      { samples: chime, offsetFrames: 0 },
      { samples: chime, offsetFrames: 120 },
      { samples: chime, offsetFrames: 240 },
      { samples: chime, offsetFrames: 360 },
    ];

    const monoRes = mixChimesIntoInterleavedPcm(
      rawMono,
      1,
      sampleRate,
      cursors,
      3,
    );
    // Original raw mic buffer must NEVER be mutated (preserves pure mic for AGC/quality monitor)
    expect(rawMono).toEqual(rawMonoCopy);
    expect(monoRes.pcm.length).toBe(rawMono.length);
    expect(monoRes.peaks).toHaveLength(3);
    for (let i = 0; i < monoRes.pcm.length; i += 1) {
      expect(Math.abs(monoRes.pcm[i])).toBeLessThanOrEqual(
        SOFT_CLIP_CEILING + 1e-6,
      );
    }
    // Cursors advanced cleanly by 2400 frames
    expect(cursors[0].offsetFrames).toBe(2400);

    // 2. Stereo mix copies chime identically onto L and R channels
    const rawStereo = new Float32Array(960 * 2); // silent 20ms stereo
    const stereoCursors: ActiveChimeCursor[] = [{ samples: chime, offsetFrames: 0 }];
    const stereoRes = mixChimesIntoInterleavedPcm(
      rawStereo,
      2,
      sampleRate,
      stereoCursors,
    );
    expect(stereoRes.liveLevel).toBeGreaterThan(0.1);
    for (let f = 0; f < 960; f += 1) {
      expect(stereoRes.pcm[f * 2]).toBeCloseTo(chime[f], 6);
      expect(stereoRes.pcm[f * 2 + 1]).toBeCloseTo(chime[f], 6);
    }
  });

  it('drains remaining chime tail cleanly on pause and empties active queue', () => {
    const sampleRate = 48000;
    const chime = synthesizePageTurnChime(sampleRate);
    const alreadyPlayed = 4800; // 100 ms played so far
    const cursors: ActiveChimeCursor[] = [
      { samples: chime, offsetFrames: alreadyPlayed },
    ];

    const tail = drainRemainingChimesToInterleavedPcm(1, sampleRate, cursors);
    expect(tail).not.toBeNull();
    expect(cursors).toHaveLength(0);
    expect(tail!.pcm.length).toBe(chime.length - alreadyPlayed);
    expect(tail!.peaks.length).toBeGreaterThan(0);
    expect(tail!.pcm[0]).toBeCloseTo(chime[alreadyPlayed], 6);
    expect(tail!.pcm[tail!.pcm.length - 1]).toBe(0);

    // Calling drain again when queue is empty returns null
    expect(drainRemainingChimesToInterleavedPcm(1, sampleRate, cursors)).toBeNull();
  });
});
