/**
 * Single canonical source of truth for StoryTape audio extension <-> MIME type
 * normalization across Playback, Audio Importer, Google Drive Sync, and Yoto Upload.
 */

import type { AudioExtension } from '../types/models';

export const CANONICAL_EXTENSION_MIME_MAP: Record<AudioExtension, string> = {
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  webm: 'audio/webm;codecs=opus',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  aac: 'audio/aac',
};

export const CANONICAL_UPLOAD_EXTENSION_MIME_MAP: Record<AudioExtension, string> = {
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  webm: 'audio/webm',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  aac: 'audio/aac',
};

export const CANONICAL_MIME_ALIASES: Record<string, string> = {
  'audio/x-m4a': 'audio/mp4',
  'audio/m4a': 'audio/mp4',
  'video/mp4': 'audio/mp4',
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/mp3': 'audio/mpeg',
  'audio/x-mpeg': 'audio/mpeg',
  'audio/x-flac': 'audio/flac',
  'audio/x-aac': 'audio/aac',
  'audio/opus': 'audio/ogg',
  'video/webm': 'audio/webm',
};

export function isUsableAudioMime(mime?: string | null): mime is string {
  if (!mime) return false;
  const trimmed = mime.trim().toLowerCase();
  return trimmed.length > 0 && trimmed !== 'application/octet-stream';
}

/**
 * Canonicalizes non-standard MIME aliases (e.g. `audio/x-m4a` -> `audio/mp4`,
 * `audio/x-wav` -> `audio/wav`, `audio/mp3` -> `audio/mpeg`), preserving codec
 * parameters when present unless `stripParams` is true.
 */
export function canonicalizeAudioMime(
  mime: string,
  options?: { stripParams?: boolean },
): string {
  const trimmed = mime.trim();
  const base = trimmed.split(';')[0].trim().toLowerCase();
  if (base in CANONICAL_MIME_ALIASES) {
    return CANONICAL_MIME_ALIASES[base];
  }
  return options?.stripParams ? base : trimmed;
}

/**
 * Resolves a clean upload/API Content-Type (without `;codecs=...` parameters)
 * for any StoryTape audio recording or file extension.
 */
export function resolveCanonicalUploadContentType(
  mimeType: string | undefined | null,
  extension: string,
): string {
  if (isUsableAudioMime(mimeType)) {
    return canonicalizeAudioMime(mimeType, { stripParams: true });
  }
  const ext = extension.trim().toLowerCase() as AudioExtension;
  return CANONICAL_UPLOAD_EXTENSION_MIME_MAP[ext] ?? 'audio/mp4';
}
