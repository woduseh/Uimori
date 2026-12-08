import { gunzipSync, gzipSync } from 'node:zlib';

const GZIP_PREFIX = 'gz:';
const COMPRESS_MIN_BYTES = 2048;

export function isCompressedUndoModel(raw: unknown): boolean {
  return typeof raw === 'string' && raw.startsWith(GZIP_PREFIX);
}

export function encodeUndoModel(json: string): string {
  if (json.length < COMPRESS_MIN_BYTES || json.startsWith(GZIP_PREFIX)) return json;
  const compressed = gzipSync(Buffer.from(json, 'utf8'), { level: 6 });
  const encoded = `${GZIP_PREFIX}${compressed.toString('base64')}`;
  return encoded.length < json.length ? encoded : json;
}

export function decodeUndoModel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (!raw.startsWith(GZIP_PREFIX)) return raw;
  try {
    return gunzipSync(Buffer.from(raw.slice(GZIP_PREFIX.length), 'base64')).toString('utf8');
  } catch {
    return null;
  }
}

export function parseUndoModel(raw: unknown): unknown {
  const decoded = decodeUndoModel(raw);
  if (decoded === null) return null;
  try {
    return JSON.parse(decoded) as unknown;
  } catch {
    return null;
  }
}
