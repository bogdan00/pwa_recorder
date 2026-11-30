import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { TranscriptChunk } from '../chapterTitleExtractor';

export interface AudioEvalCase {
  /** Stable identifier within the dataset (relative dir + case id). */
  id: string;
  /** Relative subdirectory path from the eval root (for grouping/reporting). */
  subdir: string;
  bookTitle: string;
  bookLanguage: string;
  /** Absolute path to the audio snippet/recording (if present on disk). */
  audioPath: string | null;
  /** Expected chapter title, or null if the recording starts straight into prose. */
  expectedTitle: string | null;
  hasSpokenTitle: boolean;
  /** Optional reference ground-truth transcript (e.g. from Whisper large-v3-turbo). */
  groundTruth?: string;
  /** Optional reference chunk timestamps. */
  groundTruthChunks?: TranscriptChunk[];
  expectedLanguage?: string;
  sourceKind: 'manifest' | 'project_json';
}

interface ManifestCaseJson {
  id: string;
  audioFile?: string;
  expectedTitle: string | null;
  hasSpokenTitle: boolean;
  groundTruth?: string;
  groundTruthChunks?: TranscriptChunk[];
  expectedLanguage?: string;
}

interface ManifestJson {
  bookTitle: string;
  language?: string;
  cases: ManifestCaseJson[];
}

interface DriveProjectJson {
  title?: string;
  language?: string;
  recordings?: Array<{
    id: string;
    name?: string;
    driveFileName?: string;
    extension?: string;
  }>;
}

const DEFAULT_CHAPTER_RE = /^Chapter\s+\d+$/i;

function isNonDefaultChapterName(name?: string): boolean {
  const trimmed = (name ?? '').trim();
  return trimmed.length > 0 && !DEFAULT_CHAPTER_RE.test(trimmed);
}

/**
 * Recursively discovers audio title evaluation cases inside `rootDir` (or any
 * scoped subdirectory hierarchy within it).
 *
 * Supports two folder conventions:
 *   1. `manifest.json` — curated benchmark manifest (preferred; supports both
 *      positive titled chapters and negative prose-only cases + ground truth).
 *   2. `project.json` — raw StoryTape Google Drive book folder; automatically
 *      uses every chapter whose title is NOT a default `Chapter N` as a labeled
 *      test case when its audio file is present locally in the same folder.
 */
export function discoverAudioEvalCases(rootDir: string): AudioEvalCase[] {
  const resolvedRoot = path.resolve(rootDir);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    return [];
  }

  const results: AudioEvalCase[] = [];

  const walk = (dir: string) => {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));

    const relSubdir = path.relative(resolvedRoot, dir) || '.';
    const manifestPath = path.join(dir, 'manifest.json');
    const projectJsonPath = path.join(dir, 'project.json');

    if (fs.existsSync(manifestPath)) {
      const parsed = JSON.parse(
        fs.readFileSync(manifestPath, 'utf8'),
      ) as ManifestJson;
      for (const c of parsed.cases ?? []) {
        const audioPath = c.audioFile
          ? path.resolve(dir, c.audioFile)
          : null;
        results.push({
          id: `${relSubdir}/${c.id}`,
          subdir: relSubdir,
          bookTitle: parsed.bookTitle ?? path.basename(dir),
          bookLanguage: parsed.language ?? '',
          audioPath: audioPath && fs.existsSync(audioPath) ? audioPath : null,
          expectedTitle: c.expectedTitle,
          hasSpokenTitle: Boolean(c.hasSpokenTitle),
          groundTruth: c.groundTruth,
          groundTruthChunks: c.groundTruthChunks,
          expectedLanguage: c.expectedLanguage,
          sourceKind: 'manifest',
        });
      }
    } else if (fs.existsSync(projectJsonPath)) {
      const parsed = JSON.parse(
        fs.readFileSync(projectJsonPath, 'utf8'),
      ) as DriveProjectJson;
      for (const rec of parsed.recordings ?? []) {
        if (!isNonDefaultChapterName(rec.name)) continue;
        const candidates = [
          rec.driveFileName,
          rec.extension ? `${rec.id}.${rec.extension}` : undefined,
          `${rec.id}.m4a`,
          `${rec.id}.webm`,
          `${rec.id}.wav`,
        ].filter((x): x is string => Boolean(x));

        const matchedFile = candidates
          .map((name) => path.join(dir, name))
          .find((p) => fs.existsSync(p));

        if (!matchedFile) continue;
        results.push({
          id: `${relSubdir}/${rec.id}`,
          subdir: relSubdir,
          bookTitle: parsed.title ?? path.basename(dir),
          bookLanguage: parsed.language ?? '',
          audioPath: matchedFile,
          expectedTitle: rec.name!.trim(),
          hasSpokenTitle: true,
          sourceKind: 'project_json',
        });
      }
    }

    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) {
        walk(path.join(dir, entry.name));
      }
    }
  };

  walk(resolvedRoot);
  return results;
}

/**
 * Decodes an audio snippet/recording to mono Float32 PCM (and sampleRate).
 * Reads 16-bit PCM `.wav` and raw 16 kHz `.f32` natively in pure Node; uses
 * `ffmpeg` (first `maxSec` seconds only) for compressed `.m4a`/`.webm`/`.mp3`.
 */
export function loadOpeningPcmFromFile(
  audioPath: string,
  maxSec = 25,
): { pcm: Float32Array; sampleRate: number } {
  const ext = path.extname(audioPath).toLowerCase();

  if (ext === '.f32') {
    const buf = fs.readFileSync(audioPath);
    const full = new Float32Array(
      buf.buffer,
      buf.byteOffset,
      Math.floor(buf.byteLength / 4),
    );
    const maxSamples = Math.min(full.length, Math.round(maxSec * 16_000));
    return { pcm: full.slice(0, maxSamples), sampleRate: 16_000 };
  }

  if (ext === '.wav') {
    const buf = fs.readFileSync(audioPath);
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const riff = buf.toString('ascii', 0, 4);
    const wave = buf.toString('ascii', 8, 12);
    if (riff !== 'RIFF' || wave !== 'WAVE') {
      throw new Error(`Invalid WAV file: ${audioPath}`);
    }
    const audioFormat = view.getUint16(20, true);
    const channels = view.getUint16(22, true);
    const sampleRate = view.getUint32(24, true);
    const bitsPerSample = view.getUint16(34, true);

    // Find 'data' chunk robustly
    let offset = 12;
    let dataOffset = -1;
    let dataSize = 0;
    while (offset + 8 <= buf.byteLength) {
      const chunkId = buf.toString('ascii', offset, offset + 4);
      const chunkSize = view.getUint32(offset + 4, true);
      if (chunkId === 'data') {
        dataOffset = offset + 8;
        dataSize = Math.min(chunkSize, buf.byteLength - dataOffset);
        break;
      }
      offset += 8 + chunkSize + (chunkSize % 2);
    }
    if (dataOffset < 0) {
      throw new Error(`WAV file missing data chunk: ${audioPath}`);
    }

    const bytesPerSample = bitsPerSample / 8;
    const totalFrames = Math.floor(dataSize / (channels * bytesPerSample));
    const maxFrames = Math.min(totalFrames, Math.round(maxSec * sampleRate));
    const mono = new Float32Array(maxFrames);

    for (let f = 0; f < maxFrames; f += 1) {
      let sum = 0;
      for (let ch = 0; ch < channels; ch += 1) {
        const pos = dataOffset + (f * channels + ch) * bytesPerSample;
        if (audioFormat === 3 && bitsPerSample === 32) {
          sum += view.getFloat32(pos, true);
        } else if (bitsPerSample === 16) {
          sum += view.getInt16(pos, true) / 32768;
        } else {
          throw new Error(
            `Unsupported WAV encoding (fmt=${audioFormat}, bits=${bitsPerSample}) in ${audioPath}`,
          );
        }
      }
      mono[f] = sum / channels;
    }
    return { pcm: mono, sampleRate };
  }

  // Fallback for compressed containers (.m4a, .webm, .mp3, .ogg, etc.) via ffmpeg
  const raw = execFileSync(
    'ffmpeg',
    [
      '-loglevel',
      'error',
      '-i',
      audioPath,
      '-t',
      String(maxSec),
      '-ac',
      '1',
      '-ar',
      '16000',
      '-f',
      'f32le',
      'pipe:1',
    ],
    { maxBuffer: 16 * 1024 * 1024 },
  );
  const pcm = new Float32Array(
    raw.buffer,
    raw.byteOffset,
    Math.floor(raw.byteLength / 4),
  );
  return { pcm: new Float32Array(pcm), sampleRate: 16_000 };
}

function normalizeForComparison(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Computes diacritic-insensitive normalized character similarity in [0, 1]
 * using Levenshtein edit distance.
 */
export function computeTitleSimilarity(
  expected: string,
  actual: string | null,
): number {
  const a = normalizeForComparison(expected);
  const b = normalizeForComparison(actual ?? '');
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  if (a === b) return 1;

  const m = a.length;
  const n = b.length;
  const prev = new Array<number>(n + 1);
  const curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;

  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= n; j += 1) prev[j] = curr[j];
  }

  return Math.max(0, 1 - prev[n] / Math.max(m, n));
}
