/**
 * Zero-dependency, O(1) slice-based audio container metadata reader & smart
 * chapter-title/notes/narrator resolver (CUJ-12).
 *
 * Reads embedded tags without loading large audio payloads into RAM by walking
 * container headers via `Blob.slice()`:
 *   - MP4 / M4A / M4B (`moov -> udta -> meta -> ilst`, `moov -> meta -> keys+ilst`,
 *     and direct QuickTime `udta` atoms: `©nam`, `©cmt`, `desc`, `ldes`, `©ART`, `aART`, `©alb`, `trkn`)
 *   - MP3 (ID3v2.2 / ID3v2.3 / ID3v2.4 frames `TIT2`, `COMM`, `TPE1`, `TALB`, `TRCK`, `TXXX` + ID3v1 tail)
 *   - WAV (`RIFF -> LIST INFO`: `INAM`, `ICMT`, `IART`, `IPRD`, `ITRK`)
 *   - Ogg / Opus / Vorbis & FLAC (Vorbis Comments: `TITLE`, `COMMENT`, `DESCRIPTION`, `ARTIST`, `ALBUM`, `TRACKNUMBER`)
 */

import type { AudioExtension } from '../types/models';
import { blobToArrayBuffer } from '../utils/blob';

export interface EmbeddedAudioMetadata {
  title?: string;
  comment?: string;
  description?: string;
  artist?: string;
  album?: string;
  trackNumber?: number;
  /** Combined raw description/comment text as stored in the file. */
  rawDescription?: string;
}

export type ImportedTitleSource =
  | 'embedded_title'
  | 'embedded_description'
  | 'filename'
  | 'fallback';

export interface ResolvedImportedChapterMeta {
  suggestedName: string;
  suggestedNotes: string;
  suggestedNarrator?: string;
  trackNumber?: number;
  titleSource: ImportedTitleSource;
  embeddedMetadata: EmbeddedAudioMetadata;
}

/**
 * Abstract random-access byte reader used to parse container headers/atoms
 * without loading full audio files into RAM (works over both `Blob.slice()`
 * and remote HTTP `Range` requests).
 */
export interface ByteSliceSource {
  readonly size: number;
  sliceBytes(start: number, end: number): Promise<ArrayBuffer>;
}

export function blobToByteSliceSource(blob: Blob): ByteSliceSource {
  return {
    size: blob.size,
    sliceBytes: (start, end) => blobToArrayBuffer(blob.slice(start, end)),
  };
}

export interface CachedRangeOptions {
  /** Minimum prefetch window size in bytes (default: 64 KB). */
  chunkBytes?: number;
  /** Snap fetch to EOF when remaining tail is <= this many bytes (default: 256 KB). */
  tailSnapBytes?: number;
  /** Maximum number of remote range fetches per file (default: 8). */
  maxRequests?: number;
  /** Maximum total bytes fetched per file (default: 1 MB). */
  maxTotalBytes?: number;
}

/**
 * Wraps an inclusive-end remote range fetcher (`fetchRange(start, endInclusive)`)
 * in a cached `ByteSliceSource` so MP4 (`moov`-at-start or `moov`-at-end), ID3,
 * WAV `LIST INFO`, and Ogg/FLAC headers are read in typically 1-2 tiny HTTP requests.
 */
export function createCachedRangeByteSliceSource(
  size: number,
  fetchRange: (start: number, endInclusive: number) => Promise<ArrayBuffer>,
  options?: CachedRangeOptions,
): ByteSliceSource {
  const safeSize = Math.max(0, Math.floor(size));
  const chunkBytes = Math.max(1024, options?.chunkBytes ?? 64 * 1024);
  const tailSnapBytes = Math.max(chunkBytes, options?.tailSnapBytes ?? 256 * 1024);
  const maxRequests = Math.max(1, options?.maxRequests ?? 8);
  const maxTotalBytes = Math.max(chunkBytes, options?.maxTotalBytes ?? 1024 * 1024);

  const windows: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  let requestsMade = 0;
  let bytesFetched = 0;

  return {
    size: safeSize,
    async sliceBytes(reqStart: number, reqEnd: number): Promise<ArrayBuffer> {
      const start = Math.max(0, Math.min(safeSize, Math.floor(reqStart)));
      const end = Math.max(start, Math.min(safeSize, Math.floor(reqEnd)));
      if (end <= start) return new ArrayBuffer(0);

      for (const win of windows) {
        if (start >= win.start && end <= win.end) {
          return win.bytes.slice(start - win.start, end - win.start).buffer;
        }
      }

      if (requestsMade >= maxRequests) {
        return new ArrayBuffer(0);
      }

      const fetchStart = start;
      let fetchEnd: number;
      if (safeSize - start <= tailSnapBytes) {
        fetchEnd = safeSize;
      } else {
        fetchEnd = Math.min(safeSize, Math.max(end, start + chunkBytes));
      }

      const remainingBudget = maxTotalBytes - bytesFetched;
      if (remainingBudget <= 0) {
        return new ArrayBuffer(0);
      }
      if (fetchEnd - fetchStart > remainingBudget) {
        if (end - start <= remainingBudget) {
          fetchEnd = end;
        } else {
          return new ArrayBuffer(0);
        }
      }

      requestsMade += 1;
      const buf = await fetchRange(fetchStart, fetchEnd - 1);
      const bytes = new Uint8Array(buf);
      bytesFetched += bytes.byteLength;
      if (bytes.byteLength > 0) {
        windows.push({
          start: fetchStart,
          end: fetchStart + bytes.byteLength,
          bytes,
        });
      }

      const localEnd = Math.min(bytes.byteLength, end - fetchStart);
      if (localEnd <= 0) return new ArrayBuffer(0);
      return bytes.slice(0, localEnd).buffer;
    },
  };
}

const MAX_METADATA_BOX_BYTES = 2 * 1024 * 1024; // 2 MB safety cap per tag block
const MAX_BOX_WALK_STEPS = 128;

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
const utf16BeDecoder = new TextDecoder('utf-16be', { fatal: false });
const utf16LeDecoder = new TextDecoder('utf-16le', { fatal: false });

function decodeLatin1(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function cleanTagText(raw: string | undefined | null): string {
  if (!raw) return '';
  return raw
    .replace(/\0/g, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .join('\n')
    .trim();
}

function readFourCC(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

function readUint64AsNumber(view: DataView, offset: number): number {
  const hi = view.getUint32(offset, false);
  const lo = view.getUint32(offset + 4, false);
  return hi * 0x100000000 + lo;
}

function parseTrackNumberValue(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const m = raw.trim().match(/^(\d{1,4})(?:\s*\/\s*\d+)?$/);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function assignTagField(
  meta: EmbeddedAudioMetadata,
  key: string,
  value: string,
): void {
  const cleaned = cleanTagText(value);
  if (!cleaned) return;
  const k = key.toLowerCase();
  if (
    k === 'title' ||
    k === '©nam' ||
    k === 'com.apple.quicktime.title' ||
    k === 'inam'
  ) {
    if (!meta.title) meta.title = cleaned;
  } else if (
    k === 'comment' ||
    k === '©cmt' ||
    k === 'com.apple.quicktime.comment' ||
    k === 'icmt'
  ) {
    if (!meta.comment) meta.comment = cleaned;
  } else if (
    k === 'description' ||
    k === 'desc' ||
    k === 'ldes' ||
    k === 'com.apple.quicktime.description' ||
    k === 'synopsis' ||
    k === 'summary'
  ) {
    if (!meta.description) meta.description = cleaned;
  } else if (
    k === 'artist' ||
    k === '©art' ||
    k === 'aart' ||
    k === 'author' ||
    k === 'narrator' ||
    k === 'com.apple.quicktime.artist' ||
    k === 'com.apple.quicktime.author' ||
    k === 'iart'
  ) {
    if (!meta.artist) meta.artist = cleaned;
  } else if (
    k === 'album' ||
    k === '©alb' ||
    k === 'com.apple.quicktime.album' ||
    k === 'iprd'
  ) {
    if (!meta.album) meta.album = cleaned;
  } else if (k === 'track' || k === 'tracknumber' || k === 'itrk') {
    const parsed = parseTrackNumberValue(cleaned);
    if (parsed && !meta.trackNumber) meta.trackNumber = parsed;
  }
}

function finalizeMetadata(meta: EmbeddedAudioMetadata): EmbeddedAudioMetadata {
  const parts: string[] = [];
  if (meta.comment) parts.push(meta.comment);
  if (meta.description && meta.description !== meta.comment) {
    parts.push(meta.description);
  }
  if (parts.length > 0) {
    meta.rawDescription = parts.join('\n');
  }
  return meta;
}

// ---------------------------------------------------------------------------
// 1. MP4 / M4A / M4B (ISO BMFF) — O(1) top-level & moov child box walking
// ---------------------------------------------------------------------------

interface BoxHeader {
  type: string;
  start: number;
  headerSize: number;
  size: number;
  end: number;
}

async function readMp4BoxHeaderFromSource(
  source: ByteSliceSource,
  offset: number,
  containerEnd: number,
): Promise<BoxHeader | null> {
  if (offset + 8 > containerEnd) return null;
  const sliceLen = Math.min(16, containerEnd - offset);
  const buf = await source.sliceBytes(offset, offset + sliceLen);
  if (buf.byteLength < 8) return null;
  const view = new DataView(buf);
  let size = view.getUint32(0, false);
  const type = readFourCC(view, 4);
  let headerSize = 8;

  if (size === 1) {
    if (buf.byteLength < 16) return null;
    size = readUint64AsNumber(view, 8);
    headerSize = 16;
  } else if (size === 0) {
    size = containerEnd - offset;
  }

  if (!Number.isFinite(size) || size < headerSize) return null;
  const end = Math.min(containerEnd, offset + size);
  return { type, start: offset, headerSize, size, end };
}

function readBufferBoxHeader(
  view: DataView,
  offset: number,
  containerEnd: number,
): BoxHeader | null {
  if (offset + 8 > containerEnd) return null;
  let size = view.getUint32(offset, false);
  const type = readFourCC(view, offset + 4);
  let headerSize = 8;

  if (size === 1) {
    if (offset + 16 > containerEnd) return null;
    size = readUint64AsNumber(view, offset + 8);
    headerSize = 16;
  } else if (size === 0) {
    size = containerEnd - offset;
  }

  if (!Number.isFinite(size) || size < headerSize) return null;
  const end = Math.min(containerEnd, offset + size);
  return { type, start: offset, headerSize, size, end };
}

function decodeMp4DataAtom(
  bytes: Uint8Array,
  view: DataView,
  dataBox: BoxHeader,
): { text?: string; trackNumber?: number } {
  // Standard `data` atom payload: 4 bytes typeIndicator, 4 bytes locale, then value bytes
  const payloadStart = dataBox.start + dataBox.headerSize;
  if (payloadStart + 8 > dataBox.end) return {};
  const dataType = view.getUint32(payloadStart, false) & 0x00ffffff;
  const valStart = payloadStart + 8;
  const valBytes = bytes.subarray(valStart, dataBox.end);
  if (valBytes.length === 0) return {};

  if (dataType === 1) {
    // UTF-8 string
    return { text: utf8Decoder.decode(valBytes) };
  }
  if (dataType === 2) {
    // UTF-16BE string
    return { text: utf16BeDecoder.decode(valBytes) };
  }
  if (dataType === 0 && valBytes.length >= 4) {
    // Binary integer tuple used by `trkn` (2 bytes pad + 2 bytes track + 2 bytes total)
    const trk = view.getUint16(valStart + 2, false);
    if (trk > 0) return { trackNumber: trk };
  }
  return {};
}

function parseMp4Ilst(
  bytes: Uint8Array,
  view: DataView,
  start: number,
  end: number,
  keysTable: string[],
  meta: EmbeddedAudioMetadata,
): void {
  let pos = start;
  let steps = 0;
  while (pos + 8 <= end && steps < MAX_BOX_WALK_STEPS) {
    steps += 1;
    const item = readBufferBoxHeader(view, pos, end);
    if (!item) break;

    let itemKey = item.type;
    // Check for 1-based index into `keys` table (QuickTime mdta style: 4-byte uint32 big-endian)
    const numericIndex = view.getUint32(item.start + 4, false);
    if (
      keysTable.length > 0 &&
      numericIndex >= 1 &&
      numericIndex <= keysTable.length
    ) {
      itemKey = keysTable[numericIndex - 1];
    }

    // Handle iTunes freeform `----` atom (`mean` + `name` + `data`)
    let freeformName = '';
    let childPos = item.start + item.headerSize;
    let childSteps = 0;
    while (childPos + 8 <= item.end && childSteps < 16) {
      childSteps += 1;
      const child = readBufferBoxHeader(view, childPos, item.end);
      if (!child) break;

      if (child.type === 'name' && item.type === '----') {
        const nameStart = child.start + child.headerSize + 4; // skip FullBox version/flags
        if (nameStart < child.end) {
          freeformName = utf8Decoder.decode(bytes.subarray(nameStart, child.end));
        }
      } else if (child.type === 'data') {
        const decoded = decodeMp4DataAtom(bytes, view, child);
        const effectiveKey = freeformName || itemKey;
        if (effectiveKey === 'trkn' && decoded.trackNumber) {
          if (!meta.trackNumber) meta.trackNumber = decoded.trackNumber;
        } else if (decoded.text) {
          assignTagField(meta, effectiveKey, decoded.text);
        }
      }
      childPos = child.end;
    }

    pos = item.end;
  }
}

function parseMp4MetaContainer(
  bytes: Uint8Array,
  view: DataView,
  start: number,
  end: number,
  meta: EmbeddedAudioMetadata,
): void {
  // `meta` is normally a FullBox (4 bytes version/flags before children),
  // though some QuickTime muxers omit the 4-byte header and start directly with `hdlr`/`keys`/`ilst`.
  let pos = start;
  if (pos + 8 <= end) {
    const directFourCC = readFourCC(view, pos + 4);
    if (
      directFourCC !== 'hdlr' &&
      directFourCC !== 'keys' &&
      directFourCC !== 'ilst'
    ) {
      pos += 4;
    }
  }

  const keysTable: string[] = [];
  let walk = pos;
  let steps = 0;
  while (walk + 8 <= end && steps < MAX_BOX_WALK_STEPS) {
    steps += 1;
    const child = readBufferBoxHeader(view, walk, end);
    if (!child) break;

    if (child.type === 'keys') {
      // FullBox (4 bytes version/flags) + entry_count (uint32) + entries [size(4) + namespace(4) + keyBytes]
      const keysBody = child.start + child.headerSize;
      if (keysBody + 8 <= child.end) {
        const count = Math.min(256, view.getUint32(keysBody + 4, false));
        let kPos = keysBody + 8;
        for (let i = 0; i < count && kPos + 8 <= child.end; i += 1) {
          const kSize = view.getUint32(kPos, false);
          if (kSize < 8 || kPos + kSize > child.end) break;
          const kName = utf8Decoder.decode(
            bytes.subarray(kPos + 8, kPos + kSize),
          );
          keysTable.push(kName);
          kPos += kSize;
        }
      }
    } else if (child.type === 'ilst') {
      parseMp4Ilst(
        bytes,
        view,
        child.start + child.headerSize,
        child.end,
        keysTable,
        meta,
      );
    }

    walk = child.end;
  }
}

function parseMp4UdtaContainer(
  bytes: Uint8Array,
  view: DataView,
  start: number,
  end: number,
  meta: EmbeddedAudioMetadata,
): void {
  let pos = start;
  let steps = 0;
  while (pos + 8 <= end && steps < MAX_BOX_WALK_STEPS) {
    steps += 1;
    const child = readBufferBoxHeader(view, pos, end);
    if (!child) break;

    if (child.type === 'meta') {
      parseMp4MetaContainer(
        bytes,
        view,
        child.start + child.headerSize,
        child.end,
        meta,
      );
    } else if (child.type.startsWith('©') || child.type === 'desc') {
      // Legacy QuickTime direct text atom inside udta: uint16 len + uint16 lang + text
      const bodyStart = child.start + child.headerSize;
      if (bodyStart + 4 < child.end) {
        const textLen = view.getUint16(bodyStart, false);
        const textStart = bodyStart + 4;
        const textEnd = Math.min(child.end, textStart + textLen);
        if (textEnd > textStart) {
          const text = utf8Decoder.decode(bytes.subarray(textStart, textEnd));
          assignTagField(meta, child.type, text);
        }
      }
    }

    pos = child.end;
  }
}

export async function readMp4MetadataFromSource(
  source: ByteSliceSource,
): Promise<EmbeddedAudioMetadata> {
  const meta: EmbeddedAudioMetadata = {};
  let pos = 0;
  let steps = 0;

  // Walk top-level boxes; jump directly over `mdat` without reading its bytes!
  while (pos + 8 <= source.size && steps < MAX_BOX_WALK_STEPS) {
    steps += 1;
    const box = await readMp4BoxHeaderFromSource(source, pos, source.size);
    if (!box) break;

    if (box.type === 'moov') {
      // Walk direct children of `moov`, reading only `udta` and `meta` (skipping large `trak` tables)
      let childPos = box.start + box.headerSize;
      let childSteps = 0;
      while (childPos + 8 <= box.end && childSteps < MAX_BOX_WALK_STEPS) {
        childSteps += 1;
        const child = await readMp4BoxHeaderFromSource(source, childPos, box.end);
        if (!child) break;

        if (
          (child.type === 'udta' || child.type === 'meta') &&
          child.size <= MAX_METADATA_BOX_BYTES
        ) {
          const buf = await source.sliceBytes(
            child.start + child.headerSize,
            child.end,
          );
          const bytes = new Uint8Array(buf);
          const view = new DataView(buf);
          if (child.type === 'udta') {
            parseMp4UdtaContainer(bytes, view, 0, bytes.length, meta);
          } else {
            parseMp4MetaContainer(bytes, view, 0, bytes.length, meta);
          }
        }
        childPos = child.end;
      }
      break;
    }

    pos = box.end;
  }

  return finalizeMetadata(meta);
}

export function readMp4MetadataFromBlob(
  blob: Blob,
): Promise<EmbeddedAudioMetadata> {
  return readMp4MetadataFromSource(blobToByteSliceSource(blob));
}

// ---------------------------------------------------------------------------
// 2. MP3 (ID3v2.2 / ID3v2.3 / ID3v2.4 + ID3v1 fallback)
// ---------------------------------------------------------------------------

function decodeId3Text(encoding: number, bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  if (encoding === 0) {
    return decodeLatin1(bytes);
  }
  if (encoding === 1) {
    // UTF-16 with BOM
    if (bytes.length >= 2) {
      if (bytes[0] === 0xfe && bytes[1] === 0xff) {
        return utf16BeDecoder.decode(bytes.subarray(2));
      }
      if (bytes[0] === 0xff && bytes[1] === 0xfe) {
        return utf16LeDecoder.decode(bytes.subarray(2));
      }
    }
    return utf16LeDecoder.decode(bytes);
  }
  if (encoding === 2) {
    return utf16BeDecoder.decode(bytes);
  }
  return utf8Decoder.decode(bytes);
}

function findId3Terminator(
  bytes: Uint8Array,
  start: number,
  isUtf16: boolean,
): { end: number; next: number } {
  if (isUtf16) {
    for (let i = start; i + 1 < bytes.length; i += 2) {
      if (bytes[i] === 0 && bytes[i + 1] === 0) {
        return { end: i, next: i + 2 };
      }
    }
    return { end: bytes.length, next: bytes.length };
  }
  for (let i = start; i < bytes.length; i += 1) {
    if (bytes[i] === 0) {
      return { end: i, next: i + 1 };
    }
  }
  return { end: bytes.length, next: bytes.length };
}

function decodeSynchsafeUint32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] & 0x7f) << 21) |
    ((bytes[offset + 1] & 0x7f) << 14) |
    ((bytes[offset + 2] & 0x7f) << 7) |
    (bytes[offset + 3] & 0x7f)
  );
}

export async function readId3MetadataFromSource(
  source: ByteSliceSource,
): Promise<EmbeddedAudioMetadata> {
  const meta: EmbeddedAudioMetadata = {};

  if (source.size >= 10) {
    const hdrBuf = await source.sliceBytes(0, 10);
    if (hdrBuf.byteLength >= 10) {
      const hdr = new Uint8Array(hdrBuf);
      if (hdr[0] === 0x49 && hdr[1] === 0x44 && hdr[2] === 0x33) {
        const majorVersion = hdr[3];
        const tagSize = decodeSynchsafeUint32(hdr, 6);
        const readLen = Math.min(tagSize, MAX_METADATA_BOX_BYTES, source.size - 10);
        if (readLen > 0) {
          const bodyBuf = await source.sliceBytes(10, 10 + readLen);
          const bytes = new Uint8Array(bodyBuf);
          const view = new DataView(bodyBuf);
          let pos = 0;

          // Skip optional extended header (bit 6 of flags)
          if ((hdr[5] & 0x40) !== 0 && bytes.length >= 4) {
            const extSize =
              majorVersion === 4
                ? decodeSynchsafeUint32(bytes, 0)
                : view.getUint32(0, false) + 4;
            if (extSize > 0 && extSize < bytes.length) {
              pos = extSize;
            }
          }

          const isV22 = majorVersion === 2;
          const frameHdrLen = isV22 ? 6 : 10;

          while (pos + frameHdrLen <= bytes.length) {
            if (bytes[pos] === 0) break; // padding reached
            const frameId = isV22
              ? decodeLatin1(bytes.subarray(pos, pos + 3))
              : decodeLatin1(bytes.subarray(pos, pos + 4));
            const frameSize = isV22
              ? (bytes[pos + 3] << 16) | (bytes[pos + 4] << 8) | bytes[pos + 5]
              : majorVersion === 4
                ? decodeSynchsafeUint32(bytes, pos + 4)
                : view.getUint32(pos + 4, false);

            if (frameSize <= 0 || pos + frameHdrLen + frameSize > bytes.length) {
              break;
            }
            const payload = bytes.subarray(
              pos + frameHdrLen,
              pos + frameHdrLen + frameSize,
            );
            pos += frameHdrLen + frameSize;

            if (payload.length < 2) continue;
            const enc = payload[0];
            const isUtf16 = enc === 1 || enc === 2;

            if (frameId === 'TIT2' || frameId === 'TT2') {
              assignTagField(meta, 'title', decodeId3Text(enc, payload.subarray(1)));
            } else if (frameId === 'TPE1' || frameId === 'TP1') {
              assignTagField(meta, 'artist', decodeId3Text(enc, payload.subarray(1)));
            } else if (frameId === 'TALB' || frameId === 'TAL') {
              assignTagField(meta, 'album', decodeId3Text(enc, payload.subarray(1)));
            } else if (frameId === 'TRCK' || frameId === 'TRK') {
              assignTagField(meta, 'track', decodeId3Text(enc, payload.subarray(1)));
            } else if (frameId === 'COMM' || frameId === 'COM') {
              // [enc(1)] [lang(3)] [shortDesc\0] [actualCommentText]
              if (payload.length > 4) {
                const descTerm = findId3Terminator(payload, 4, isUtf16);
                const commentText = decodeId3Text(
                  enc,
                  payload.subarray(descTerm.next),
                );
                const shortDesc = decodeId3Text(
                  enc,
                  payload.subarray(4, descTerm.end),
                );
                assignTagField(meta, 'comment', commentText || shortDesc);
              }
            } else if (frameId === 'TXXX') {
              const descTerm = findId3Terminator(payload, 1, isUtf16);
              const descKey = cleanTagText(
                decodeId3Text(enc, payload.subarray(1, descTerm.end)),
              ).toLowerCase();
              const valText = decodeId3Text(enc, payload.subarray(descTerm.next));
              if (
                descKey === 'description' ||
                descKey === 'comment' ||
                descKey === 'notes' ||
                descKey === 'title' ||
                descKey === 'narrator'
              ) {
                assignTagField(
                  meta,
                  descKey === 'notes' ? 'description' : descKey,
                  valText,
                );
              }
            }
          }
        }
      }
    }
  }

  // Fallback: 128-byte ID3v1 tag at very end of file
  if (!meta.title && !meta.comment && !meta.artist && source.size >= 128) {
    const tailBuf = await source.sliceBytes(source.size - 128, source.size);
    if (tailBuf.byteLength >= 128) {
      const tail = new Uint8Array(tailBuf);
      if (tail[0] === 0x54 && tail[1] === 0x41 && tail[2] === 0x47) {
        assignTagField(meta, 'title', decodeLatin1(tail.subarray(3, 33)));
        assignTagField(meta, 'artist', decodeLatin1(tail.subarray(33, 63)));
        assignTagField(meta, 'album', decodeLatin1(tail.subarray(63, 93)));
        const hasTrack = tail[125] === 0 && tail[126] > 0;
        const commentBytes = tail.subarray(97, hasTrack ? 125 : 127);
        assignTagField(meta, 'comment', decodeLatin1(commentBytes));
        if (hasTrack && !meta.trackNumber) {
          meta.trackNumber = tail[126];
        }
      }
    }
  }

  return finalizeMetadata(meta);
}

export function readId3MetadataFromBlob(
  blob: Blob,
): Promise<EmbeddedAudioMetadata> {
  return readId3MetadataFromSource(blobToByteSliceSource(blob));
}

// ---------------------------------------------------------------------------
// 3. WAV (`RIFF` -> `LIST` `INFO`)
// ---------------------------------------------------------------------------

export async function readWavInfoMetadataFromSource(
  source: ByteSliceSource,
): Promise<EmbeddedAudioMetadata> {
  const meta: EmbeddedAudioMetadata = {};
  if (source.size < 20) return meta;

  const headBuf = await source.sliceBytes(0, 12);
  if (headBuf.byteLength < 12) return meta;
  const headView = new DataView(headBuf);
  if (readFourCC(headView, 0) !== 'RIFF' || readFourCC(headView, 8) !== 'WAVE') {
    return meta;
  }

  let pos = 12;
  let steps = 0;
  while (pos + 8 <= source.size && steps < MAX_BOX_WALK_STEPS) {
    steps += 1;
    const hdrBuf = await source.sliceBytes(pos, pos + 8);
    if (hdrBuf.byteLength < 8) break;
    const hdrView = new DataView(hdrBuf);
    const chunkId = readFourCC(hdrView, 0);
    const chunkSize = hdrView.getUint32(4, true);
    const chunkEnd = Math.min(source.size, pos + 8 + chunkSize);

    if (
      chunkId === 'LIST' &&
      chunkSize >= 4 &&
      chunkSize <= MAX_METADATA_BOX_BYTES
    ) {
      const listBuf = await source.sliceBytes(pos + 8, chunkEnd);
      const listBytes = new Uint8Array(listBuf);
      const listView = new DataView(listBuf);
      if (listBytes.length >= 4 && readFourCC(listView, 0) === 'INFO') {
        let subPos = 4;
        while (subPos + 8 <= listBytes.length) {
          const subId = readFourCC(listView, subPos);
          const subSize = listView.getUint32(subPos + 4, true);
          const subStart = subPos + 8;
          const subEnd = Math.min(listBytes.length, subStart + subSize);
          if (subEnd > subStart) {
            const text = utf8Decoder.decode(listBytes.subarray(subStart, subEnd));
            assignTagField(meta, subId, text);
          }
          subPos = subStart + subSize + (subSize % 2);
        }
      }
    }

    const advance = 8 + chunkSize + (chunkSize % 2);
    if (advance <= 8) break;
    pos += advance;
  }

  return finalizeMetadata(meta);
}

export function readWavInfoMetadataFromBlob(
  blob: Blob,
): Promise<EmbeddedAudioMetadata> {
  return readWavInfoMetadataFromSource(blobToByteSliceSource(blob));
}

// ---------------------------------------------------------------------------
// 4. Ogg (Opus / Vorbis) & FLAC Vorbis Comments
// ---------------------------------------------------------------------------

function parseVorbisCommentPayload(
  bytes: Uint8Array,
  view: DataView,
  startOffset: number,
  meta: EmbeddedAudioMetadata,
): void {
  let pos = startOffset;
  if (pos + 4 > bytes.length) return;
  const vendorLen = view.getUint32(pos, true);
  pos += 4 + vendorLen;
  if (pos + 4 > bytes.length) return;
  const count = Math.min(256, view.getUint32(pos, true));
  pos += 4;

  for (let i = 0; i < count && pos + 4 <= bytes.length; i += 1) {
    const len = view.getUint32(pos, true);
    pos += 4;
    if (len <= 0 || pos + len > bytes.length) break;
    const entry = utf8Decoder.decode(bytes.subarray(pos, pos + len));
    pos += len;
    const eq = entry.indexOf('=');
    if (eq > 0) {
      assignTagField(meta, entry.slice(0, eq), entry.slice(eq + 1));
    }
  }
}

export async function readVorbisCommentsFromSource(
  source: ByteSliceSource,
): Promise<EmbeddedAudioMetadata> {
  const meta: EmbeddedAudioMetadata = {};
  const sliceLen = Math.min(source.size, 65536);
  if (sliceLen < 16) return meta;
  const buf = await source.sliceBytes(0, sliceLen);
  if (buf.byteLength < 16) return meta;
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);

  // FLAC: `fLaC` followed by 4-byte metadata block headers (type 4 = VORBIS_COMMENT)
  if (readFourCC(view, 0) === 'fLaC') {
    let pos = 4;
    while (pos + 4 <= bytes.length) {
      const headerByte = bytes[pos];
      const isLast = (headerByte & 0x80) !== 0;
      const blockType = headerByte & 0x7f;
      const blockLen =
        (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
      pos += 4;
      if (blockType === 4 && pos + blockLen <= bytes.length) {
        parseVorbisCommentPayload(bytes, view, pos, meta);
        break;
      }
      pos += blockLen;
      if (isLast) break;
    }
    return finalizeMetadata(meta);
  }

  // Ogg: scan first 64 KB for `OpusTags` or `\x03vorbis`
  if (readFourCC(view, 0) === 'OggS') {
    const opusSig = [0x4f, 0x70, 0x75, 0x73, 0x54, 0x61, 0x67, 0x73]; // OpusTags
    const vorbisSig = [0x03, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73]; // \x03vorbis

    const findSig = (sig: number[]): number => {
      outer: for (let i = 0; i <= bytes.length - sig.length; i += 1) {
        for (let j = 0; j < sig.length; j += 1) {
          if (bytes[i + j] !== sig[j]) continue outer;
        }
        return i + sig.length;
      }
      return -1;
    };

    const opusOffset = findSig(opusSig);
    if (opusOffset > 0) {
      parseVorbisCommentPayload(bytes, view, opusOffset, meta);
    } else {
      const vorbisOffset = findSig(vorbisSig);
      if (vorbisOffset > 0) {
        parseVorbisCommentPayload(bytes, view, vorbisOffset, meta);
      }
    }
  }

  return finalizeMetadata(meta);
}

export function readVorbisCommentsFromBlob(
  blob: Blob,
): Promise<EmbeddedAudioMetadata> {
  return readVorbisCommentsFromSource(blobToByteSliceSource(blob));
}

/**
 * Extracts embedded container metadata from any `ByteSliceSource` (local Blob
 * or remote HTTP `Range` source) in O(1) memory.
 * Never throws; returns an empty object if no tags are present or unreadable.
 */
export async function extractAudioMetadataFromSource(
  source: ByteSliceSource,
  extension: AudioExtension,
): Promise<EmbeddedAudioMetadata> {
  try {
    switch (extension) {
      case 'm4a':
        return await readMp4MetadataFromSource(source);
      case 'mp3':
        return await readId3MetadataFromSource(source);
      case 'wav':
        return await readWavInfoMetadataFromSource(source);
      case 'ogg':
      case 'flac':
        return await readVorbisCommentsFromSource(source);
      default:
        return {};
    }
  } catch {
    return {};
  }
}

/**
 * Extracts embedded container metadata from an audio Blob/File in O(1) memory.
 * Never throws; returns an empty object if no tags are present or unreadable.
 */
export function extractAudioMetadataFromBlob(
  blob: Blob,
  extension: AudioExtension,
): Promise<EmbeddedAudioMetadata> {
  return extractAudioMetadataFromSource(blobToByteSliceSource(blob), extension);
}

// ---------------------------------------------------------------------------
// 5. Smart Chapter Name, Notes, Narrator & Track Resolution
// ---------------------------------------------------------------------------

/**
 * Detects auto-generated recorder filenames/titles (timestamps, generic memos,
 * WhatsApp voice notes, bare numbers) so a meaningful embedded description or
 * comment takes precedence over them.
 */
export function isGenericRecorderTitle(raw: string | undefined | null): boolean {
  const text = (raw ?? '').trim();
  if (!text) return true;

  // Bare numbers or punctuation
  if (/^[\d\s._-]+$/.test(text)) return true;

  // Date/time stamp patterns (e.g. "2026-11-15 15.16.03", "20261115_151603", "15-11-2026 15:16")
  if (
    /^(?:(?:rec|aud|audio|voice|memo|ptt|recording|clip|sound|track|vid|img)[\s._-]*)?\d{4}[-._/]?\d{2}[-._/]?\d{2}(?:[\sT._-]+\d{2}[:._-]?\d{2}(?:[:._-]?\d{2})?)?(?:[\s._-]*wa\d+)?$/i.test(
      text,
    )
  ) {
    return true;
  }
  if (
    /^(?:(?:rec|aud|audio|voice|memo|ptt|recording|clip)[\s._-]*)?\d{2}[-._/]\d{2}[-._/]\d{4}(?:[\sT._-]+\d{2}[:._-]?\d{2}(?:[:._-]?\d{2})?)?$/i.test(
      text,
    )
  ) {
    return true;
  }

  // Generic default titles ("Recording 1", "New Recording 3", "Voice 001", "Audio_02", "Chapter 1")
  if (
    /^(?:new\s+)?(?:recording|voice(?:\s*memo)?|audio|memo|track|clip|rec|aud|untitled|chapter)\s*[#_-]?\s*\d*$/i.test(
      text,
    )
  ) {
    return true;
  }

  return false;
}

function capitalizeIfAllLowercase(text: string): string {
  if (!text) return text;
  // Only capitalize the initial letter when the user typed an all-lowercase title
  // (e.g., "cititoarea" -> "Cititoarea"), preserving deliberate casing otherwise.
  if (text === text.toLocaleLowerCase() && text !== text.toLocaleUpperCase()) {
    return text.charAt(0).toLocaleUpperCase() + text.slice(1);
  }
  return text;
}

/**
 * Extracts an optional leading track/chapter number and cleaned title from a
 * tag string (e.g. `"1. cititoarea"` -> `{ trackNumber: 1, cleanTitle: "Cititoarea" }`).
 */
export function parseLeadingTrackAndTitle(raw: string): {
  trackNumber?: number;
  cleanTitle: string;
} {
  const normalized = raw.replace(/\s+/g, ' ').trim();
  const m = normalized.match(/^(\d{1,3})\s*(?:[.)\-–—:]\s*|\s+)(?=\S)(.+)$/);
  if (m) {
    const trackNumber = Number(m[1]);
    const rest = m[2].trim();
    if (rest.length > 0 && !/^[\d\s._-]+$/.test(rest)) {
      return {
        trackNumber:
          Number.isFinite(trackNumber) && trackNumber > 0
            ? trackNumber
            : undefined,
        cleanTitle: capitalizeIfAllLowercase(rest).slice(0, 120),
      };
    }
  }
  return {
    cleanTitle: capitalizeIfAllLowercase(normalized).slice(0, 120),
  };
}

/**
 * Resolves the best chapter name, notes, narrator, and sort track number from
 * an imported file's name and embedded audio container tags.
 */
export function resolveImportedChapterMetadata(
  fileName: string,
  derivedFileNameTitle: string,
  embeddedMetadata: EmbeddedAudioMetadata,
  fallbackIndex = 0,
): ResolvedImportedChapterMeta {
  const fallbackName = `Chapter ${fallbackIndex + 1}`;
  const rawTitle = cleanTagText(embeddedMetadata.title);
  const rawDesc = cleanTagText(
    embeddedMetadata.rawDescription ||
      embeddedMetadata.comment ||
      embeddedMetadata.description,
  );
  const rawArtist = cleanTagText(embeddedMetadata.artist);

  let trackNumber = embeddedMetadata.trackNumber;
  let suggestedName = '';
  let suggestedNotes = '';
  let titleSource: ImportedTitleSource = 'fallback';

  const descLines = rawDesc
    ? rawDesc
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
    : [];
  const firstDescLine = descLines[0] ?? '';
  const extraDescLines = descLines.slice(1).join('\n');

  // 1. Prefer a meaningful embedded `title` (ignoring generic timestamps like "2026-11-15 15.16.03")
  if (rawTitle && !isGenericRecorderTitle(rawTitle)) {
    const parsed = parseLeadingTrackAndTitle(rawTitle);
    suggestedName = parsed.cleanTitle;
    if (!trackNumber && parsed.trackNumber) trackNumber = parsed.trackNumber;
    titleSource = 'embedded_title';
    if (rawDesc && rawDesc.toLowerCase() !== rawTitle.toLowerCase()) {
      suggestedNotes = rawDesc.slice(0, 500);
    }
  }
  // 2. Otherwise use a concise, meaningful embedded `comment` / `description` (e.g. "1. cititoarea")
  else if (
    firstDescLine &&
    firstDescLine.length <= 120 &&
    !isGenericRecorderTitle(firstDescLine)
  ) {
    const parsed = parseLeadingTrackAndTitle(firstDescLine);
    suggestedName = parsed.cleanTitle;
    if (!trackNumber && parsed.trackNumber) trackNumber = parsed.trackNumber;
    titleSource = 'embedded_description';
    if (extraDescLines) {
      suggestedNotes = extraDescLines.slice(0, 500);
    }
  }
  // 3. Otherwise use a meaningful filename
  else if (derivedFileNameTitle && !isGenericRecorderTitle(derivedFileNameTitle)) {
    suggestedName = derivedFileNameTitle;
    titleSource = 'filename';
    if (rawDesc) {
      suggestedNotes = rawDesc.slice(0, 500);
    }
  }
  // 4. Final fallback: filename (if non-empty) -> embedded title -> Chapter N
  else {
    const baseNoExt = fileName
      .split(/[/\\]/)
      .pop()
      ?.replace(/\.[^./\\]+$/, '')
      .trim();
    suggestedName =
      derivedFileNameTitle || rawTitle || baseNoExt || fallbackName;
    titleSource = derivedFileNameTitle ? 'filename' : 'fallback';
    if (rawDesc) {
      suggestedNotes = rawDesc.slice(0, 500);
    }
  }

  return {
    suggestedName: suggestedName || fallbackName,
    suggestedNotes,
    suggestedNarrator: rawArtist ? rawArtist.slice(0, 80) : undefined,
    trackNumber,
    titleSource,
    embeddedMetadata,
  };
}

export interface TrackedChapterSlot {
  id: string;
  trackNumber?: number;
}

/**
 * Computes the final chapter ID order when inserting `incoming` chapters into
 * a book that already has `existingIds`.
 *
 * When `respectTrackNumbers` is true (default), incoming chapters that carry a
 * positive 1-based `trackNumber` (e.g. `"2. domnul wormud..."` -> `trackNumber: 2`)
 * are inserted at their natural 1-based slot (clamped to `[0, currentLength]`),
 * shifting subsequent existing chapters down cleanly. Chapters without a track
 * number are appended at the end in their original order.
 */
export function buildInsertedChapterOrder(
  existingIds: readonly string[],
  incoming: readonly TrackedChapterSlot[],
  options?: { respectTrackNumbers?: boolean },
): string[] {
  const respectTrackNumbers = options?.respectTrackNumbers ?? true;
  const order = existingIds.slice();

  if (!respectTrackNumbers) {
    for (const item of incoming) {
      order.push(item.id);
    }
    return order;
  }

  const withTrack: Array<{ item: TrackedChapterSlot; originalIdx: number }> = [];
  const withoutTrack: TrackedChapterSlot[] = [];

  incoming.forEach((item, originalIdx) => {
    if (
      typeof item.trackNumber === 'number' &&
      Number.isFinite(item.trackNumber) &&
      item.trackNumber >= 1
    ) {
      withTrack.push({ item, originalIdx });
    } else {
      withoutTrack.push(item);
    }
  });

  // Insert tracked chapters in ascending track order (stable on ties) so e.g.
  // inserting #2 and #4 into [Ch1, Ch3, Ch5] yields [Ch1, #2, Ch3, #4, Ch5].
  withTrack.sort((a, b) => {
    const diff = (a.item.trackNumber ?? 0) - (b.item.trackNumber ?? 0);
    return diff !== 0 ? diff : a.originalIdx - b.originalIdx;
  });

  for (const { item } of withTrack) {
    const targetIdx = Math.max(
      0,
      Math.min(order.length, Math.floor(item.trackNumber! - 1)),
    );
    order.splice(targetIdx, 0, item.id);
  }

  for (const item of withoutTrack) {
    order.push(item.id);
  }

  return order;
}
