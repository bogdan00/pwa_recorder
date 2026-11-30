/**
 * Deterministic Audiobook Chapter Title Extractor & Sanitizer (ADR-14).
 *
 * Extracts clean, human-ready chapter titles from the spoken opening transcript
 * (and optional Whisper chunk timestamps) produced by on-device Whisper ASR,
 * or sanitizes titles returned by Chrome Built-in AI `LanguageModel`.
 *
 * Tuned & benchmarked against real multilingual (English & Romanian) audiobook
 * recordings, supporting:
 *   - Explicit numbered chapter/part/book headings across major languages
 *   - Named sections (Prologue, Epilogue, Author's Note, etc.)
 *   - Timestamp-bounded opening title chunks (when narrator pauses without punctuation)
 *   - 1-word chapter titles (e.g. "Lavender.") followed by story prose
 *   - Question titles preserving `?` (e.g. "De ce întârzie Moș Crăciun?")
 *   - Natural sentence-case preservation for non-English titles
 *   - Strict prose-only rejection so story openings without headings keep default `Chapter N`
 */

export interface TranscriptChunk {
  text: string;
  startSec: number;
  endSec: number;
}

export interface ExtractedChapterTitle {
  title: string | null;
  cleanedTranscript: string;
  confidence: 'high' | 'medium' | 'none';
  matchedPattern:
    | 'numbered_heading'
    | 'named_section'
    | 'timestamp_chunk_title'
    | 'short_opening_title'
    | 'none';
}

export interface ExtractChapterTitleOptions {
  nextChapterNumber?: number;
  bookTitle?: string;
  /** Detected or configured ISO/Whisper language (e.g. 'en', 'english', 'ro', 'romanian'). */
  language?: string;
  /** Optional Whisper chunk-level timestamps to detect spoken title pause boundaries. */
  chunks?: readonly TranscriptChunk[];
}

const MAX_TITLE_LENGTH = 120;

const WHISPER_LANGUAGE_MAP: Readonly<Record<string, { whisper: string; iso: string }>> = {
  english: { whisper: 'english', iso: 'en' },
  en: { whisper: 'english', iso: 'en' },
  spanish: { whisper: 'spanish', iso: 'es' },
  espanol: { whisper: 'spanish', iso: 'es' },
  español: { whisper: 'spanish', iso: 'es' },
  es: { whisper: 'spanish', iso: 'es' },
  french: { whisper: 'french', iso: 'fr' },
  francais: { whisper: 'french', iso: 'fr' },
  français: { whisper: 'french', iso: 'fr' },
  fr: { whisper: 'french', iso: 'fr' },
  german: { whisper: 'german', iso: 'de' },
  deutsch: { whisper: 'german', iso: 'de' },
  de: { whisper: 'german', iso: 'de' },
  italian: { whisper: 'italian', iso: 'it' },
  italiano: { whisper: 'italian', iso: 'it' },
  it: { whisper: 'italian', iso: 'it' },
  portuguese: { whisper: 'portuguese', iso: 'pt' },
  portugues: { whisper: 'portuguese', iso: 'pt' },
  português: { whisper: 'portuguese', iso: 'pt' },
  pt: { whisper: 'portuguese', iso: 'pt' },
  romanian: { whisper: 'romanian', iso: 'ro' },
  romana: { whisper: 'romanian', iso: 'ro' },
  română: { whisper: 'romanian', iso: 'ro' },
  ro: { whisper: 'romanian', iso: 'ro' },
  dutch: { whisper: 'dutch', iso: 'nl' },
  nederlands: { whisper: 'dutch', iso: 'nl' },
  nl: { whisper: 'dutch', iso: 'nl' },
  polish: { whisper: 'polish', iso: 'pl' },
  polski: { whisper: 'polish', iso: 'pl' },
  pl: { whisper: 'polish', iso: 'pl' },
  japanese: { whisper: 'japanese', iso: 'ja' },
  ja: { whisper: 'japanese', iso: 'ja' },
  chinese: { whisper: 'chinese', iso: 'zh' },
  mandarin: { whisper: 'chinese', iso: 'zh' },
  zh: { whisper: 'chinese', iso: 'zh' },
  korean: { whisper: 'korean', iso: 'ko' },
  ko: { whisper: 'korean', iso: 'ko' },
  russian: { whisper: 'russian', iso: 'ru' },
  ru: { whisper: 'russian', iso: 'ru' },
  ukrainian: { whisper: 'ukrainian', iso: 'uk' },
  uk: { whisper: 'ukrainian', iso: 'uk' },
  swedish: { whisper: 'swedish', iso: 'sv' },
  sv: { whisper: 'swedish', iso: 'sv' },
  norwegian: { whisper: 'norwegian', iso: 'no' },
  no: { whisper: 'norwegian', iso: 'no' },
  danish: { whisper: 'danish', iso: 'da' },
  da: { whisper: 'danish', iso: 'da' },
  hindi: { whisper: 'hindi', iso: 'hi' },
  hi: { whisper: 'hindi', iso: 'hi' },
  arabic: { whisper: 'arabic', iso: 'ar' },
  ar: { whisper: 'arabic', iso: 'ar' },
  turkish: { whisper: 'turkish', iso: 'tr' },
  tr: { whisper: 'turkish', iso: 'tr' },
};

export function mapBookLanguage(language?: string): {
  whisper?: string;
  iso?: string;
} {
  if (!language) return {};
  const normalized = language.trim().toLowerCase();
  if (!normalized) return {};
  const direct = WHISPER_LANGUAGE_MAP[normalized];
  if (direct) return direct;
  const base = normalized.split(/[-_\s]/)[0];
  return WHISPER_LANGUAGE_MAP[base] ?? {};
}

/**
 * Infers language hints from explicit `bookLanguage` first, then unambiguous
 * script/diacritic markers in `bookTitle` (e.g. Romanian `ă ș ț` in
 * `"Povestiri de Crăciun"` or `"Soldățelul de plumb"`).
 * Returns `{}` when ambiguous so Whisper's native acoustic detector runs.
 */
export function inferBookLanguageFromMetadata(
  bookLanguage?: string,
  bookTitle?: string,
): { whisper?: string; iso?: string } {
  const explicit = mapBookLanguage(bookLanguage);
  if (explicit.whisper) return explicit;
  if (!bookTitle) return {};

  // Unambiguous Romanian diacritics (ă, ș, ț, ş, ţ)
  if (/[ăĂșȘțȚşŞţŢ]/.test(bookTitle)) {
    return { whisper: 'romanian', iso: 'ro' };
  }
  // Unambiguous Spanish markers
  if (/[ñÑ¿¡]/.test(bookTitle)) {
    return { whisper: 'spanish', iso: 'es' };
  }
  // Unambiguous German eszett
  if (/ß/.test(bookTitle)) {
    return { whisper: 'german', iso: 'de' };
  }
  // Unambiguous Polish letters
  if (/[łŁńŃśŚźŹżŻąĄęĘ]/.test(bookTitle)) {
    return { whisper: 'polish', iso: 'pl' };
  }
  // Japanese Kana
  if (/[\u3040-\u30ff]/.test(bookTitle)) {
    return { whisper: 'japanese', iso: 'ja' };
  }
  // Korean Hangul
  if (/[\uac00-\ud7af]/.test(bookTitle)) {
    return { whisper: 'korean', iso: 'ko' };
  }
  return {};
}

const KNOWN_HALLUCINATIONS: readonly RegExp[] = [
  /^thank(s|\s+you)(\s+so\s+much)?(\s+for\s+(watching|listening|viewing))?[.!]*$/i,
  /^please\s+(subscribe|like|comment).*$/i,
  /^subtitles?\s+by\b.*$/i,
  /^transcribed\s+by\b.*$/i,
  /^amara\.org$/i,
  /^(you|uh+|um+|hmm+|hm+|oh+|ah+|bye|okay|ok|yes|no|hello|hi|exact|salut|bună|da|nu)[.!?]*$/i,
  /^\.+$/,
];

const SINGLE_WORD_STOP_LIST = new Set([
  'the',
  'and',
  'but',
  'for',
  'yes',
  'no',
  'ok',
  'okay',
  'well',
  'now',
  'then',
  'here',
  'there',
  'this',
  'that',
  'hello',
  'hi',
  'hey',
  'bye',
  'thanks',
  'thank',
  'sorry',
  'please',
  'exact',
  'salut',
  'bună',
  'buna',
  'bine',
  'deci',
  'acum',
  'aici',
  'acolo',
]);

const MINOR_TITLE_WORDS = new Set([
  'a',
  'an',
  'and',
  'as',
  'at',
  'but',
  'by',
  'for',
  'from',
  'in',
  'into',
  'nor',
  'of',
  'off',
  'on',
  'onto',
  'or',
  'out',
  'over',
  'per',
  'so',
  'than',
  'the',
  'to',
  'up',
  'via',
  'with',
  'yet',
]);

const NARRATIVE_PROSE_STARTERS: readonly RegExp[] = [
  // English story prose starters
  /^once\s+upon\s+a\s+time\b/i,
  /^it\s+(was|is|had|began|started|rained|snowed)\b/i,
  /^there\s+(was|were|once|lived|is|are)\b/i,
  /^long\s+(ago|before)\b/i,
  /^one\s+(day|morning|night|evening|afternoon|winter|summer|autumn|spring)\b/i,
  /^(in|on|at|after|before|during|when|while)\s+a\s+/i,
  /^(he|she|they|we|i)\s+(was|were|had|said|walked|ran|looked|opened|heard|felt|knew|thought|could|would|went|came|sat|stood)\b/i,
  /^(mr|mrs|ms|dr)\.\s+\w+\s+(was|were|had|said|lived|walked|sat|stood)\b/i,
  /^(thank\s+you|this\s+(book|story|tale|chapter)|dear\s+|for\s+my\s+)/i,
  // Romanian story prose starters
  /^a\s+fost\s+odat[ăa]\b/i,
  /^aceast[ăa]\s+(e|este)\s+povestea\b/i,
  /^dac[ăa]\s+te\s+uitai\b/i,
  /^cu\s+pu[țt]in\s+timp\s+[îi]nainte\b/i,
  /^[îi]ntr-o\s+(zi|sear[ăa]|diminea[țt][ăa]|noapte|iarn[ăa]|var[ăa])\b/i,
  /^to[țt]i\s+copiii\b/i,
  /^chiar\s+la\s+mijlocul\b/i,
  /^mama\s+arat[ăa]\b/i,
];

const UNIT_WORDS: Readonly<Record<string, number>> = {
  zero: 0,
  one: 1,
  first: 1,
  two: 2,
  second: 2,
  three: 3,
  third: 3,
  four: 4,
  fourth: 4,
  five: 5,
  fifth: 5,
  six: 6,
  sixth: 6,
  seven: 7,
  seventh: 7,
  eight: 8,
  eighth: 8,
  nine: 9,
  ninth: 9,
  ten: 10,
  tenth: 10,
  eleven: 11,
  eleventh: 11,
  twelve: 12,
  twelfth: 12,
  thirteen: 13,
  thirteenth: 13,
  fourteen: 14,
  fourteenth: 14,
  fifteen: 15,
  fifteenth: 15,
  sixteen: 16,
  sixteenth: 16,
  seventeen: 17,
  seventeenth: 17,
  eighteen: 18,
  eighteenth: 18,
  nineteen: 19,
  nineteenth: 19,
};

const TENS_WORDS: Readonly<Record<string, number>> = {
  twenty: 20,
  twentieth: 20,
  thirty: 30,
  thirtieth: 30,
  forty: 40,
  fortieth: 40,
  fifty: 50,
  fiftieth: 50,
  sixty: 60,
  sixtieth: 60,
  seventy: 70,
  seventieth: 70,
  eighty: 80,
  eightieth: 80,
  ninety: 90,
  ninetieth: 90,
};

const ROMAN_NUMERALS: Readonly<Record<string, number>> = {
  i: 1,
  ii: 2,
  iii: 3,
  iv: 4,
  v: 5,
  vi: 6,
  vii: 7,
  viii: 8,
  ix: 9,
  x: 10,
  xi: 11,
  xii: 12,
  xiii: 13,
  xiv: 14,
  xv: 15,
  xvi: 16,
  xvii: 17,
  xviii: 18,
  xix: 19,
  xx: 20,
};

const NUMBERED_HEADING_KEYWORDS: Readonly<Record<string, string>> = {
  chapter: 'Chapter',
  ch: 'Chapter',
  part: 'Part',
  pt: 'Part',
  book: 'Book',
  section: 'Section',
  act: 'Act',
  scene: 'Scene',
  episode: 'Episode',
  lesson: 'Lesson',
  story: 'Story',
  tale: 'Tale',
  capitolul: 'Capitolul',
  capitol: 'Capitolul',
  capítulo: 'Capítulo',
  capitulo: 'Capítulo',
  chapitre: 'Chapitre',
  kapitel: 'Kapitel',
  capitolo: 'Capitolo',
};

const NAMED_SECTION_MAP: Readonly<Record<string, string>> = {
  prologue: 'Prologue',
  epilogue: 'Epilogue',
  introduction: 'Introduction',
  intro: 'Introduction',
  foreword: 'Foreword',
  preface: 'Preface',
  afterword: 'Afterword',
  interlude: 'Interlude',
  dedication: 'Dedication',
  "author's note": "Author's Note",
  'authors note': "Author's Note",
  prolog: 'Prolog',
  prólogo: 'Prólogo',
  prologo: 'Prólogo',
  epilog: 'Epilog',
  epílogo: 'Epílogo',
  epilogo: 'Epílogo',
};

export function cleanRawTranscript(raw: string): string {
  return raw
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[♪♫★☆]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isWhisperHallucination(raw: string): boolean {
  const cleaned = cleanRawTranscript(raw);
  if (!cleaned) return true;
  if (KNOWN_HALLUCINATIONS.some((re) => re.test(cleaned))) {
    return true;
  }

  const tokens = cleaned
    .toLowerCase()
    .replace(/[^a-z0-9\u00c0-\u024f\s]/g, '')
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length >= 4) {
    const unique = new Set(tokens);
    if (unique.size <= 1) return true;
    if (tokens.length >= 6 && unique.size <= 2) return true;
  }
  return false;
}

/**
 * Sanitizes any candidate title (preserving `?` on question titles while
 * removing trailing periods, commas, colons, dashes, and surrounding quotes).
 */
export function sanitizeChapterTitle(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let cleaned = cleanRawTranscript(raw)
    .replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, '')
    .replace(/^(title|chapter title)\s*:\s*/i, '')
    .replace(/\s*[-–—:,;.]+\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned || isWhisperHallucination(cleaned)) {
    return null;
  }

  if (cleaned.length > MAX_TITLE_LENGTH) {
    cleaned = cleaned.slice(0, MAX_TITLE_LENGTH).trim();
  }
  return cleaned || null;
}

export function smartTitleCase(text: string): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '';

  return words
    .map((word, index) => {
      if (/^[A-Z0-9]{2,}$/.test(word)) return word;
      const lower = word.toLowerCase();
      const isEdge = index === 0 || index === words.length - 1;
      if (!isEdge && MINOR_TITLE_WORDS.has(lower)) {
        return lower;
      }
      return lower
        .split('-')
        .map((part, partIdx) => {
          if (!part) return part;
          if (partIdx > 0 && MINOR_TITLE_WORDS.has(part)) return part;
          return part.charAt(0).toUpperCase() + part.slice(1);
        })
        .join('-');
    })
    .join(' ');
}

function preserveNaturalSentenceCase(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function shouldUseEnglishTitleCase(text: string, language?: string): boolean {
  const mapped = mapBookLanguage(language);
  if (mapped.iso && mapped.iso !== 'en') return false;
  if (mapped.iso === 'en') return true;
  // When language is unknown, avoid forcing English Title Case onto strings with
  // non-ASCII diacritics (Romanian, French, Spanish, German, Polish, etc.)
  if (/[^\x00-\x7f]/.test(text)) return false;
  return true;
}

function formatTitlePhrase(text: string, language?: string): string {
  return shouldUseEnglishTitleCase(text, language)
    ? smartTitleCase(text)
    : preserveNaturalSentenceCase(text);
}

export function splitTranscriptSentences(text: string): string[] {
  const placeholder = '\u0000';
  const protectedText = text.replace(
    /\b(Mr|Mrs|Ms|Dr|St|Jr|Sr|Prof|No|Ch|Pt)\./gi,
    `$1${placeholder}`,
  );
  return protectedText
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.replace(new RegExp(placeholder, 'g'), '.').trim())
    .filter(Boolean);
}

function stripLeadingFillers(text: string): string {
  return text
    .replace(
      /^(?:(?:okay|ok|alright|all right|um+|uh+|so|well|now|here we go)[,.\s—–-]+)+/i,
      '',
    )
    .trim();
}

function parseLeadingChapterNumber(
  afterKeyword: string,
): { numberStr: string; remainder: string } | null {
  const trimmed = afterKeyword.replace(/^[:.\s-]+/, '').trim();
  if (!trimmed) return null;

  const arabicMatch = trimmed.match(/^(\d{1,3})\b([\s\S]*)$/);
  if (arabicMatch) {
    return {
      numberStr: arabicMatch[1],
      remainder: arabicMatch[2].trim(),
    };
  }

  const words = trimmed.split(/\s+/);
  const firstClean = words[0].toLowerCase().replace(/[^a-z-]/g, '');
  if (firstClean.includes('-')) {
    const [left, right] = firstClean.split('-');
    if (left in TENS_WORDS && right in UNIT_WORDS && UNIT_WORDS[right] < 10) {
      const value = TENS_WORDS[left] + UNIT_WORDS[right];
      const remainder = trimmed.slice(words[0].length).trim();
      return { numberStr: String(value), remainder };
    }
  }

  if (firstClean in TENS_WORDS) {
    let value = TENS_WORDS[firstClean];
    let consumedLen = words[0].length;
    if (words.length >= 2) {
      const secondClean = words[1].toLowerCase().replace(/[^a-z]/g, '');
      const hasPunctAfterFirst = /[.,:;!?—–-]$/.test(words[0]);
      if (
        !hasPunctAfterFirst &&
        secondClean in UNIT_WORDS &&
        UNIT_WORDS[secondClean] > 0 &&
        UNIT_WORDS[secondClean] < 10
      ) {
        value += UNIT_WORDS[secondClean];
        const afterFirst = trimmed.slice(words[0].length);
        const leadingSpace = afterFirst.length - afterFirst.trimStart().length;
        consumedLen = words[0].length + leadingSpace + words[1].length;
      }
    }
    return {
      numberStr: String(value),
      remainder: trimmed.slice(consumedLen).trim(),
    };
  }

  if (firstClean in UNIT_WORDS && UNIT_WORDS[firstClean] > 0) {
    return {
      numberStr: String(UNIT_WORDS[firstClean]),
      remainder: trimmed.slice(words[0].length).trim(),
    };
  }

  const romanMatch = trimmed.match(/^([ivx]{1,4})(?=$|[\s.,:;!?—–-])([\s\S]*)$/i);
  if (romanMatch) {
    const romanKey = romanMatch[1].toLowerCase();
    const rem = romanMatch[2].trim();
    const looksLikePronounI =
      romanKey === 'i' &&
      /^(am|was|will|have|had|think|guess|just|want|need|start)\b/i.test(rem);
    if (!looksLikePronounI && romanKey in ROMAN_NUMERALS) {
      return {
        numberStr: String(ROMAN_NUMERALS[romanKey]),
        remainder: rem,
      };
    }
  }

  return null;
}

function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function looksLikeNarrativeProse(sentence: string): boolean {
  const trimmed = sentence.trim();
  if (!trimmed) return true;
  if (NARRATIVE_PROSE_STARTERS.some((re) => re.test(trimmed))) {
    return true;
  }
  const words = countWords(trimmed);
  if (words > 10 || trimmed.length > 75) {
    return true;
  }
  if (/[“”"]/.test(trimmed)) {
    return true;
  }
  return false;
}

function cleanSubtitleCandidate(raw: string, language?: string): string | null {
  const stripped = raw
    .replace(/^[\s.,:;—–-]+/, '')
    .replace(/[\s.,:;—–!]+$/, '')
    .trim();
  if (!stripped) return null;
  if (looksLikeNarrativeProse(stripped)) return null;
  if (countWords(stripped) > 10 || stripped.length > 75) return null;
  return formatTitlePhrase(stripped, language);
}

function isValidStandaloneSingleWordTitle(word: string): boolean {
  const bare = word.replace(/[.!?]+$/, '').trim();
  if (bare.length < 3 || bare.length > 32) return false;
  if (/^\d+$/.test(bare)) return false;
  if (SINGLE_WORD_STOP_LIST.has(bare.toLowerCase())) return false;
  // Must contain at least one letter
  return /[a-z\u00c0-\u024f]/i.test(bare);
}

/**
 * Extracts a clean audiobook chapter title from a spoken opening transcript
 * (and optional Whisper chunk timestamps).
 */
export function extractChapterTitleFromTranscript(
  rawTranscript: string,
  options: ExtractChapterTitleOptions = {},
): ExtractedChapterTitle {
  const cleanedTranscript = cleanRawTranscript(rawTranscript);
  if (!cleanedTranscript || isWhisperHallucination(cleanedTranscript)) {
    return {
      title: null,
      cleanedTranscript,
      confidence: 'none',
      matchedPattern: 'none',
    };
  }

  const stripped = stripLeadingFillers(cleanedTranscript);
  if (!stripped) {
    return {
      title: null,
      cleanedTranscript,
      confidence: 'none',
      matchedPattern: 'none',
    };
  }

  const sentences = splitTranscriptSentences(stripped);
  const firstSentence = sentences[0] ?? stripped;
  const secondSentence = sentences[1] ?? '';

  // 1. Check explicit numbered chapter/part/book headings
  const keywordMatch = firstSentence.match(
    /^([a-z\u00c0-\u024f]+)\.?\s+([\s\S]+)$/i,
  );
  if (keywordMatch) {
    const rawKeyword = keywordMatch[1].toLowerCase();
    const canonicalKeyword = NUMBERED_HEADING_KEYWORDS[rawKeyword];
    if (canonicalKeyword) {
      const parsedNum = parseLeadingChapterNumber(keywordMatch[2]);
      if (parsedNum) {
        const baseHeading = `${canonicalKeyword} ${parsedNum.numberStr}`;
        const inlineSubtitle = cleanSubtitleCandidate(
          parsedNum.remainder,
          options.language,
        );
        if (inlineSubtitle) {
          const formatted = sanitizeChapterTitle(
            `${baseHeading} — ${inlineSubtitle}`,
          );
          if (formatted) {
            return {
              title: formatted,
              cleanedTranscript,
              confidence: 'high',
              matchedPattern: 'numbered_heading',
            };
          }
        }

        if (!parsedNum.remainder.replace(/^[.,:;—–-\s]+/, '') && secondSentence) {
          const nextSentenceSubtitle = cleanSubtitleCandidate(
            secondSentence,
            options.language,
          );
          if (nextSentenceSubtitle) {
            const formatted = sanitizeChapterTitle(
              `${baseHeading} — ${nextSentenceSubtitle}`,
            );
            if (formatted) {
              return {
                title: formatted,
                cleanedTranscript,
                confidence: 'high',
                matchedPattern: 'numbered_heading',
              };
            }
          }
        }

        return {
          title: baseHeading,
          cleanedTranscript,
          confidence: 'high',
          matchedPattern: 'numbered_heading',
        };
      }
    }
  }

  // 2. Check named standalone sections (Prologue, Epilogue, Introduction, etc.)
  const namedMatch = firstSentence.match(
    /^(author'?s\s+note|prologue|epilogue|introduction|intro|foreword|preface|afterword|interlude|dedication|pr[oó]logo|ep[ií]logo|prolog|epilog)\b([\s\S]*)$/i,
  );
  if (namedMatch) {
    const key = namedMatch[1].toLowerCase().replace(/\s+/g, ' ');
    const canonicalSection = NAMED_SECTION_MAP[key] ?? smartTitleCase(namedMatch[1]);
    const inlineSubtitle = cleanSubtitleCandidate(namedMatch[2], options.language);
    if (inlineSubtitle) {
      return {
        title: sanitizeChapterTitle(`${canonicalSection} — ${inlineSubtitle}`),
        cleanedTranscript,
        confidence: 'high',
        matchedPattern: 'named_section',
      };
    }
    if (!namedMatch[2].replace(/^[.,:;—–-\s]+/, '') && secondSentence) {
      const nextSub = cleanSubtitleCandidate(secondSentence, options.language);
      if (nextSub) {
        return {
          title: sanitizeChapterTitle(`${canonicalSection} — ${nextSub}`),
          cleanedTranscript,
          confidence: 'high',
          matchedPattern: 'named_section',
        };
      }
    }
    return {
      title: canonicalSection,
      cleanedTranscript,
      confidence: 'high',
      matchedPattern: 'named_section',
    };
  }

  // 3. Check Whisper opening chunk pause boundary (e.g. `[0.6-2.1] Îngerașul obosit | [2.1-8.5] Cu puțin timp...`
  //    where narrator paused after the title without ASR inserting a trailing period)
  if (options.chunks && options.chunks.length >= 2) {
    const firstChunk = options.chunks[0];
    const firstChunkText = stripLeadingFillers(cleanRawTranscript(firstChunk.text));
    const chunkDurationSec = Math.max(0, firstChunk.endSec - firstChunk.startSec);
    // If the first chunk itself contains multiple sentences (e.g. "Lavender. Chiar la mijlocul..."),
    // let step 4 extract Sentence 1 instead of taking the whole chunk!
    const chunkSentences = splitTranscriptSentences(firstChunkText);
    if (
      chunkSentences.length === 1 &&
      chunkDurationSec <= 4.6 &&
      firstChunkText.length > 0 &&
      !looksLikeNarrativeProse(firstChunkText)
    ) {
      const cleanChunk = firstChunkText.replace(/[.!]+$/, '').trim();
      const words = countWords(cleanChunk);
      const validLength =
        (words >= 2 && words <= 8 && cleanChunk.length <= 70) ||
        (words === 1 && isValidStandaloneSingleWordTitle(cleanChunk));
      if (validLength) {
        const formatted = sanitizeChapterTitle(
          formatTitlePhrase(cleanChunk, options.language),
        );
        if (formatted) {
          return {
            title: formatted,
            cleanedTranscript,
            confidence: 'high',
            matchedPattern: 'timestamp_chunk_title',
          };
        }
      }
    }
  }

  // 4. Unnumbered opening title sentence (e.g. "The Midnight Train. It was a cold evening...",
  //    "De ce întârzie Moș Crăciun? Moș Crăciun călătorește...", or 1-word "Lavender. Chiar la mijlocul...")
  const firstClean = firstSentence.replace(/[.!]+$/, '').trim();
  const wordCount = countWords(firstClean);
  const isValidSingleWord =
    wordCount === 1 &&
    sentences.length >= 2 &&
    isValidStandaloneSingleWordTitle(firstClean);
  const isValidMultiWord =
    wordCount >= 2 &&
    wordCount <= 10 &&
    firstClean.length <= 75 &&
    !looksLikeNarrativeProse(firstClean);

  if (isValidSingleWord || isValidMultiWord) {
    const formatted = sanitizeChapterTitle(
      formatTitlePhrase(firstClean, options.language),
    );
    if (formatted) {
      return {
        title: formatted,
        cleanedTranscript,
        confidence: 'medium',
        matchedPattern: 'short_opening_title',
      };
    }
  }

  return {
    title: null,
    cleanedTranscript,
    confidence: 'none',
    matchedPattern: 'none',
  };
}
