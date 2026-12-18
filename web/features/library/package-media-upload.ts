import { libraryEndpoints } from '#contracts';
import {
  MAX_PACKAGE_AUDIO_BYTES,
  MAX_PACKAGE_FONT_BYTES,
  PACKAGE_AUDIO_MIMES,
  PACKAGE_FONT_MIMES,
  type PackageAudioMime,
  type PackageFontMime,
} from '../../../core/package-media.js';
import { apiBinary, callEndpoint } from '../../lib/api.js';
import { UiError } from '../../lib/ui-error.js';

function inferFontMime(file: File): PackageFontMime | null {
  const lowerType = file.type.trim().toLowerCase();
  if ((PACKAGE_FONT_MIMES as readonly string[]).includes(lowerType)) {
    return lowerType as PackageFontMime;
  }
  if (lowerType === 'application/font-woff2') return 'font/woff2';
  if (lowerType === 'application/font-woff' || lowerType === 'application/x-font-woff')
    return 'font/woff';
  if (lowerType === 'application/x-font-ttf' || lowerType === 'application/x-font-truetype')
    return 'font/ttf';
  if (lowerType === 'application/x-font-opentype') return 'font/otf';

  const ext = file.name.split('.').pop()?.trim().toLowerCase() ?? '';
  switch (ext) {
    case 'woff2':
      return 'font/woff2';
    case 'woff':
      return 'font/woff';
    case 'ttf':
      return 'font/ttf';
    case 'otf':
      return 'font/otf';
    default:
      return null;
  }
}

function inferAudioMime(file: File): PackageAudioMime | null {
  const lowerType = file.type.trim().toLowerCase();
  if ((PACKAGE_AUDIO_MIMES as readonly string[]).includes(lowerType)) {
    return lowerType as PackageAudioMime;
  }
  if (lowerType === 'audio/mp3' || lowerType === 'audio/x-mp3') return 'audio/mpeg';
  if (lowerType === 'audio/x-wav' || lowerType === 'audio/wave') return 'audio/wav';
  if (lowerType === 'audio/x-m4a' || lowerType === 'audio/m4a') return 'audio/mp4';
  if (lowerType === 'audio/x-flac') return 'audio/flac';
  if (lowerType === 'audio/x-aac') return 'audio/aac';

  const ext = file.name.split('.').pop()?.trim().toLowerCase() ?? '';
  switch (ext) {
    case 'mp3':
      return 'audio/mpeg';
    case 'ogg':
    case 'oga':
    case 'opus':
      return 'audio/ogg';
    case 'wav':
      return 'audio/wav';
    case 'webm':
      return 'audio/webm';
    case 'm4a':
    case 'mp4':
      return 'audio/mp4';
    case 'aac':
      return 'audio/aac';
    case 'flac':
      return 'audio/flac';
    default:
      return null;
  }
}

export function slugifyMediaId(rawName: string, fallbackPrefix: string): string {
  const base = rawName.replace(/\.[^.]+$/u, '').trim();
  const ascii = base
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .toLowerCase();
  if (ascii && /^[a-z0-9]/u.test(ascii)) {
    return ascii.slice(0, 64);
  }
  const rand = Math.random().toString(36).slice(2, 7);
  return `${fallbackPrefix}-${rand}`;
}

export async function uploadPackageFontFile(
  file: File,
  signal: AbortSignal
): Promise<{
  hash: string;
  mime: PackageFontMime;
  byteLength: number;
  url: string;
  suggestedTitle: string;
  suggestedId: string;
}> {
  const mime = inferFontMime(file);
  if (!mime || file.size === 0 || file.size > MAX_PACKAGE_FONT_BYTES) {
    throw new UiError('32MiB 이하 WOFF2, WOFF, TTF 또는 OTF 폰트 파일이 필요해요.');
  }
  signal.throwIfAborted();
  const staged = await apiBinary<{ uploadId: string }>('/uploads', file, signal);
  signal.throwIfAborted();
  const uploaded = await callEndpoint(
    libraryEndpoints.uploadPackageMedia,
    { kind: 'font', mime, uploadId: staged.uploadId },
    signal
  );
  const suggestedTitle =
    file.name
      .replace(/\.[^.]+$/u, '')
      .trim()
      .slice(0, 120) || '커스텀 폰트';
  return {
    hash: uploaded.hash,
    mime: uploaded.mime as PackageFontMime,
    byteLength: uploaded.byteLength,
    url: uploaded.url,
    suggestedTitle,
    suggestedId: slugifyMediaId(file.name, 'font'),
  };
}

export async function uploadPackageAudioFile(
  file: File,
  signal: AbortSignal
): Promise<{
  hash: string;
  mime: PackageAudioMime;
  byteLength: number;
  url: string;
  suggestedTitle: string;
  suggestedId: string;
}> {
  const mime = inferAudioMime(file);
  if (!mime || file.size === 0 || file.size > MAX_PACKAGE_AUDIO_BYTES) {
    throw new UiError('48MiB 이하 MP3, OGG, WAV, WebM, M4A, AAC 또는 FLAC 오디오 파일이 필요해요.');
  }
  signal.throwIfAborted();
  const staged = await apiBinary<{ uploadId: string }>('/uploads', file, signal);
  signal.throwIfAborted();
  const uploaded = await callEndpoint(
    libraryEndpoints.uploadPackageMedia,
    { kind: 'audio', mime, uploadId: staged.uploadId },
    signal
  );
  const suggestedTitle =
    file.name
      .replace(/\.[^.]+$/u, '')
      .trim()
      .slice(0, 120) || '오디오 트랙';
  return {
    hash: uploaded.hash,
    mime: uploaded.mime as PackageAudioMime,
    byteLength: uploaded.byteLength,
    url: uploaded.url,
    suggestedTitle,
    suggestedId: slugifyMediaId(file.name, 'track'),
  };
}
