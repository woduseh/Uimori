import { randomUUID } from 'node:crypto';
import { gunzipSync, inflateSync } from 'node:zlib';
import type { IllustrationCharacterProfile } from '../../core/illustration.js';
import type { IllustrationCharacterGender } from '../../core/illustration-profiles.js';
import {
  emptyIllustrationPreset,
  type IllustrationPresetDefinition,
} from '../../core/illustration-presets.js';
import {
  NOVELAI_NOISE_SCHEDULES,
  NOVELAI_SAMPLERS,
  NOVELAI_UC_PRESETS,
  type NovelAINoiseSchedule,
  type NovelAIPresetRenderOverrides,
  type NovelAISampler,
  type NovelAIUcPreset,
} from '../../core/novelai-settings.js';

type SharpModule = typeof import('sharp')['default'];
let sharpModulePromise: Promise<SharpModule> | undefined;
function loadSharp(): Promise<SharpModule> {
  return (sharpModulePromise ??= import('sharp').then((module) => module.default));
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const STEALTH_PNGCOMP_MAGIC = Buffer.from('stealth_pngcomp', 'ascii');
const STEALTH_PNGINFO_MAGIC = Buffer.from('stealth_pnginfo', 'ascii');
const MAX_DECOMPRESSED_META_BYTES = 8 * 1024 * 1024;
const MAX_METADATA_PIXELS = 64 * 1024 * 1024;

export type ImageMetadataSourceKind =
  | 'png_chunks'
  | 'exif_user_comment'
  | 'stealth_pngcomp'
  | 'stealth_pnginfo'
  | 'none';

export type ImageMetadataGenerator = 'novelai' | 'comfyui' | 'a1111';

export type ImageMetadataCharacter = {
  prompt: string;
  negativePrompt: string;
  position?: { x: number; y: number };
};

export type ImageMetadataReport = {
  format: 'png' | 'jpeg' | 'webp' | 'unknown';
  width?: number;
  height?: number;
  sourceKind: ImageMetadataSourceKind;
  generator?: ImageMetadataGenerator;
  software?: string;
  modelSource?: string;
  inferredModel?: string;
  prompt?: string;
  negativePrompt?: string;
  characters: ImageMetadataCharacter[];
  artistTags: string[];
  styleTags: string[];
  seed?: number;
  steps?: number;
  scale?: number;
  cfgRescale?: number;
  sampler?: string;
  noiseSchedule?: string;
  qualityToggle?: boolean;
  ucPreset?: number;
  varietyPlus?: boolean;
  rawKeys: string[];
};

const PROMPT_KEY_SET = new Set(['comment', 'description', 'prompt', 'parameters', 'usercomment']);

function detectFormat(bytes: Buffer): ImageMetadataReport['format'] {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return 'png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return 'jpeg';
  if (
    bytes.length >= 12 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  )
    return 'webp';
  return 'unknown';
}

function hasPromptFields(fields: Map<string, string>): boolean {
  for (const key of fields.keys()) {
    if (PROMPT_KEY_SET.has(key.toLowerCase())) return true;
  }
  return false;
}

function safeInflateZlib(data: Buffer): Buffer | null {
  try {
    return inflateSync(data, { maxOutputLength: MAX_DECOMPRESSED_META_BYTES });
  } catch {
    return null;
  }
}

function safeGunzip(data: Buffer): Buffer | null {
  try {
    return gunzipSync(data, { maxOutputLength: MAX_DECOMPRESSED_META_BYTES });
  } catch {
    return null;
  }
}

function decodeUtf8OrLatin1(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return bytes.toString('latin1');
  }
}

type PngChunk = { type: string; data: Buffer };

function iterPngChunks(bytes: Buffer): PngChunk[] {
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return [];
  const chunks: PngChunk[] = [];
  let pos = 8;
  while (pos + 12 <= bytes.length) {
    const len = bytes.readUInt32BE(pos);
    const type = bytes.toString('ascii', pos + 4, pos + 8);
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.length) break;
    chunks.push({ type, data: bytes.subarray(dataStart, dataEnd) });
    pos = dataEnd + 4;
    if (type === 'IEND') break;
  }
  return chunks;
}

function parsePngTextChunks(bytes: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  for (const chunk of iterPngChunks(bytes)) {
    if (chunk.type === 'tEXt') {
      const nul = chunk.data.indexOf(0);
      if (nul > 0) {
        const key = chunk.data.subarray(0, nul).toString('latin1').trim();
        if (key) {
          out.set(key, decodeUtf8OrLatin1(chunk.data.subarray(nul + 1)));
        }
      }
    } else if (chunk.type === 'zTXt') {
      const nul = chunk.data.indexOf(0);
      if (nul > 0 && nul + 2 <= chunk.data.length && chunk.data[nul + 1] === 0) {
        const key = chunk.data.subarray(0, nul).toString('latin1').trim();
        if (key) {
          const inflated = safeInflateZlib(chunk.data.subarray(nul + 2));
          if (inflated) out.set(key, decodeUtf8OrLatin1(inflated));
        }
      }
    } else if (chunk.type === 'iTXt') {
      const nul = chunk.data.indexOf(0);
      if (nul > 0 && nul + 3 <= chunk.data.length) {
        const key = chunk.data.subarray(0, nul).toString('utf8').trim();
        const compressed = chunk.data[nul + 1] === 1;
        const method = chunk.data[nul + 2];
        let cursor = nul + 3;
        const langEnd = chunk.data.indexOf(0, cursor);
        if (langEnd < 0) continue;
        cursor = langEnd + 1;
        const tkeyEnd = chunk.data.indexOf(0, cursor);
        if (tkeyEnd < 0) continue;
        cursor = tkeyEnd + 1;
        const payload = chunk.data.subarray(cursor);
        let textBytes: Buffer | null = payload;
        if (compressed) {
          if (method !== 0) continue;
          textBytes = safeInflateZlib(payload);
        }
        if (key && textBytes?.length) {
          out.set(key, textBytes.toString('utf8'));
        }
      }
    }
  }
  return out;
}

function stripExifHeader(slice: Buffer): Buffer {
  const header = Buffer.from([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]);
  return slice.length >= 6 && slice.subarray(0, 6).equals(header) ? slice.subarray(6) : slice;
}

function findExifTiffSlice(bytes: Buffer, format: ImageMetadataReport['format']): Buffer | null {
  if (format === 'png') {
    const chunk = iterPngChunks(bytes).find((c) => c.type === 'eXIf');
    return chunk ? stripExifHeader(chunk.data) : null;
  }
  if (format === 'jpeg') {
    let pos = 2;
    while (pos + 4 <= bytes.length && bytes[pos] === 0xff) {
      const marker = bytes[pos + 1]!;
      if (marker === 0xd9 || marker === 0xda) break;
      const segLen = bytes.readUInt16BE(pos + 2);
      if (segLen < 2 || pos + 2 + segLen > bytes.length) break;
      if (marker === 0xe1) {
        const payload = bytes.subarray(pos + 4, pos + 2 + segLen);
        const stripped = stripExifHeader(payload);
        if (stripped !== payload) return stripped;
      }
      pos += 2 + segLen;
    }
    return null;
  }
  if (format === 'webp') {
    let pos = 12;
    while (pos + 8 <= bytes.length) {
      const fourcc = bytes.toString('ascii', pos, pos + 4);
      const len = bytes.readUInt32LE(pos + 4);
      const dataStart = pos + 8;
      const dataEnd = dataStart + len;
      if (dataEnd > bytes.length) break;
      if (fourcc === 'EXIF') return stripExifHeader(bytes.subarray(dataStart, dataEnd));
      pos = dataEnd + (len % 2);
    }
    return null;
  }
  return null;
}

function readTiffU16(tiff: Buffer, offset: number, le: boolean): number | null {
  if (offset < 0 || offset + 2 > tiff.length) return null;
  return le ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset);
}

function readTiffU32(tiff: Buffer, offset: number, le: boolean): number | null {
  if (offset < 0 || offset + 4 > tiff.length) return null;
  return le ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset);
}

function findIfdTagOffset(
  tiff: Buffer,
  ifdOffset: number,
  targetTag: number,
  le: boolean
): number | null {
  const count = readTiffU16(tiff, ifdOffset, le);
  if (count === null) return null;
  for (let idx = 0; idx < count; idx++) {
    const entry = ifdOffset + 2 + idx * 12;
    if (entry + 12 > tiff.length) break;
    if (readTiffU16(tiff, entry, le) === targetTag) return entry;
  }
  return null;
}

function extractExifUserComment(
  bytes: Buffer,
  format: ImageMetadataReport['format']
): string | null {
  const tiff = findExifTiffSlice(bytes, format);
  if (!tiff || tiff.length < 8) return null;
  const endian = tiff.toString('ascii', 0, 2);
  const le = endian === 'II' ? true : endian === 'MM' ? false : null;
  if (le === null || readTiffU16(tiff, 2, le) !== 42) return null;
  const ifd0 = readTiffU32(tiff, 4, le);
  if (ifd0 === null) return null;

  let entryOffset: number | null = null;
  const exifPtr = findIfdTagOffset(tiff, ifd0, 0x8769, le);
  if (exifPtr !== null) {
    const ptrType = readTiffU16(tiff, exifPtr + 2, le);
    const exifIfd =
      ptrType === 3 ? readTiffU16(tiff, exifPtr + 8, le) : readTiffU32(tiff, exifPtr + 8, le);
    if (exifIfd !== null) entryOffset = findIfdTagOffset(tiff, exifIfd, 0x9286, le);
  }
  if (entryOffset === null) entryOffset = findIfdTagOffset(tiff, ifd0, 0x9286, le);
  if (entryOffset === null) return null;

  const fieldType = readTiffU16(tiff, entryOffset + 2, le);
  const count = readTiffU32(tiff, entryOffset + 4, le);
  if (fieldType === null || count === null) return null;
  const unitSize =
    fieldType === 3 || fieldType === 8
      ? 2
      : fieldType === 4 || fieldType === 9
        ? 4
        : fieldType === 5 || fieldType === 10
          ? 8
          : 1;
  const byteLen = count * unitSize;
  if (byteLen <= 0 || byteLen > MAX_DECOMPRESSED_META_BYTES) return null;

  let data: Buffer;
  if (byteLen <= 4) {
    data = tiff.subarray(entryOffset + 8, entryOffset + 8 + byteLen);
  } else {
    const valOffset = readTiffU32(tiff, entryOffset + 8, le);
    if (valOffset === null || valOffset + byteLen > tiff.length) return null;
    data = tiff.subarray(valOffset, valOffset + byteLen);
  }
  if (!data.length) return null;

  let decoded: string;
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from('UNICODE\0', 'ascii'))) {
    const rest = data.subarray(8);
    const units: number[] = [];
    for (let i = 0; i + 1 < rest.length; i += 2) {
      const code = le ? rest.readUInt16LE(i) : rest.readUInt16BE(i);
      if (code !== 0) units.push(code);
    }
    decoded = String.fromCharCode(...units);
  } else if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from('ASCII\0\0\0', 'ascii'))) {
    decoded = data.subarray(8).toString('utf8');
  } else {
    decoded = data.toString('utf8');
  }
  const trimmed = decoded.replace(/^\0+|\0+$/gu, '').trim();
  return trimmed || null;
}

function parseJsonStringMap(raw: string): Map<string, string> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const out = new Map<string, string>();
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === 'string') out.set(k, v);
    else if (typeof v === 'number' || typeof v === 'boolean') out.set(k, String(v));
    else if (v !== null && v !== undefined) out.set(k, JSON.stringify(v));
  }
  return out.size ? out : null;
}

// NovelAI stealth alpha LSB layout: column-major (x, y) scan, MSB-first per byte,
// 15-byte magic ("stealth_pngcomp" | "stealth_pnginfo"), 4-byte BE bit length, then payload.
function decodeStealthAlpha(
  raw: Buffer,
  width: number,
  height: number
): { kind: 'stealth_pngcomp' | 'stealth_pnginfo'; fields: Map<string, string> } | null {
  const totalPixels = width * height;
  const totalBytes = Math.floor(totalPixels / 8);
  if (totalBytes < 19 || raw.length < totalPixels * 4) return null;

  const readByte = (byteIdx: number): number => {
    let acc = 0;
    const baseBit = byteIdx * 8;
    for (let bit = 0; bit < 8; bit++) {
      const c = baseBit + bit;
      const x = Math.floor(c / height);
      const y = c % height;
      const alpha = raw[(y * width + x) * 4 + 3]!;
      acc = (acc << 1) | (alpha & 1);
    }
    return acc;
  };

  const magic = Buffer.allocUnsafe(15);
  for (let i = 0; i < 15; i++) magic[i] = readByte(i);
  const kind = magic.equals(STEALTH_PNGCOMP_MAGIC)
    ? 'stealth_pngcomp'
    : magic.equals(STEALTH_PNGINFO_MAGIC)
      ? 'stealth_pnginfo'
      : null;
  if (!kind) return null;

  const lenBuf = Buffer.from([readByte(15), readByte(16), readByte(17), readByte(18)]);
  const bitLen = lenBuf.readUInt32BE(0);
  const payloadLen = Math.floor(bitLen / 8);
  if (payloadLen <= 0 || payloadLen > MAX_DECOMPRESSED_META_BYTES || 19 + payloadLen > totalBytes) {
    return null;
  }

  const payload = Buffer.allocUnsafe(payloadLen);
  for (let i = 0; i < payloadLen; i++) payload[i] = readByte(19 + i);

  const textBytes = kind === 'stealth_pngcomp' ? safeGunzip(payload) : payload;
  if (!textBytes) return null;
  const map = parseJsonStringMap(textBytes.toString('utf8'));
  return map ? { kind, fields: map } : null;
}

function lookupCi(fields: Map<string, string>, target: string): string | undefined {
  const lower = target.toLowerCase();
  for (const [k, v] of fields.entries()) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function nonEmptyTrimmed(value?: string): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function parseCommentJson(fields: Map<string, string>): Record<string, unknown> | null {
  for (const key of ['Comment', 'UserComment']) {
    const raw = lookupCi(fields, key);
    if (!raw) continue;
    try {
      const parsed: unknown = JSON.parse(raw.trim());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {}
  }
  return null;
}

function parseV4Characters(comment: Record<string, unknown>): ImageMetadataCharacter[] {
  const posList = (comment.v4_prompt as { caption?: { char_captions?: unknown } } | undefined)
    ?.caption?.char_captions;
  const negList = (
    comment.v4_negative_prompt as { caption?: { char_captions?: unknown } } | undefined
  )?.caption?.char_captions;
  if (!Array.isArray(posList)) return [];
  const out: ImageMetadataCharacter[] = [];
  for (let idx = 0; idx < posList.length; idx++) {
    const item = posList[idx] as Record<string, unknown> | null;
    if (!item || typeof item !== 'object') continue;
    const prompt = typeof item.char_caption === 'string' ? item.char_caption.trim() : '';
    if (!prompt) continue;
    const negItem = Array.isArray(negList)
      ? (negList[idx] as Record<string, unknown> | null)
      : null;
    const negativePrompt =
      negItem && typeof negItem.char_caption === 'string' ? negItem.char_caption.trim() : '';
    let position: { x: number; y: number } | undefined;
    if (Array.isArray(item.centers) && item.centers.length) {
      const pt = item.centers[0] as Record<string, unknown> | null;
      const x = pt && typeof pt.x === 'number' ? pt.x : NaN;
      const y = pt && typeof pt.y === 'number' ? pt.y : NaN;
      if (
        Number.isFinite(x) &&
        Number.isFinite(y) &&
        x >= 0 &&
        x <= 1 &&
        y >= 0 &&
        y <= 1 &&
        !(x === 0 && y === 0)
      ) {
        position = { x, y };
      }
    }
    out.push({ prompt, negativePrompt, ...(position ? { position } : {}) });
  }
  return out;
}

export function inferNovelAIModel(
  source?: string,
  comment?: Record<string, unknown> | null
): string | undefined {
  if (source) {
    const lower = source.toLowerCase();
    if (lower.includes('v5') || lower.includes('diffusion-5') || lower.includes('diffusion 5')) {
      if (lower.includes('curated')) return 'nai-diffusion-5-curated';
      if (lower.includes('medium')) return 'nai-diffusion-5-full-medium';
      return 'nai-diffusion-5-full';
    }
    if (lower.includes('v4.5') || lower.includes('4-5') || lower.includes('4.5')) {
      return lower.includes('curated') ? 'nai-diffusion-4-5-curated' : 'nai-diffusion-4-5-full';
    }
    if (lower.includes('v4') || lower.includes('diffusion-4') || lower.includes('diffusion 4')) {
      return lower.includes('curated') ? 'nai-diffusion-4-curated-preview' : 'nai-diffusion-4-full';
    }
    if (lower.includes('v3') || lower.includes('diffusion-3')) return 'nai-diffusion-3';
  }
  if (comment && comment.v4_prompt !== undefined) {
    return comment.params_version === 4 ? 'nai-diffusion-5-full-medium' : 'nai-diffusion-5-full';
  }
  return undefined;
}

const STYLE_MARKER_TAGS = new Set([
  'low complexity',
  'medium complexity',
  'high complexity',
  'very high complexity',
  'ultra complexity',
  'very aesthetic',
  'aesthetic',
  'masterpiece',
  'best quality',
  'amazing quality',
  'absurdres',
  'highres',
  'newest',
  'no text',
  'anime coloring',
  'refined anime coloring',
  'delicate colored lineart',
  'colored lineart',
  'cel shading',
  'painterly',
  'watercolor (medium)',
  'impasto',
  'oil painting (medium)',
]);

function isStyleMarkerTag(lowerUnweighted: string): boolean {
  if (/^year \d{4}$/u.test(lowerUnweighted)) return true;
  return STYLE_MARKER_TAGS.has(lowerUnweighted);
}

function unwrapEmphasis(seg: string): string {
  const s = seg.trim();
  const open = s.indexOf('::');
  if (open > 0) {
    const prefix = s.slice(0, open).trim();
    if (prefix && !Number.isNaN(Number(prefix))) {
      const rest = s.slice(open + 2).trim();
      return (rest.endsWith('::') ? rest.slice(0, -2) : rest).trim();
    }
  }
  return s.replace(/^[{[\s]+|[}\]\s]+$/gu, '').trim();
}

export function splitMetadataPromptSegments(input: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let emphasisDepth = 0;
  let parenDepth = 0;
  let braceDepth = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === '\\' && i + 1 < input.length) {
      i += 1;
      continue;
    }
    if (ch === ':' && input[i + 1] === ':') {
      const prefix = input.slice(start, i).trimEnd();
      const tailToken = prefix.split(/[\s,|([{]+/u).at(-1) ?? '';
      const looksOpening =
        !!tailToken &&
        !Number.isNaN(Number(tailToken)) &&
        (emphasisDepth === 0 || !prefix.endsWith('::'));
      if (looksOpening) emphasisDepth += 1;
      else emphasisDepth = Math.max(0, emphasisDepth - 1);
      i += 1;
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (
      (ch === ',' || ch === '\n') &&
      emphasisDepth === 0 &&
      parenDepth === 0 &&
      braceDepth === 0
    ) {
      const seg = input.slice(start, i).trim();
      if (seg) segments.push(seg);
      start = i + 1;
    }
  }
  const tail = input.slice(start).trim();
  if (tail) segments.push(tail);
  return segments;
}

export function extractArtistAndStyleTags(prompt: string): {
  artistTags: string[];
  styleTags: string[];
} {
  const artistTags: string[] = [];
  const styleTags: string[] = [];
  const seenArtist = new Set<string>();
  const seenStyle = new Set<string>();
  for (const seg of splitMetadataPromptSegments(prompt)) {
    const lower = seg.toLowerCase();
    const innerLower = unwrapEmphasis(lower);
    if (lower.includes('artist:')) {
      if (!seenArtist.has(innerLower)) {
        seenArtist.add(innerLower);
        artistTags.push(seg);
      }
    } else if (isStyleMarkerTag(innerLower) && !seenStyle.has(innerLower)) {
      seenStyle.add(innerLower);
      styleTags.push(seg);
    }
  }
  return { artistTags, styleTags };
}

function parseComfyUIGraph(
  format: ImageMetadataReport['format'],
  imgW: number | undefined,
  imgH: number | undefined,
  sourceKind: ImageMetadataSourceKind,
  rawKeys: string[],
  fields: Map<string, string>
): ImageMetadataReport | null {
  const raw = lookupCi(fields, 'prompt');
  if (!raw) return null;
  let graph: unknown;
  try {
    graph = JSON.parse(raw.trim());
  } catch {
    return null;
  }
  if (!graph || typeof graph !== 'object' || Array.isArray(graph)) return null;
  const nodes = graph as Record<string, Record<string, unknown>>;

  const resolveTextLink = (val: unknown): string | undefined => {
    if (!Array.isArray(val) || typeof val[0] !== 'string') return undefined;
    const node = nodes[val[0]];
    const inputs = node?.inputs as Record<string, unknown> | undefined;
    const rawText = inputs?.text ?? inputs?.prompt;
    return typeof rawText === 'string' && rawText.trim() ? rawText.trim() : undefined;
  };

  let prompt: string | undefined;
  let negativePrompt: string | undefined;
  let seed: number | undefined;
  let steps: number | undefined;
  let scale: number | undefined;
  let sampler: string | undefined;
  let noiseSchedule: string | undefined;
  const modelSources: string[] = [];

  for (const node of Object.values(nodes)) {
    if (!node || typeof node !== 'object') continue;
    const classType = typeof node.class_type === 'string' ? node.class_type : '';
    const inputs =
      node.inputs && typeof node.inputs === 'object'
        ? (node.inputs as Record<string, unknown>)
        : undefined;
    if (
      classType === 'UNETLoader' ||
      classType === 'CheckpointLoaderSimple' ||
      classType === 'CheckpointLoader'
    ) {
      const name = inputs?.unet_name ?? inputs?.ckpt_name;
      if (typeof name === 'string' && name.trim()) modelSources.push(name.trim());
    }
    if (classType.includes('KSampler') || classType === 'SamplerCustomAdvanced') {
      const pos = resolveTextLink(inputs?.positive);
      const neg = resolveTextLink(inputs?.negative);
      if (pos && (!prompt || pos.length > prompt.length)) {
        prompt = pos;
        if (neg) negativePrompt = neg;
        const rawSeed = inputs?.seed ?? inputs?.noise_seed;
        if (typeof rawSeed === 'number' && Number.isFinite(rawSeed)) seed = rawSeed;
        if (typeof inputs?.steps === 'number' && Number.isFinite(inputs.steps))
          steps = Math.round(inputs.steps);
        if (typeof inputs?.cfg === 'number' && Number.isFinite(inputs.cfg)) scale = inputs.cfg;
        if (typeof inputs?.sampler_name === 'string' && inputs.sampler_name.trim())
          sampler = inputs.sampler_name.trim();
        if (typeof inputs?.scheduler === 'string' && inputs.scheduler.trim())
          noiseSchedule = inputs.scheduler.trim();
      }
    }
  }

  const { artistTags, styleTags } = prompt
    ? extractArtistAndStyleTags(prompt)
    : { artistTags: [], styleTags: [] };

  return {
    format,
    ...(imgW ? { width: imgW } : {}),
    ...(imgH ? { height: imgH } : {}),
    sourceKind,
    generator: 'comfyui',
    ...(nonEmptyTrimmed(lookupCi(fields, 'Software'))
      ? { software: nonEmptyTrimmed(lookupCi(fields, 'Software')) }
      : {}),
    ...(modelSources.length ? { modelSource: modelSources.join(' + ') } : {}),
    ...(prompt ? { prompt } : {}),
    ...(negativePrompt ? { negativePrompt } : {}),
    characters: [],
    artistTags,
    styleTags,
    ...(seed !== undefined ? { seed } : {}),
    ...(steps !== undefined ? { steps } : {}),
    ...(scale !== undefined ? { scale } : {}),
    ...(sampler ? { sampler } : {}),
    ...(noiseSchedule ? { noiseSchedule } : {}),
    rawKeys,
  };
}

function parseA1111Parameters(raw: string): { prompt?: string; negativePrompt?: string } {
  const posLines: string[] = [];
  const negLines: string[] = [];
  let inNeg = false;
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('Negative prompt:')) {
      inNeg = true;
      const rest = trimmed.slice('Negative prompt:'.length).trim();
      if (rest) negLines.push(rest);
      continue;
    }
    if (trimmed.startsWith('Steps:')) break;
    if (inNeg) {
      if (trimmed) negLines.push(trimmed);
    } else if (trimmed) {
      posLines.push(trimmed);
    }
  }
  return {
    ...(posLines.length ? { prompt: posLines.join(', ') } : {}),
    ...(negLines.length ? { negativePrompt: negLines.join(', ') } : {}),
  };
}

function interpretFields(
  format: ImageMetadataReport['format'],
  imgW: number | undefined,
  imgH: number | undefined,
  sourceKind: ImageMetadataSourceKind,
  rawKeys: string[],
  fields: Map<string, string>
): ImageMetadataReport {
  const software = nonEmptyTrimmed(lookupCi(fields, 'Software'));
  const modelSource = nonEmptyTrimmed(lookupCi(fields, 'Source'));
  const comment = parseCommentJson(fields);

  const isNovelAI =
    !!software?.toLowerCase().includes('novelai') ||
    !!modelSource?.toLowerCase().includes('novelai') ||
    (!!comment && (comment.v4_prompt !== undefined || comment.uc !== undefined)) ||
    sourceKind === 'stealth_pngcomp' ||
    sourceKind === 'stealth_pnginfo';

  const isComfy =
    !isNovelAI &&
    (lookupCi(fields, 'workflow') !== undefined ||
      !!lookupCi(fields, 'prompt')?.trimStart().startsWith('{'));

  const isA1111 = !isNovelAI && !isComfy && lookupCi(fields, 'parameters') !== undefined;

  if (isNovelAI) {
    const v4Base = (comment?.v4_prompt as { caption?: { base_caption?: unknown } } | undefined)
      ?.caption?.base_caption;
    const v4Neg = (
      comment?.v4_negative_prompt as { caption?: { base_caption?: unknown } } | undefined
    )?.caption?.base_caption;
    const prompt =
      nonEmptyTrimmed(typeof v4Base === 'string' ? v4Base : undefined) ??
      nonEmptyTrimmed(typeof comment?.prompt === 'string' ? comment.prompt : undefined) ??
      nonEmptyTrimmed(lookupCi(fields, 'Description'));
    const negativePrompt =
      nonEmptyTrimmed(typeof v4Neg === 'string' ? v4Neg : undefined) ??
      nonEmptyTrimmed(typeof comment?.uc === 'string' ? comment.uc : undefined) ??
      nonEmptyTrimmed(
        typeof comment?.negative_prompt === 'string' ? comment.negative_prompt : undefined
      );
    const characters = comment ? parseV4Characters(comment) : [];
    const { artistTags, styleTags } = prompt
      ? extractArtistAndStyleTags(prompt)
      : { artistTags: [], styleTags: [] };
    const width =
      typeof comment?.width === 'number' && Number.isFinite(comment.width)
        ? Math.round(comment.width)
        : imgW;
    const height =
      typeof comment?.height === 'number' && Number.isFinite(comment.height)
        ? Math.round(comment.height)
        : imgH;
    const seed =
      typeof comment?.seed === 'number' && Number.isFinite(comment.seed) ? comment.seed : undefined;
    const steps =
      typeof comment?.steps === 'number' && Number.isFinite(comment.steps)
        ? Math.round(comment.steps)
        : undefined;
    const scale =
      typeof comment?.scale === 'number' && Number.isFinite(comment.scale)
        ? comment.scale
        : undefined;
    const cfgRescale =
      typeof comment?.cfg_rescale === 'number' && Number.isFinite(comment.cfg_rescale)
        ? comment.cfg_rescale
        : undefined;
    const sampler = nonEmptyTrimmed(
      typeof comment?.sampler === 'string' ? comment.sampler : undefined
    );
    const noiseSchedule = nonEmptyTrimmed(
      typeof comment?.noise_schedule === 'string'
        ? comment.noise_schedule
        : typeof comment?.noiseSchedule === 'string'
          ? comment.noiseSchedule
          : undefined
    );
    const qualityToggle =
      typeof comment?.qualityToggle === 'boolean' ? comment.qualityToggle : undefined;
    const ucPreset =
      typeof comment?.ucPreset === 'number' && Number.isInteger(comment.ucPreset)
        ? comment.ucPreset
        : undefined;
    const varietyPlus = comment
      ? typeof comment.skip_cfg_above_sigma === 'number' && comment.skip_cfg_above_sigma > 0
      : undefined;
    const inferredModel = inferNovelAIModel(modelSource, comment);

    return {
      format,
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      sourceKind,
      generator: 'novelai',
      ...(software ? { software } : {}),
      ...(modelSource ? { modelSource } : {}),
      ...(inferredModel ? { inferredModel } : {}),
      ...(prompt ? { prompt } : {}),
      ...(negativePrompt ? { negativePrompt } : {}),
      characters,
      artistTags,
      styleTags,
      ...(seed !== undefined ? { seed } : {}),
      ...(steps !== undefined ? { steps } : {}),
      ...(scale !== undefined ? { scale } : {}),
      ...(cfgRescale !== undefined ? { cfgRescale } : {}),
      ...(sampler ? { sampler } : {}),
      ...(noiseSchedule ? { noiseSchedule } : {}),
      ...(qualityToggle !== undefined ? { qualityToggle } : {}),
      ...(ucPreset !== undefined ? { ucPreset } : {}),
      ...(varietyPlus !== undefined ? { varietyPlus } : {}),
      rawKeys,
    };
  }

  if (isComfy) {
    const parsed = parseComfyUIGraph(format, imgW, imgH, sourceKind, rawKeys, fields);
    if (parsed) return parsed;
  }

  const { prompt, negativePrompt } = isA1111
    ? parseA1111Parameters(lookupCi(fields, 'parameters') ?? '')
    : isComfy
      ? {}
      : {
          prompt:
            nonEmptyTrimmed(lookupCi(fields, 'Description')) ??
            nonEmptyTrimmed(lookupCi(fields, 'Prompt')),
        };
  const { artistTags, styleTags } = prompt
    ? extractArtistAndStyleTags(prompt)
    : { artistTags: [], styleTags: [] };

  return {
    format,
    ...(imgW ? { width: imgW } : {}),
    ...(imgH ? { height: imgH } : {}),
    sourceKind,
    ...(isComfy
      ? { generator: 'comfyui' as const }
      : isA1111
        ? { generator: 'a1111' as const }
        : {}),
    ...(software ? { software } : {}),
    ...(modelSource ? { modelSource } : {}),
    ...(prompt ? { prompt } : {}),
    ...(negativePrompt ? { negativePrompt } : {}),
    characters: [],
    artistTags,
    styleTags,
    rawKeys,
  };
}

export async function inspectImageMetadata(bytes: Buffer): Promise<ImageMetadataReport> {
  const format = detectFormat(bytes);
  const fields = new Map<string, string>();
  let sourceKind: ImageMetadataSourceKind = 'none';

  if (format === 'png') {
    const pngFields = parsePngTextChunks(bytes);
    if (pngFields.size) {
      for (const [k, v] of pngFields.entries()) fields.set(k, v);
      sourceKind = 'png_chunks';
    }
  }

  if (!hasPromptFields(fields)) {
    const userComment = extractExifUserComment(bytes, format);
    if (userComment) {
      const parsed = parseJsonStringMap(userComment);
      if (parsed) {
        for (const [k, v] of parsed.entries()) fields.set(k, v);
      } else {
        fields.set('UserComment', userComment);
      }
      if (sourceKind === 'none') sourceKind = 'exif_user_comment';
    }
  }

  let imgW: number | undefined;
  let imgH: number | undefined;
  try {
    const sharp = await loadSharp();
    const input = sharp(bytes, { limitInputPixels: MAX_METADATA_PIXELS, failOn: 'none' });
    const meta = await input.metadata();
    imgW = meta.width;
    imgH = meta.pageHeight ?? meta.height;

    if (
      !hasPromptFields(fields) &&
      (format === 'png' || format === 'webp') &&
      meta.hasAlpha &&
      (imgW ?? 0) * (imgH ?? 0) <= 16 * 1024 * 1024
    ) {
      const { data, info } = await input.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      const stealth = decodeStealthAlpha(data, info.width, info.height);
      if (stealth) {
        for (const [k, v] of stealth.fields.entries()) fields.set(k, v);
        sourceKind = stealth.kind;
      }
    }
  } catch {}

  const rawKeys = [...fields.keys()].sort();
  return interpretFields(format, imgW, imgH, sourceKind, rawKeys, fields);
}

export function hasUsefulImageMetadata(report: ImageMetadataReport): boolean {
  return Boolean(
    report.generator ||
      report.prompt ||
      report.characters.length ||
      report.artistTags.length ||
      report.styleTags.length
  );
}

export function buildPresetDraftFromMetadata(
  report: ImageMetadataReport,
  filename?: string
): IllustrationPresetDefinition | null {
  if (!hasUsefulImageMetadata(report)) return null;
  const stem = filename
    ? filename
        .replace(/\.[^.]+$/u, '')
        .replace(/[_-]+/gu, ' ')
        .trim()
        .slice(0, 60)
    : '';
  const suffixTags = [...report.styleTags, ...report.artistTags];
  const fixedPositiveSuffix = suffixTags.join(', ').slice(0, 4000);
  const fixedNegative = (report.negativePrompt ?? '').slice(0, 1500);
  const generator: 'comfyui' | 'novelai' = report.generator === 'comfyui' ? 'comfyui' : 'novelai';
  const title = stem
    ? `${stem} 화풍`
    : report.artistTags.length
      ? `${unwrapEmphasis(report.artistTags[0]!)
          .replace(/^artist:/iu, '')
          .trim()} 화풍`
      : generator === 'comfyui'
        ? 'ComfyUI 추출 화풍'
        : 'NovelAI 추출 화풍';

  const base = { ...emptyIllustrationPreset(title.slice(0, 100)), generator };

  const sourceLabel =
    report.sourceKind === 'stealth_pngcomp' || report.sourceKind === 'stealth_pnginfo'
      ? `NovelAI 스텔스 알파 (${report.sourceKind})`
      : report.sourceKind === 'exif_user_comment'
        ? 'EXIF UserComment'
        : 'PNG 메타데이터';
  const descParts = [`${sourceLabel}에서 추출`];
  if (report.inferredModel) descParts.push(`모델: ${report.inferredModel}`);
  else if (report.modelSource) descParts.push(`모델: ${report.modelSource}`);
  if (report.artistTags.length) descParts.push(`작가 태그 ${report.artistTags.length}개`);

  if (generator === 'novelai') {
    const overrides: NovelAIPresetRenderOverrides = {};
    if (
      report.inferredModel &&
      /^[a-z0-9][a-z0-9._-]*$/u.test(report.inferredModel) &&
      (report.inferredModel.startsWith('nai-diffusion-5') ||
        report.inferredModel.startsWith('nai-diffusion-4'))
    ) {
      overrides.model = report.inferredModel;
    }
    if (report.steps !== undefined && report.steps >= 1 && report.steps <= 50) {
      overrides.steps = Math.min(28, report.steps);
    }
    if (report.scale !== undefined && report.scale >= 0 && report.scale <= 10) {
      overrides.scale = Math.round(report.scale * 10) / 10;
    }
    if (report.cfgRescale !== undefined && report.cfgRescale >= 0 && report.cfgRescale <= 1) {
      overrides.cfgRescale = Math.round(report.cfgRescale * 100) / 100;
    }
    if (report.sampler && (NOVELAI_SAMPLERS as readonly string[]).includes(report.sampler)) {
      overrides.sampler = report.sampler as NovelAISampler;
    }
    if (
      report.noiseSchedule &&
      (NOVELAI_NOISE_SCHEDULES as readonly string[]).includes(report.noiseSchedule)
    ) {
      overrides.noiseSchedule = report.noiseSchedule as NovelAINoiseSchedule;
    }
    if (report.qualityToggle !== undefined) overrides.qualityToggle = report.qualityToggle;
    if (
      report.ucPreset !== undefined &&
      (NOVELAI_UC_PRESETS as readonly number[]).includes(report.ucPreset)
    ) {
      overrides.ucPreset = report.ucPreset as NovelAIUcPreset;
    }
    if (report.varietyPlus !== undefined) overrides.varietyPlus = report.varietyPlus;

    return {
      ...base,
      title: title.slice(0, 100),
      description: descParts.join(' · ').slice(0, 2000),
      styleGuidance: fixedPositiveSuffix
        ? `Keep the extracted rendering style and artist palette (${fixedPositiveSuffix}) consistent across cuts.`
        : '',
      novelai: {
        ...base.novelai,
        fixedPositiveSuffix,
        fixedNegative,
        ...(Object.keys(overrides).length ? { renderOverrides: overrides } : {}),
      },
    };
  }

  return {
    ...base,
    title: title.slice(0, 100),
    description: descParts.join(' · ').slice(0, 2000),
    styleGuidance: fixedPositiveSuffix
      ? `Preserve the extracted rendering style (${fixedPositiveSuffix}).`
      : '',
    comfyui: {
      ...base.comfyui,
      fixedPositiveSuffix,
      fixedNegative,
    },
  };
}

function detectGenderFromCaption(text: string): IllustrationCharacterGender | undefined {
  const lower = text.trim().toLowerCase();
  if (/^(?:1?girl|female)\b/u.test(lower) || /\b1girl\b/u.test(lower)) return 'girl';
  if (/^(?:1?boy|male)\b/u.test(lower) || /\b1boy\b/u.test(lower)) return 'boy';
  if (/^other\b/u.test(lower)) return 'other';
  return undefined;
}

function stripStyleAndCountSegments(caption: string): string {
  const kept: string[] = [];
  for (const seg of splitMetadataPromptSegments(caption)) {
    const lower = seg.toLowerCase();
    const inner = unwrapEmphasis(lower);
    if (lower.includes('artist:') || isStyleMarkerTag(inner)) continue;
    if (/^(?:girl|boy|other|\d+girls?|\d+boys?|solo|no humans)$/u.test(inner)) continue;
    kept.push(seg);
  }
  return kept.join(', ').trim().slice(0, 2000);
}

export function buildProfileDraftsFromMetadata(
  report: ImageMetadataReport,
  fallbackName?: string
): IllustrationCharacterProfile[] {
  const cleanFallback = fallbackName
    ? fallbackName
        .replace(/\.[^.]+$/u, '')
        .replace(/[_-]+/gu, ' ')
        .trim()
        .slice(0, 60)
    : '';

  if (report.characters.length > 0) {
    return report.characters.slice(0, 6).flatMap((char, index) => {
      const appearance = stripStyleAndCountSegments(char.prompt);
      if (!appearance) return [];
      const gender = detectGenderFromCaption(char.prompt);
      const name =
        report.characters.length === 1 && cleanFallback
          ? cleanFallback
          : cleanFallback
            ? `${cleanFallback} ${index + 1}`
            : `추출 인물 ${index + 1}`;
      return [
        {
          id: randomUUID(),
          name,
          ...(gender ? { gender } : {}),
          appearance,
        },
      ];
    });
  }

  if (report.prompt) {
    const gender = detectGenderFromCaption(report.prompt);
    const appearance = stripStyleAndCountSegments(report.prompt);
    if (appearance) {
      return [
        {
          id: randomUUID(),
          name: cleanFallback || '추출 인물',
          ...(gender ? { gender } : {}),
          appearance,
        },
      ];
    }
  }

  return [];
}
