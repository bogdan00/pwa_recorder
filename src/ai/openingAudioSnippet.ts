/**
 * Opening speech snippet extraction for on-device chapter title detection (ADR-14).
 *
 * Scans up to the first 25 seconds of a recorded PCM timeline, skips leading room
 * silence using an adaptive RMS speech-onset detector, keeps a 250 ms pre-roll,
 * mixes down to mono, and anti-alias resamples to 16 kHz Float32Array (standard
 * input for Whisper and compact 16 kHz WAV for multimodal browser AI).
 */

export const TARGET_ASR_SAMPLE_RATE = 16_000;
export const DEFAULT_MAX_SCAN_SEC = 25;
export const DEFAULT_MAX_SNIPPET_SEC = 10;
export const DEFAULT_PRE_ROLL_SEC = 0.25;

export interface OpeningAudioSnippet {
  pcm16k: Float32Array;
  sampleRate: 16000;
  durationSec: number;
  speechStartSec: number;
  peakRms: number;
  hasSpeech: boolean;
}

export interface ExtractOpeningSnippetOptions {
  maxScanSec?: number;
  maxSnippetSec?: number;
  preRollSec?: number;
  /** Minimum absolute RMS energy required to count a 100 ms frame as speech. */
  minSpeechRms?: number;
}

/**
 * Downmix planar Float32 channels into a single mono Float32Array over [startFrame, endFrame).
 */
export function mixChannelsToMono(
  channels: readonly Float32Array[],
  startFrame = 0,
  endFrame?: number,
): Float32Array {
  if (channels.length === 0) return new Float32Array(0);
  const totalFrames = channels[0].length;
  const start = Math.max(0, Math.min(Math.floor(startFrame), totalFrames));
  const end = Math.max(
    start,
    Math.min(
      endFrame === undefined ? totalFrames : Math.floor(endFrame),
      totalFrames,
    ),
  );
  const len = end - start;
  const mono = new Float32Array(len);
  if (len === 0) return mono;

  if (channels.length === 1) {
    mono.set(channels[0].subarray(start, end));
    return mono;
  }

  const invCh = 1 / channels.length;
  for (let i = 0; i < len; i += 1) {
    let sum = 0;
    const idx = start + i;
    for (let ch = 0; ch < channels.length; ch += 1) {
      sum += channels[ch][idx] ?? 0;
    }
    mono[i] = sum * invCh;
  }
  return mono;
}

/**
 * Anti-alias resampler from arbitrary sampleRate to 16 kHz mono.
 * Uses boxcar averaging over the source span when downsampling (ratio > 1)
 * and linear interpolation when upsampling (ratio < 1).
 */
export function resampleTo16k(
  mono: Float32Array,
  sourceSampleRate: number,
): Float32Array {
  if (mono.length === 0 || sourceSampleRate <= 0) {
    return new Float32Array(0);
  }
  if (sourceSampleRate === TARGET_ASR_SAMPLE_RATE) {
    return new Float32Array(mono);
  }

  const ratio = sourceSampleRate / TARGET_ASR_SAMPLE_RATE;
  const outLength = Math.max(1, Math.round(mono.length / ratio));
  const out = new Float32Array(outLength);

  if (ratio > 1) {
    // Downsampling: average all source samples covered by each output sample bin
    // to prevent high-frequency aliasing into the speech band.
    for (let i = 0; i < outLength; i += 1) {
      const startF = i * ratio;
      const endF = Math.min(mono.length, (i + 1) * ratio);
      const startIdx = Math.floor(startF);
      const endIdx = Math.min(mono.length, Math.ceil(endF));
      let sum = 0;
      let count = 0;
      for (let s = startIdx; s < endIdx; s += 1) {
        sum += mono[s];
        count += 1;
      }
      out[i] = count > 0 ? sum / count : 0;
    }
    return out;
  }

  // Upsampling: linear interpolation
  for (let i = 0; i < outLength; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = mono[idx] ?? 0;
    const s1 = mono[Math.min(mono.length - 1, idx + 1)] ?? s0;
    out[i] = s0 + (s1 - s0) * frac;
  }
  return out;
}

/**
 * Extracts the opening speech snippet from recorded planar PCM channels.
 */
export function extractOpeningSpeechSnippet(
  channels: readonly Float32Array[],
  sampleRate: number,
  options: ExtractOpeningSnippetOptions = {},
): OpeningAudioSnippet {
  const maxScanSec = options.maxScanSec ?? DEFAULT_MAX_SCAN_SEC;
  const maxSnippetSec = options.maxSnippetSec ?? DEFAULT_MAX_SNIPPET_SEC;
  const preRollSec = options.preRollSec ?? DEFAULT_PRE_ROLL_SEC;
  const minSpeechRms = options.minSpeechRms ?? 0.01;

  if (channels.length === 0 || sampleRate <= 0 || channels[0].length === 0) {
    return {
      pcm16k: new Float32Array(0),
      sampleRate: TARGET_ASR_SAMPLE_RATE,
      durationSec: 0,
      speechStartSec: 0,
      peakRms: 0,
      hasSpeech: false,
    };
  }

  const maxScanFrames = Math.min(
    channels[0].length,
    Math.round(maxScanSec * sampleRate),
  );
  const scannedMono = mixChannelsToMono(channels, 0, maxScanFrames);

  // Measure 100 ms RMS windows to locate first speech onset robustly
  const windowFrames = Math.max(1, Math.round(sampleRate * 0.1));
  const windowCount = Math.ceil(scannedMono.length / windowFrames);
  const windowRms = new Float32Array(windowCount);

  let peakRms = 0;
  for (let w = 0; w < windowCount; w += 1) {
    const start = w * windowFrames;
    const end = Math.min(scannedMono.length, start + windowFrames);
    let sumSq = 0;
    for (let i = start; i < end; i += 1) {
      const v = scannedMono[i];
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, end - start));
    windowRms[w] = rms;
    if (rms > peakRms) peakRms = rms;
  }

  // Estimate noise floor from the 20th percentile window RMS
  const sortedRms = Array.from(windowRms).sort((a, b) => a - b);
  const noiseFloor = sortedRms[Math.floor(sortedRms.length * 0.2)] ?? 0;

  // Speech threshold must clear both absolute minimum and noise floor margin
  const adaptiveThreshold = Math.max(
    minSpeechRms,
    Math.min(peakRms * 0.28, Math.max(noiseFloor * 2.5, minSpeechRms)),
  );

  let onsetWindow = -1;
  for (let w = 0; w < windowCount; w += 1) {
    if (windowRms[w] >= adaptiveThreshold) {
      onsetWindow = w;
      break;
    }
  }

  const hasSpeech = peakRms >= minSpeechRms && onsetWindow >= 0;
  if (!hasSpeech) {
    return {
      pcm16k: new Float32Array(0),
      sampleRate: TARGET_ASR_SAMPLE_RATE,
      durationSec: 0,
      speechStartSec: 0,
      peakRms,
      hasSpeech: false,
    };
  }

  const onsetSec = (onsetWindow * windowFrames) / sampleRate;
  const snippetStartSec = Math.max(0, onsetSec - preRollSec);
  const snippetStartFrame = Math.floor(snippetStartSec * sampleRate);
  const snippetEndFrame = Math.min(
    channels[0].length,
    snippetStartFrame + Math.round(maxSnippetSec * sampleRate),
  );

  // Extract directly from original channels so we can extend past maxScanSec
  // if speech began late in the scan window.
  const sliceMono = mixChannelsToMono(
    channels,
    snippetStartFrame,
    snippetEndFrame,
  );
  const pcm16k = resampleTo16k(sliceMono, sampleRate);

  return {
    pcm16k,
    sampleRate: TARGET_ASR_SAMPLE_RATE,
    durationSec: pcm16k.length / TARGET_ASR_SAMPLE_RATE,
    speechStartSec: snippetStartSec,
    peakRms,
    hasSpeech: pcm16k.length >= TARGET_ASR_SAMPLE_RATE * 0.25,
  };
}

/**
 * Encodes 16 kHz mono Float32 PCM into a compact 16-bit PCM WAV Blob
 * suitable for Chrome Built-in AI (`LanguageModel`) multimodal audio prompts.
 */
export function encodeMonoWav16k(pcm16k: Float32Array): Blob {
  const numSamples = pcm16k.length;
  const dataBytes = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // Linear PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, TARGET_ASR_SAMPLE_RATE, true);
  view.setUint32(28, TARGET_ASR_SAMPLE_RATE * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i += 1) {
    const clamped = Math.max(-1, Math.min(1, pcm16k[i]));
    const int16 = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    view.setInt16(offset, Math.round(int16), true);
    offset += 2;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}
