import { decodeRPack } from '../../../third_party/risuai/cad8595a/rpack.js';
export { decodeRPack };

const encodeMap = Buffer.alloc(256);
for (const [encoded, decoded] of decodeRPack(
  Buffer.from(Array.from({ length: 256 }, (_, i) => i))
).entries())
  encodeMap[decoded] = encoded;
const RPACK_ASYNC_CHUNK_BYTES = 256 * 1024;

export function encodeRPack(bytes: Uint8Array): Buffer {
  const encoded = Buffer.alloc(bytes.length);
  for (let index = 0; index < bytes.length; index++) encoded[index] = encodeMap[bytes[index]];
  return encoded;
}

export async function encodeRPackAsync(
  bytes: Uint8Array,
  chunkSize = RPACK_ASYNC_CHUNK_BYTES
): Promise<Buffer> {
  const encoded = Buffer.alloc(bytes.length);
  for (let start = 0; start < bytes.length; start += chunkSize) {
    const end = Math.min(start + chunkSize, bytes.length);
    for (let index = start; index < end; index++) encoded[index] = encodeMap[bytes[index]];
    if (end < bytes.length) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return encoded;
}
