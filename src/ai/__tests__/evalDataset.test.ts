import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeTitleSimilarity,
  discoverAudioEvalCases,
  loadOpeningPcmFromFile,
} from '../__eval__/evalDataset';

function writeMinimalWav16k(filePath: string, samples: Float32Array): void {
  const dataBytes = samples.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(s * 32767), 44 + i * 2);
  }
  fs.writeFileSync(filePath, buf);
}

describe('evalDataset directory & subdirectory scoping', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('discovers nested manifest.json and project.json fixtures and scopes cleanly to any subdirectory', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'storytape-eval-'));
    tempDirs.push(root);

    const bookADir = path.join(root, 'group-a', 'book-one');
    const bookBDir = path.join(root, 'group-b', 'drive-book');
    fs.mkdirSync(bookADir, { recursive: true });
    fs.mkdirSync(bookBDir, { recursive: true });

    const tone = new Float32Array(1600).fill(0.25);
    writeMinimalWav16k(path.join(bookADir, 'ch1.wav'), tone);
    fs.writeFileSync(
      path.join(bookADir, 'manifest.json'),
      JSON.stringify({
        bookTitle: 'Lantern Tales',
        language: 'English',
        cases: [
          {
            id: 'ch1',
            audioFile: 'ch1.wav',
            expectedTitle: 'Chapter 1 — The Paper Boat',
            hasSpokenTitle: true,
          },
        ],
      }),
    );

    // Raw StoryTape project.json folder: skips default "Chapter 1" and keeps labeled "The Silver Bridge"
    writeMinimalWav16k(path.join(bookBDir, 'rec-1.wav'), tone);
    writeMinimalWav16k(path.join(bookBDir, 'rec-2.wav'), tone);
    fs.writeFileSync(
      path.join(bookBDir, 'project.json'),
      JSON.stringify({
        title: 'River Stories',
        language: 'English',
        recordings: [
          { id: 'rec-1', name: 'Chapter 1', driveFileName: 'rec-1.wav' },
          { id: 'rec-2', name: 'The Silver Bridge', driveFileName: 'rec-2.wav' },
        ],
      }),
    );

    // Full root discovers both subtrees (and ignores default "Chapter 1" in project.json)
    const allCases = discoverAudioEvalCases(root);
    expect(allCases).toHaveLength(2);
    expect(allCases.map((c) => c.expectedTitle)).toEqual([
      'Chapter 1 — The Paper Boat',
      'The Silver Bridge',
    ]);

    // Scoping to group-a only discovers book-one
    const scopedA = discoverAudioEvalCases(path.join(root, 'group-a'));
    expect(scopedA).toHaveLength(1);
    expect(scopedA[0].bookTitle).toBe('Lantern Tales');
    expect(scopedA[0].audioPath).toBe(path.join(bookADir, 'ch1.wav'));

    // Scoping to group-b only discovers the non-default labeled chapter from project.json
    const scopedB = discoverAudioEvalCases(path.join(root, 'group-b'));
    expect(scopedB).toHaveLength(1);
    expect(scopedB[0].expectedTitle).toBe('The Silver Bridge');
    expect(scopedB[0].sourceKind).toBe('project_json');

    // Pure Node WAV loader reads back 16 kHz mono PCM accurately
    const loaded = loadOpeningPcmFromFile(scopedA[0].audioPath!);
    expect(loaded.sampleRate).toBe(16000);
    expect(loaded.pcm.length).toBe(1600);
    expect(loaded.pcm[10]).toBeCloseTo(0.25, 2);
  });

  it('computes diacritic-insensitive normalized similarity cleanly', () => {
    expect(
      computeTitleSimilarity('Îngerașul obosit', 'Ingerasul obosit'),
    ).toBe(1);
    expect(
      computeTitleSimilarity('Examinarea săptămânală', 'Examinarea saptamanala'),
    ).toBe(1);
    expect(computeTitleSimilarity('Lavender', null)).toBe(0);
  });
});
