import { describe, expect, it } from 'vitest';
import { blobToArrayBuffer } from '../../utils/blob';
import {
  buildInsertedChapterOrder,
  createCachedRangeByteSliceSource,
  extractAudioMetadataFromBlob,
  extractAudioMetadataFromSource,
  isGenericRecorderTitle,
  parseLeadingTrackAndTitle,
  resolveImportedChapterMetadata,
} from '../audioMetadata';

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function encodeAscii(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i += 1) {
    out[i] = str.charCodeAt(i) & 0xff;
  }
  return out;
}

function makeMp4Box(type: string, payload: Uint8Array): Uint8Array {
  const buf = new Uint8Array(8 + payload.length);
  const view = new DataView(buf.buffer);
  view.setUint32(0, buf.length, false);
  buf.set(encodeAscii(type), 4);
  buf.set(payload, 8);
  return buf;
}

function makeMp4DataAtom(text: string): Uint8Array {
  const textBytes = new TextEncoder().encode(text);
  const payload = new Uint8Array(8 + textBytes.length);
  const view = new DataView(payload.buffer);
  view.setUint32(0, 1, false); // UTF-8
  view.setUint32(4, 0, false); // locale
  payload.set(textBytes, 8);
  return makeMp4Box('data', payload);
}

function makeMp4TrackDataAtom(trackNum: number, totalTracks = 10): Uint8Array {
  const payload = new Uint8Array(16);
  const view = new DataView(payload.buffer);
  view.setUint32(0, 0, false); // binary
  view.setUint32(4, 0, false);
  view.setUint16(10, trackNum, false);
  view.setUint16(12, totalTracks, false);
  return makeMp4Box('data', payload);
}

function buildSyntheticM4aWithAndroidTags(tags: {
  title?: string;
  comment?: string;
  description?: string;
  artist?: string;
  trackNumber?: number;
  mdatBytes?: number;
}): Blob {
  const ftyp = makeMp4Box('ftyp', encodeAscii('mp42\x00\x00\x00\x00isommp42'));
  const mdat = makeMp4Box('mdat', new Uint8Array(tags.mdatBytes ?? 4096));

  const ilstEntries: Uint8Array[] = [];
  if (tags.artist) {
    ilstEntries.push(makeMp4Box('\xA9ART', makeMp4DataAtom(tags.artist)));
  }
  if (tags.title) {
    ilstEntries.push(makeMp4Box('\xA9nam', makeMp4DataAtom(tags.title)));
  }
  if (tags.comment) {
    ilstEntries.push(makeMp4Box('\xA9cmt', makeMp4DataAtom(tags.comment)));
  }
  if (tags.description) {
    ilstEntries.push(makeMp4Box('desc', makeMp4DataAtom(tags.description)));
  }
  if (tags.trackNumber) {
    ilstEntries.push(
      makeMp4Box('trkn', makeMp4TrackDataAtom(tags.trackNumber)),
    );
  }

  const hdlr = makeMp4Box('hdlr', new Uint8Array(26));
  const ilst = makeMp4Box('ilst', concatBytes(ilstEntries));
  // FullBox `meta` (4 zero bytes version/flags + children)
  const meta = makeMp4Box(
    'meta',
    concatBytes([new Uint8Array(4), hdlr, ilst]),
  );
  const udta = makeMp4Box('udta', meta);
  const mvhd = makeMp4Box('mvhd', new Uint8Array(100));
  const trak = makeMp4Box('trak', new Uint8Array(512));
  const moov = makeMp4Box('moov', concatBytes([mvhd, trak, udta]));

  const bytes = concatBytes([ftyp, mdat, moov]);
  return new Blob([bytes.buffer as ArrayBuffer], { type: 'audio/mp4' });
}

function buildSyntheticWavWithListInfo(info: Record<string, string>): Blob {
  const subChunks: Uint8Array[] = [encodeAscii('INFO')];
  for (const [id, value] of Object.entries(info)) {
    const valBytes = new TextEncoder().encode(`${value}\0`);
    const pad = valBytes.length % 2;
    const chunk = new Uint8Array(8 + valBytes.length + pad);
    const view = new DataView(chunk.buffer);
    chunk.set(encodeAscii(id), 0);
    view.setUint32(4, valBytes.length, true);
    chunk.set(valBytes, 8);
    subChunks.push(chunk);
  }
  const listBody = concatBytes(subChunks);
  const listChunk = new Uint8Array(8 + listBody.length);
  const listView = new DataView(listChunk.buffer);
  listChunk.set(encodeAscii('LIST'), 0);
  listView.setUint32(4, listBody.length, true);
  listChunk.set(listBody, 8);

  // Minimal valid fmt + data + trailing LIST INFO
  const fmt = new Uint8Array(24);
  const fmtView = new DataView(fmt.buffer);
  fmt.set(encodeAscii('fmt '), 0);
  fmtView.setUint32(4, 16, true);
  fmtView.setUint16(8, 1, true);
  fmtView.setUint16(10, 1, true);
  fmtView.setUint32(12, 16000, true);
  fmtView.setUint32(16, 32000, true);
  fmtView.setUint16(20, 2, true);
  fmtView.setUint16(22, 16, true);

  const data = new Uint8Array(8 + 640);
  const dataView = new DataView(data.buffer);
  data.set(encodeAscii('data'), 0);
  dataView.setUint32(4, 640, true);

  const body = concatBytes([encodeAscii('WAVE'), fmt, data, listChunk]);
  const riff = new Uint8Array(8 + body.length);
  const riffView = new DataView(riff.buffer);
  riff.set(encodeAscii('RIFF'), 0);
  riffView.setUint32(4, body.length, true);
  riff.set(body, 8);

  return new Blob([riff.buffer as ArrayBuffer], { type: 'audio/wav' });
}

function buildSyntheticMp3WithId3v23(tags: {
  title?: string;
  comment?: string;
  artist?: string;
  track?: string;
}): Blob {
  const frames: Uint8Array[] = [];
  const pushTextFrame = (id: string, value: string) => {
    const valBytes = new TextEncoder().encode(value);
    const payload = new Uint8Array(1 + valBytes.length);
    payload[0] = 3; // UTF-8
    payload.set(valBytes, 1);
    const frame = new Uint8Array(10 + payload.length);
    const view = new DataView(frame.buffer);
    frame.set(encodeAscii(id), 0);
    view.setUint32(4, payload.length, false);
    frame.set(payload, 10);
    frames.push(frame);
  };
  if (tags.title) pushTextFrame('TIT2', tags.title);
  if (tags.artist) pushTextFrame('TPE1', tags.artist);
  if (tags.track) pushTextFrame('TRCK', tags.track);
  if (tags.comment) {
    const valBytes = new TextEncoder().encode(tags.comment);
    const payload = new Uint8Array(5 + valBytes.length);
    payload[0] = 3; // UTF-8
    payload.set(encodeAscii('ron'), 1);
    payload[4] = 0; // empty short desc
    payload.set(valBytes, 5);
    const frame = new Uint8Array(10 + payload.length);
    const view = new DataView(frame.buffer);
    frame.set(encodeAscii('COMM'), 0);
    view.setUint32(4, payload.length, false);
    frame.set(payload, 10);
    frames.push(frame);
  }

  const body = concatBytes(frames);
  const hdr = new Uint8Array(10);
  hdr.set(encodeAscii('ID3'), 0);
  hdr[3] = 3; // v2.3
  hdr[4] = 0;
  hdr[5] = 0;
  const sz = body.length;
  hdr[6] = (sz >> 21) & 0x7f;
  hdr[7] = (sz >> 14) & 0x7f;
  hdr[8] = (sz >> 7) & 0x7f;
  hdr[9] = sz & 0x7f;

  const bytes = concatBytes([hdr, body, new Uint8Array(128)]);
  return new Blob([bytes.buffer as ArrayBuffer], { type: 'audio/mpeg' });
}

describe('audioMetadata container parser & smart chapter resolution', () => {
  it('reads Android MP4/M4A moov-at-end ©cmt, ©nam, and ©ART tags without reading mdat', async () => {
    const blob = buildSyntheticM4aWithAndroidTags({
      title: '2026-11-15 15.16.03',
      comment: '1. cititoarea',
      artist: 'Bogdan',
      mdatBytes: 256 * 1024,
    });

    const meta = await extractAudioMetadataFromBlob(blob, 'm4a');
    expect(meta.title).toBe('2026-11-15 15.16.03');
    expect(meta.comment).toBe('1. cititoarea');
    expect(meta.artist).toBe('Bogdan');
    expect(meta.rawDescription).toBe('1. cititoarea');

    const resolved = resolveImportedChapterMetadata(
      '2026-11-15 15.16.03.m4a',
      '2026-11-15 15.16.03',
      meta,
      0,
    );
    expect(resolved.suggestedName).toBe('Cititoarea');
    expect(resolved.trackNumber).toBe(1);
    expect(resolved.suggestedNarrator).toBe('Bogdan');
    expect(resolved.titleSource).toBe('embedded_description');
    expect(resolved.suggestedNotes).toBe('');
  });

  it('preserves meaningful embedded MP4 title + separate description as notes and reads trkn', async () => {
    const blob = buildSyntheticM4aWithAndroidTags({
      title: 'Capitolul 4 — Lavender',
      description: 'Înregistrat seara cu microfon extern',
      artist: 'Claudia',
      trackNumber: 4,
    });

    const meta = await extractAudioMetadataFromBlob(blob, 'm4a');
    const resolved = resolveImportedChapterMetadata(
      'REC_0004.m4a',
      'REC 0004',
      meta,
      0,
    );
    expect(resolved.suggestedName).toBe('Capitolul 4 — Lavender');
    expect(resolved.suggestedNotes).toBe('Înregistrat seara cu microfon extern');
    expect(resolved.suggestedNarrator).toBe('Claudia');
    expect(resolved.trackNumber).toBe(4);
    expect(resolved.titleSource).toBe('embedded_title');
  });

  it('reads WAV LIST INFO metadata (INAM, ICMT, IART) even after data chunk', async () => {
    const blob = buildSyntheticWavWithListInfo({
      INAM: '2026-11-15 15.16.03',
      ICMT: '2. domnul wormwood\nCitit cu voce tare',
      IART: 'Bogdan',
    });

    const meta = await extractAudioMetadataFromBlob(blob, 'wav');
    expect(meta.title).toBe('2026-11-15 15.16.03');
    expect(meta.comment).toBe('2. domnul wormwood\nCitit cu voce tare');
    expect(meta.artist).toBe('Bogdan');

    const resolved = resolveImportedChapterMetadata(
      '2026-11-15 15.16.03.wav',
      '2026-11-15 15.16.03',
      meta,
      0,
    );
    expect(resolved.suggestedName).toBe('Domnul wormwood');
    expect(resolved.suggestedNotes).toBe('Citit cu voce tare');
    expect(resolved.trackNumber).toBe(2);
    expect(resolved.suggestedNarrator).toBe('Bogdan');
    expect(resolved.titleSource).toBe('embedded_description');
  });

  it('reads MP3 ID3v2.3 UTF-8 TIT2, COMM, TPE1, and TRCK frames', async () => {
    const blob = buildSyntheticMp3WithId3v23({
      title: 'Voice 003',
      comment: '3. pălăria și lipiciul',
      artist: 'Bogdan',
      track: '3/12',
    });

    const meta = await extractAudioMetadataFromBlob(blob, 'mp3');
    expect(meta.title).toBe('Voice 003');
    expect(meta.comment).toBe('3. pălăria și lipiciul');
    expect(meta.artist).toBe('Bogdan');
    expect(meta.trackNumber).toBe(3);

    const resolved = resolveImportedChapterMetadata(
      'Voice_003.mp3',
      'Voice 003',
      meta,
      0,
    );
    expect(resolved.suggestedName).toBe('Pălăria și lipiciul');
    expect(resolved.trackNumber).toBe(3);
    expect(resolved.suggestedNarrator).toBe('Bogdan');
    expect(resolved.titleSource).toBe('embedded_description');
  });

  it('identifies generic auto-generated recorder timestamps and preserves real titles', () => {
    expect(isGenericRecorderTitle('2026-11-15 15.16.03')).toBe(true);
    expect(isGenericRecorderTitle('20261115_151603')).toBe(true);
    expect(isGenericRecorderTitle('Recording 4')).toBe(true);
    expect(isGenericRecorderTitle('Voice 001')).toBe(true);
    expect(isGenericRecorderTitle('AUD-20261115-WA0002')).toBe(true);
    expect(isGenericRecorderTitle('Chapter 1')).toBe(true);

    expect(isGenericRecorderTitle('1. cititoarea')).toBe(false);
    expect(isGenericRecorderTitle('Povestea domnișoarei Honey')).toBe(false);
    expect(isGenericRecorderTitle('Chapter 1 — The Reader')).toBe(false);

    expect(parseLeadingTrackAndTitle('1. cititoarea')).toEqual({
      trackNumber: 1,
      cleanTitle: 'Cititoarea',
    });
    expect(parseLeadingTrackAndTitle('04 - Lavender')).toEqual({
      trackNumber: 4,
      cleanTitle: 'Lavender',
    });
  });

  it('inserts imported chapters with embedded track numbers into their natural 1-based book slots', () => {
    // Inserting "2. domnul wormud..." into a 5-chapter book puts it at index 1 (2nd chapter)
    expect(
      buildInsertedChapterOrder(
        ['ch1', 'bruce', 'lavender', 'exam', 'honey'],
        [{ id: 'wormud', trackNumber: 2 }],
      ),
    ).toEqual(['ch1', 'wormud', 'bruce', 'lavender', 'exam', 'honey']);

    // Multi-chapter out-of-order import inserts #2 then #4 into exact slots, appending untagged
    expect(
      buildInsertedChapterOrder(
        ['ch1', 'ch3', 'ch5'],
        [
          { id: 'bonus' },
          { id: 'new4', trackNumber: 4 },
          { id: 'new2', trackNumber: 2 },
        ],
      ),
    ).toEqual(['ch1', 'new2', 'ch3', 'new4', 'ch5', 'bonus']);

    // High track numbers clamp safely to end without sparse gaps
    expect(
      buildInsertedChapterOrder(['ch1', 'ch2'], [{ id: 'ch9', trackNumber: 9 }]),
    ).toEqual(['ch1', 'ch2', 'ch9']);

    // Manual order override appends in chosen order
    expect(
      buildInsertedChapterOrder(
        ['ch1', 'ch2', 'ch3'],
        [{ id: 'wormud', trackNumber: 2 }],
        { respectTrackNumbers: false },
      ),
    ).toEqual(['ch1', 'ch2', 'ch3', 'wormud']);
  });

  it('parses a large moov-at-end M4A via createCachedRangeByteSliceSource in <= 2 Range requests without reading mdat', async () => {
    const m4aBlob = buildSyntheticM4aWithAndroidTags({
      title: '2026-11-15 21.34.10',
      comment: '3. pălăria și lipiciul',
      artist: 'Bogdan',
      mdatBytes: 2 * 1024 * 1024,
    });
    const fullBytes = new Uint8Array(await blobToArrayBuffer(m4aBlob));
    const fetchedRanges: Array<{ start: number; end: number; length: number }> =
      [];

    const source = createCachedRangeByteSliceSource(
      fullBytes.byteLength,
      async (start, endInclusive) => {
        const slice = fullBytes.slice(start, endInclusive + 1);
        fetchedRanges.push({
          start,
          end: endInclusive,
          length: slice.byteLength,
        });
        return slice.buffer;
      },
    );

    const meta = await extractAudioMetadataFromSource(source, 'm4a');
    expect(meta.comment).toBe('3. pălăria și lipiciul');
    expect(meta.artist).toBe('Bogdan');
    expect(meta.title).toBe('2026-11-15 21.34.10');

    const resolved = resolveImportedChapterMetadata(
      '2026-11-15 21.34.10.m4a',
      '2026-11-15 21.34.10',
      meta,
      12,
    );
    expect(resolved.suggestedName).toBe('Pălăria și lipiciul');
    expect(resolved.trackNumber).toBe(3);
    expect(resolved.suggestedNarrator).toBe('Bogdan');
    expect(resolved.titleSource).toBe('embedded_description');

    // Only 2 tiny Range requests (head + tail moov), skipping > 95% of the 2 MB mdat!
    expect(fetchedRanges.length).toBeLessThanOrEqual(2);
    const totalBytesFetched = fetchedRanges.reduce((a, r) => a + r.length, 0);
    expect(totalBytesFetched).toBeLessThan(128 * 1024);
  });
});
