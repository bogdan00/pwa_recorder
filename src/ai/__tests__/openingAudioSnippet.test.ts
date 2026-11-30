import { describe, expect, it } from 'vitest';
import { blobToArrayBuffer } from '../../utils/blob';
import {
  encodeMonoWav16k,
  extractOpeningSpeechSnippet,
  mixChannelsToMono,
  resampleTo16k,
  TARGET_ASR_SAMPLE_RATE,
} from '../openingAudioSnippet';

function makeSine(
  durationSec: number,
  sampleRate: number,
  freqHz = 440,
  amplitude = 0.25,
): Float32Array {
  const len = Math.round(durationSec * sampleRate);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i += 1) {
    out[i] = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude;
  }
  return out;
}

describe('openingAudioSnippet', () => {
  it('returns hasSpeech=false for empty or silent audio', () => {
    const empty = extractOpeningSpeechSnippet([], 48000);
    expect(empty.hasSpeech).toBe(false);
    expect(empty.pcm16k.length).toBe(0);

    const silent = new Float32Array(48000 * 5);
    const res = extractOpeningSpeechSnippet([silent], 48000);
    expect(res.hasSpeech).toBe(false);
    expect(res.pcm16k.length).toBe(0);
  });

  it('skips leading silence with 250 ms pre-roll and caps snippet at 10 seconds resampled to 16 kHz', () => {
    const sr = 48000;
    const totalSec = 30;
    const buf = new Float32Array(sr * totalSec);
    // 3.0 seconds of silence, then 27 seconds of voice-band tone
    const speechStartFrame = sr * 3;
    const speech = makeSine(27, sr, 300, 0.2);
    buf.set(speech, speechStartFrame);

    const res = extractOpeningSpeechSnippet([buf], sr);
    expect(res.hasSpeech).toBe(true);
    expect(res.sampleRate).toBe(TARGET_ASR_SAMPLE_RATE);
    // Pre-roll backs up ~0.25s from 3.0s onset -> ~2.75s
    expect(res.speechStartSec).toBeGreaterThanOrEqual(2.5);
    expect(res.speechStartSec).toBeLessThanOrEqual(2.85);
    // Capped at ~10 seconds @ 16 kHz = 160,000 samples
    expect(res.durationSec).toBeCloseTo(10, 1);
    expect(res.pcm16k.length).toBe(10 * TARGET_ASR_SAMPLE_RATE);
  });

  it('downmixes stereo channels cleanly to mono', () => {
    const left = new Float32Array([0.5, -0.5, 1.0]);
    const right = new Float32Array([0.1, 0.5, 0.0]);
    const mono = mixChannelsToMono([left, right]);
    expect(mono[0]).toBeCloseTo(0.3, 5);
    expect(mono[1]).toBeCloseTo(0.0, 5);
    expect(mono[2]).toBeCloseTo(0.5, 5);
  });

  it('resamples both downsampled (48 kHz -> 16 kHz) and upsampled (8 kHz -> 16 kHz) audio', () => {
    const down = resampleTo16k(makeSine(1, 48000, 300, 0.4), 48000);
    expect(down.length).toBe(16000);

    const up = resampleTo16k(makeSine(1, 8000, 300, 0.4), 8000);
    expect(up.length).toBe(16000);
  });

  it('encodes valid 16 kHz mono 16-bit PCM WAV headers and payload', async () => {
    const pcm = makeSine(0.5, 16000, 440, 0.3);
    const blob = encodeMonoWav16k(pcm);
    expect(blob.type).toBe('audio/wav');
    expect(blob.size).toBe(44 + pcm.length * 2);

    const ab = await blobToArrayBuffer(blob);
    const view = new DataView(ab);
    const riff = String.fromCharCode(
      view.getUint8(0),
      view.getUint8(1),
      view.getUint8(2),
      view.getUint8(3),
    );
    const wave = String.fromCharCode(
      view.getUint8(8),
      view.getUint8(9),
      view.getUint8(10),
      view.getUint8(11),
    );
    expect(riff).toBe('RIFF');
    expect(wave).toBe('WAVE');
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(16000); // sampleRate
    expect(view.getUint16(34, true)).toBe(16); // bitsPerSample
  });
});
