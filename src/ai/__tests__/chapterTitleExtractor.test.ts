import { describe, expect, it } from 'vitest';
import {
  extractChapterTitleFromTranscript,
  inferBookLanguageFromMetadata,
  isWhisperHallucination,
  mapBookLanguage,
  sanitizeChapterTitle,
  smartTitleCase,
} from '../chapterTitleExtractor';

describe('chapterTitleExtractor', () => {
  it('extracts spoken-number chapter heading with inline subtitle', () => {
    const res = extractChapterTitleFromTranscript(
      'Chapter three, the lantern in the willow. Clara pulled her wool coat tighter as evening settled.',
    );
    expect(res.title).toBe('Chapter 3 — The Lantern in the Willow');
    expect(res.confidence).toBe('high');
    expect(res.matchedPattern).toBe('numbered_heading');
  });

  it('extracts Arabic-number chapter heading with colon separator', () => {
    const res = extractChapterTitleFromTranscript(
      'Chapter 12: Into the Silver Forest. The autumn wind rustled through tall pines.',
    );
    expect(res.title).toBe('Chapter 12 — Into the Silver Forest');
    expect(res.confidence).toBe('high');
  });

  it('combines pause-split numbered heading and short second-sentence subtitle', () => {
    const res = extractChapterTitleFromTranscript(
      'Chapter one. The paper boat. Rain tapped softly against the attic window.',
    );
    expect(res.title).toBe('Chapter 1 — The Paper Boat');
    expect(res.matchedPattern).toBe('numbered_heading');
  });

  it('keeps numbered heading standalone when followed immediately by story prose', () => {
    const res = extractChapterTitleFromTranscript(
      'Chapter five. Once upon a time there was a curious badger who lived beside the millpond.',
    );
    expect(res.title).toBe('Chapter 5');
    expect(res.matchedPattern).toBe('numbered_heading');
  });

  it('normalizes compound spoken numbers (twenty-one, forty two) and Roman numerals', () => {
    expect(
      extractChapterTitleFromTranscript(
        'Chapter twenty-one, across the river. Morning fog lifted slowly.',
      ).title,
    ).toBe('Chapter 21 — Across the River');

    expect(
      extractChapterTitleFromTranscript(
        'Chapter forty two: The Clockwork Owl. Gears clicked softly.',
      ).title,
    ).toBe('Chapter 42 — The Clockwork Owl');

    expect(
      extractChapterTitleFromTranscript(
        'Part IV — The Hidden Staircase. Nobody had opened that oak latch in years.',
      ).title,
    ).toBe('Part 4 — The Hidden Staircase');
  });

  it('supports named sections (Prologue, Epilogue, Introduction, Author Note)', () => {
    expect(
      extractChapterTitleFromTranscript(
        'Prologue. Before the lighthouse stood on the cliff, sailors followed the stars.',
      ).title,
    ).toBe('Prologue');

    expect(
      extractChapterTitleFromTranscript(
        'Epilogue: Ten summers later. The orchard had grown twice as tall.',
      ).title,
    ).toBe('Epilogue — Ten Summers Later');

    expect(
      extractChapterTitleFromTranscript(
        "Author's note. Thank you for reading aloud with your family.",
      ).title,
    ).toBe("Author's Note");
  });

  it('supports multilingual chapter headings preserving natural non-English sentence case', () => {
    expect(
      extractChapterTitleFromTranscript(
        'Capitolul 2, pădurea fermecată. Era o dimineață liniștită de primăvară.',
        { language: 'romanian' },
      ).title,
    ).toBe('Capitolul 2 — Pădurea fermecată');

    expect(
      extractChapterTitleFromTranscript(
        'Capítulo 4: El mapa perdido. Mateo abrió el cuaderno antiguo.',
        { language: 'spanish' },
      ).title,
    ).toBe('Capítulo 4 — El mapa perdido');

    expect(
      extractChapterTitleFromTranscript(
        'Chapitre 3, la maison bleue. Le soleil brillait sur le jardin.',
        { language: 'french' },
      ).title,
    ).toBe('Chapitre 3 — La maison bleue');

    expect(
      extractChapterTitleFromTranscript(
        'Kapitel 7: Der geheime Garten. Es war ein kalter Morgen.',
        { language: 'german' },
      ).title,
    ).toBe('Kapitel 7 — Der geheime Garten');
  });

  it('extracts unpunctuated opening titles using Whisper chunk timestamp boundaries', () => {
    const res1 = extractChapterTitleFromTranscript(
      'Îngerașul obosit Cu puțin timp înainte de Crăciun, îngerii pregătesc bunătăți în atelier.',
      {
        language: 'ro',
        chunks: [
          { text: 'Îngerașul obosit', startSec: 0.6, endSec: 2.1 },
          {
            text: 'Cu puțin timp înainte de Crăciun, îngerii pregătesc bunătăți în atelier.',
            startSec: 2.1,
            endSec: 8.5,
          },
        ],
      },
    );
    expect(res1.title).toBe('Îngerașul obosit');
    expect(res1.matchedPattern).toBe('timestamp_chunk_title');

    const res2 = extractChapterTitleFromTranscript(
      'Examinarea săptămânală Toți copiii se întoarseră în clasă la ora două fix.',
      {
        language: 'ro',
        chunks: [
          { text: 'Examinarea săptămânală', startSec: 0.0, endSec: 2.2 },
          {
            text: 'Toți copiii se întoarseră în clasă la ora două fix.',
            startSec: 2.2,
            endSec: 9.0,
          },
        ],
      },
    );
    expect(res2.title).toBe('Examinarea săptămânală');
    expect(res2.matchedPattern).toBe('timestamp_chunk_title');
  });

  it('extracts 1-word chapter titles followed by story prose and preserves question marks on question titles', () => {
    const singleWord = extractChapterTitleFromTranscript(
      'Lavender. Chiar la mijlocul primei săptămâni din primul semestru de școală.',
      {
        language: 'ro',
        chunks: [
          {
            text: 'Lavender. Chiar la mijlocul primei săptămâni din primul semestru de școală.',
            startSec: 1.0,
            endSec: 6.2,
          },
        ],
      },
    );
    expect(singleWord.title).toBe('Lavender');

    const questionTitle = extractChapterTitleFromTranscript(
      'De ce întârzie Moș Crăciun? Moș Crăciun călătorește în sania sa peste pădurea înzăpezită.',
      { language: 'ro' },
    );
    expect(questionTitle.title).toBe('De ce întârzie Moș Crăciun?');
  });

  it('returns null for prose-only openings in English and Romanian (no false positives)', () => {
    expect(
      extractChapterTitleFromTranscript(
        'Once upon a time in a quiet valley ringed with birch trees, there lived a young baker named Bram.',
      ).title,
    ).toBeNull();

    expect(
      extractChapterTitleFromTranscript(
        'Aceasta e povestea cu un melc ce-a fost odată și o balenă mare, albastră, cocoșată.',
        { language: 'ro' },
      ).title,
    ).toBeNull();

    expect(
      extractChapterTitleFromTranscript(
        'Dacă te uitai la căsuța de la marginea pădurii, nici nu puteai să îți imaginezi că acolo trăiau nouă suflete.',
        { language: 'ro' },
      ).title,
    ).toBeNull();

    expect(
      extractChapterTitleFromTranscript(
        'Toți copiii din sală așteptau tensionați să vadă ce se întâmplă.',
        { language: 'ro' },
      ).title,
    ).toBeNull();
  });

  it('strips leading spoken fillers before extracting heading', () => {
    const res = extractChapterTitleFromTranscript(
      'Okay, um, Chapter 7, the brass compass. Theo turned the dial gently.',
    );
    expect(res.title).toBe('Chapter 7 — The Brass Compass');
  });

  it('extracts an unnumbered short opening title sentence when not narrative prose', () => {
    const res = extractChapterTitleFromTranscript(
      'The Midnight Train. It was a chilly Tuesday evening when Nora stepped onto the platform.',
    );
    expect(res.title).toBe('The Midnight Train');
    expect(res.matchedPattern).toBe('short_opening_title');
  });

  it('rejects Whisper silence/music hallucinations and degenerate repetition loops', () => {
    expect(isWhisperHallucination('[BLANK_AUDIO]')).toBe(true);
    expect(isWhisperHallucination('(music)')).toBe(true);
    expect(isWhisperHallucination('Thank you for watching.')).toBe(true);
    expect(isWhisperHallucination('Subtitles by Amara.org')).toBe(true);
    expect(isWhisperHallucination('you')).toBe(true);
    expect(isWhisperHallucination('the the the the the')).toBe(true);
    expect(
      extractChapterTitleFromTranscript('Thank you for watching.').title,
    ).toBeNull();
  });

  it('maps book languages and infers language from unambiguous diacritic book titles', () => {
    expect(mapBookLanguage('English')).toEqual({ whisper: 'english', iso: 'en' });
    expect(mapBookLanguage('Română')).toEqual({ whisper: 'romanian', iso: 'ro' });
    expect(mapBookLanguage('es-MX')).toEqual({ whisper: 'spanish', iso: 'es' });
    expect(mapBookLanguage('UnknownLanguage')).toEqual({});

    expect(inferBookLanguageFromMetadata('', 'Povestiri de Crăciun')).toEqual({
      whisper: 'romanian',
      iso: 'ro',
    });
    expect(inferBookLanguageFromMetadata('', 'Matilda')).toEqual({});
  });

  it('sanitizes and smartly title-cases strings cleanly', () => {
    expect(smartTitleCase('a bridge over the misty valley')).toBe(
      'A Bridge over the Misty Valley',
    );
    expect(sanitizeChapterTitle('  "Title: Chapter 2 — The Cove."  ')).toBe(
      'Chapter 2 — The Cove',
    );
    expect(sanitizeChapterTitle('De ce întârzie Moș Crăciun?')).toBe(
      'De ce întârzie Moș Crăciun?',
    );
  });
});
