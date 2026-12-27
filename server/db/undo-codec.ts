import { createHash } from 'node:crypto';
import { constants, gunzipSync, gzipSync, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

const GZIP_PREFIX = 'gz:';
const COMPRESS_MIN_BYTES = 2048;

// Checkpoints live inside JSON, so their payload and older stacks remain strings.
export function isCompressedUndoModel(raw: unknown): boolean {
  return raw instanceof Uint8Array || (typeof raw === 'string' && raw.startsWith(GZIP_PREFIX));
}

export function encodeUndoModel(json: string): string {
  if (json.length < COMPRESS_MIN_BYTES || json.startsWith(GZIP_PREFIX)) return json;
  const compressed = gzipSync(Buffer.from(json, 'utf8'), { level: 6 });
  const encoded = `${GZIP_PREFIX}${compressed.toString('base64')}`;
  return encoded.length < json.length ? encoded : json;
}

export const UNDO_BLOCK_SIZE = 4;
const FULL = 0;
const RELATIVE = 1;
const MIN_DICTIONARY_BYTES = 32 * 1024;
const params = {
  [constants.ZSTD_c_compressionLevel]: 3,
  [constants.ZSTD_c_checksumFlag]: 1,
};

function pack(bytes: Uint8Array, dictionary?: Uint8Array) {
  const encoded = zstdCompressSync(bytes, { params, dictionary });
  return Buffer.concat([Buffer.from([dictionary ? RELATIVE : FULL]), encoded]);
}

// Only work history uses binary frames. The newest is self-contained. An older
// frame can borrow the exact uncompressed bytes of its immediate successor,
// never across a block boundary. Evicting the oldest leaves all survivors valid.
export function encodeWorkHistory(json: string) {
  if (json.length < COMPRESS_MIN_BYTES) return { encoded: json };
  const bytes = Buffer.from(json);
  return { encoded: pack(bytes), bytes: bytes.length >= MIN_DICTIONARY_BYTES ? bytes : undefined };
}

function readLegacyGzip(raw: unknown) {
  if (typeof raw !== 'string' || !raw.startsWith(GZIP_PREFIX)) return;
  try {
    return gunzipSync(Buffer.from(raw.slice(GZIP_PREFIX.length), 'base64'));
  } catch {
    return;
  }
}

export function migrateWorkFrame(seq: number, previous: string, newer?: UndoFrame) {
  const bytes = readLegacyGzip(previous);
  if (!bytes) return;
  const size = Buffer.byteLength(previous);
  const encoded = compressAgainstNewer(seq, bytes, size, newer?.bytes) ?? pack(bytes);
  if (encoded.length >= size) return;
  const frame = new UndoFrame(encoded, newer);
  if (!frame.bytes.equals(bytes)) throw new Error('UNDO_MIGRATION_MISMATCH');
  return frame;
}

export function compressAgainstNewer(
  seq: number,
  bytes: Uint8Array,
  originalSize: number,
  newer?: Uint8Array
) {
  if (
    seq % UNDO_BLOCK_SIZE === 0 ||
    !newer ||
    newer.length < MIN_DICTIONARY_BYTES ||
    bytes.length < MIN_DICTIONARY_BYTES
  )
    return;
  const relative = pack(bytes, newer);
  // Keep independent recovery points for unrelated revisions.
  if (relative.length < originalSize * 0.8) return relative;
}

export class UndoFrame {
  readonly encoded: Uint8Array;
  private readonly newer?: UndoFrame;
  private decoded?: Buffer;
  private hash?: string;

  constructor(encoded: Uint8Array, newer?: UndoFrame) {
    this.encoded = encoded;
    if (encoded[0] === RELATIVE) this.newer = newer;
    else if (encoded[0] !== FULL) throw new Error('UNKNOWN_UNDO_FORMAT');
  }

  get relative() {
    return this.encoded[0] === RELATIVE;
  }

  // A warm reference scan needs only the identity, not a full decompression.
  get key(): string {
    return (this.hash ??= createHash('sha256')
      .update(this.newer?.key ?? '')
      .update(this.encoded)
      .digest('hex'));
  }

  get bytes(): Buffer {
    if (this.relative && !this.newer) throw new Error('MISSING_UNDO_DICTIONARY');
    return (this.decoded ??= zstdDecompressSync(this.encoded.subarray(1), {
      dictionary: this.newer?.bytes,
    }));
  }

  standalone() {
    return pack(this.bytes);
  }
}

export function decodeUndoModel(raw: unknown): string | null {
  if (raw instanceof UndoFrame) return raw.bytes.toString('utf8');
  if (raw instanceof Uint8Array) return new UndoFrame(raw).bytes.toString('utf8');
  if (typeof raw !== 'string') return null;
  if (!raw.startsWith(GZIP_PREFIX)) return raw;
  return readLegacyGzip(raw)?.toString('utf8') ?? null;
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
