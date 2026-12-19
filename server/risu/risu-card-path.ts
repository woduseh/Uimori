import { createHash } from 'node:crypto';
import {
  closeSync,
  createReadStream,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import {
  RISU_IMPORT_MAX_ASSETS,
  RISU_IMPORT_MAX_ENTRY_BYTES,
  RISU_IMPORT_MAX_JSON_BYTES,
  RISU_IMPORT_MAX_UPLOAD_BYTES,
} from '../../core/risu-import.js';
import type { ImportEnvelope } from '../library/import-envelope.js';
import { record } from '../request-validation.js';
import { base64File, readCardJson } from './risu-card-json.js';
import { readCardModule } from './risu-card-module.js';
import { invalidCard, readCardZip, type CardRangeReader } from './risu-card-zip.js';
import { AppError } from '../app-errors.js';

export const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function fileReader(path: string) {
  let fd: number | undefined = openSync(path, 'r');
  const read: CardRangeReader = (offset, length) => {
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      offset < 0 ||
      length < 0 ||
      length > RISU_IMPORT_MAX_ENTRY_BYTES * 2
    )
      return invalidCard();
    const own = fd === undefined,
      handle = fd ?? openSync(path, 'r');
    try {
      const bytes = Buffer.alloc(length);
      let n = 0;
      while (n < length) {
        const step = readSync(handle, bytes, n, length - n, offset + n);
        if (!step) return invalidCard();
        n += step;
      }
      return bytes;
    } finally {
      if (own) closeSync(handle);
    }
  };
  return {
    read,
    close() {
      if (fd !== undefined) {
        closeSync(fd);
        fd = undefined;
      }
    },
  };
}

function decodeCardBase64Json(raw: string): unknown {
  const cleaned = raw.replace(/\s+/gu, '');
  if (!cleaned || cleaned.length % 4 === 1) return invalidCard();
  const padded =
    cleaned.length % 4 === 0
      ? cleaned
      : cleaned.padEnd(cleaned.length + (4 - (cleaned.length % 4)), '=');
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(padded)) return invalidCard();
  const bytes = Buffer.from(padded, 'base64');
  if (
    bytes.toString('base64') !== padded ||
    !bytes.length ||
    bytes.length > RISU_IMPORT_MAX_JSON_BYTES
  )
    return invalidCard();
  try {
    return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/u, ''));
  } catch {
    return invalidCard();
  }
}

function readCardPng(
  size: number,
  read: CardRangeReader,
  directory: string,
  members: Map<string, () => Buffer>
) {
  let cursor = 8,
    document: unknown,
    v2Document: unknown,
    ended = false,
    assetCount = 0;
  const attachmentPaths = new Map<string, string>();
  const coverPath = join(directory, 'cover.png'),
    cover = openSync(coverPath, 'wx');
  writeSync(cover, pngSignature);
  try {
    while (cursor < size) {
      if (cursor + 12 > size) return invalidCard();
      const header = read(cursor, 8),
        length = header.readUInt32BE(0),
        type = header.toString('ascii', 4, 8);
      if (cursor + 12 + length > size) return invalidCard();
      let key = '',
        payloadOffset = 0;
      if (type === 'tEXt') {
        const first = read(cursor + 8, Math.min(length, 80)),
          separator = first.indexOf(0);
        if (separator < 1 || separator > 79) return invalidCard();
        key = first.toString('latin1', 0, separator);
        payloadOffset = separator + 1;
      }
      const transport = key === 'chara' || key === 'ccv3' || key.startsWith('chara-ext-asset_');
      let checksum = crc32(header.subarray(4)),
        output: ReturnType<typeof base64File> | undefined,
        cardText = '';
      const assetKey = key.replace(/^chara-ext-asset_:?/u, '');
      if (key.startsWith('chara-ext-asset_')) {
        if (!assetKey || ++assetCount > RISU_IMPORT_MAX_ASSETS || attachmentPaths.has(assetKey))
          return invalidCard();
        output = base64File(join(directory, `png-${assetCount}.bin`));
      }
      try {
        if (!transport) writeSync(cover, header);
        for (let offset = 0; offset < length; offset += 64 * 1024) {
          const chunk = read(cursor + 8 + offset, Math.min(64 * 1024, length - offset));
          checksum = crc32(chunk, checksum);
          if (!transport) writeSync(cover, chunk);
          else if (key === 'ccv3' || key === 'chara' || output) {
            const value = chunk.subarray(Math.max(0, payloadOffset - offset)).toString('latin1');
            if (output) output.write(value);
            else {
              cardText += value;
              if (cardText.length > Math.ceil(RISU_IMPORT_MAX_JSON_BYTES / 3) * 4 + 4096)
                return invalidCard();
            }
          }
        }
        const footer = read(cursor + 8 + length, 4);
        if (footer.readUInt32BE(0) !== checksum) return invalidCard();
        if (!transport) writeSync(cover, footer);
        if (output) {
          output.finish();
          const diskPath = join(directory, `png-${assetCount}.bin`),
            memberPath = `__png_asset__/${assetCount}.bin`;
          attachmentPaths.set(assetKey, memberPath);
          members.set(memberPath, () => readFileSync(diskPath));
        }
        if (key === 'ccv3') {
          if (document !== undefined) return invalidCard();
          document = decodeCardBase64Json(cardText);
        } else if (key === 'chara' && v2Document === undefined) {
          v2Document = decodeCardBase64Json(cardText);
        }
      } finally {
        output?.close();
      }
      cursor += length + 12;
      if (type === 'IEND') {
        ended = true;
        break;
      }
    }
  } finally {
    closeSync(cover);
  }
  if (!ended || cursor !== size) return invalidCard();
  if (document === undefined) document = v2Document;
  if (document === undefined) return invalidCard();
  if (statSync(coverPath).size > RISU_IMPORT_MAX_ENTRY_BYTES) return invalidCard();
  members.set('__png_cover__.png', () => readFileSync(coverPath));
  return finalizePngCardDocument(document, attachmentPaths);
}

function finalizePngCardDocument(
  rawDocument: unknown,
  attachmentPaths: ReadonlyMap<string, string>
): unknown {
  let outer = record(rawDocument);
  if (outer.spec === 'chara_card_v2') {
    outer = { ...outer, spec: 'chara_card_v3', spec_version: '3.0', data: record(outer.data) };
  } else if (outer.spec === undefined && typeof outer.name === 'string') {
    outer = { spec: 'chara_card_v3', spec_version: '3.0', data: outer };
  } else if (outer.spec !== 'chara_card_v3') {
    throw new AppError(400, 'RISU_IMPORT_V3_REQUIRED');
  }
  const card = record(outer.data);
  // https://github.com/kwaroran/character-card-spec-v3/blob/f3a86af019fbd99f788f7a1155f399655b34ab35/SPEC_V3.md#assets (2026-11-20):
  // only an undefined assets field MUST behave as [{ type: 'icon', uri: 'ccdefault:', name: 'main', ext: 'png' }].
  if (card.assets === undefined)
    card.assets = [{ type: 'icon', name: 'main', uri: 'ccdefault:', ext: 'png' }];
  if (Array.isArray(card.assets))
    for (const value of card.assets) {
      const asset = record(value);
      if (typeof asset.uri !== 'string') continue;
      if (asset.uri === 'ccdefault:') asset.uri = 'embeded://__png_cover__.png';
      else if (asset.uri.startsWith('__asset:')) {
        const memberPath = attachmentPaths.get(asset.uri.slice(8));
        if (memberPath) asset.uri = `embeded://${memberPath}`;
      }
    }
  return outer;
}

export function readCardPngBuffer(bytes: Buffer, members: Map<string, () => Buffer>): unknown {
  const size = bytes.length;
  let cursor = 8,
    document: unknown,
    v2Document: unknown,
    ended = false,
    assetCount = 0;
  const attachmentPaths = new Map<string, string>();
  const coverChunks: Buffer[] = [pngSignature];
  let coverBytes = pngSignature.length;
  while (cursor < size) {
    if (cursor + 12 > size) return invalidCard();
    const length = bytes.readUInt32BE(cursor);
    const type = bytes.toString('ascii', cursor + 4, cursor + 8);
    if (cursor + 12 + length > size) return invalidCard();
    let key = '',
      payloadOffset = 0;
    if (type === 'tEXt') {
      const first = bytes.subarray(cursor + 8, cursor + 8 + Math.min(length, 80)),
        separator = first.indexOf(0);
      if (separator < 1 || separator > 79) return invalidCard();
      key = first.toString('latin1', 0, separator);
      payloadOffset = separator + 1;
    }
    const transport = key === 'chara' || key === 'ccv3' || key.startsWith('chara-ext-asset_');
    const crcInput = bytes.subarray(cursor + 4, cursor + 8 + length);
    const footer = bytes.readUInt32BE(cursor + 8 + length);
    if (footer !== crc32(crcInput)) return invalidCard();
    if (!transport) {
      const fullChunk = bytes.subarray(cursor, cursor + 12 + length);
      coverBytes += fullChunk.length;
      if (coverBytes > RISU_IMPORT_MAX_ENTRY_BYTES) return invalidCard();
      coverChunks.push(fullChunk);
    } else {
      const payload = bytes
        .subarray(cursor + 8 + payloadOffset, cursor + 8 + length)
        .toString('latin1');
      if (key.startsWith('chara-ext-asset_')) {
        const assetKey = key.replace(/^chara-ext-asset_:?/u, '');
        if (!assetKey || ++assetCount > RISU_IMPORT_MAX_ASSETS || attachmentPaths.has(assetKey))
          return invalidCard();
        const cleaned = payload.replace(/\s+/gu, '');
        if (!cleaned || cleaned.length % 4 === 1) return invalidCard();
        const normalized =
          cleaned.length % 4 === 0
            ? cleaned
            : cleaned.padEnd(cleaned.length + (4 - (cleaned.length % 4)), '=');
        if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(normalized)) return invalidCard();
        const assetBytes = Buffer.from(normalized, 'base64');
        if (
          assetBytes.toString('base64') !== normalized ||
          assetBytes.length > RISU_IMPORT_MAX_ENTRY_BYTES
        )
          return invalidCard();
        const memberPath = `__png_asset__/${assetCount}.bin`;
        attachmentPaths.set(assetKey, memberPath);
        members.set(memberPath, () => assetBytes);
      } else if (key === 'ccv3') {
        if (document !== undefined) return invalidCard();
        document = decodeCardBase64Json(payload);
      } else if (key === 'chara' && v2Document === undefined) {
        v2Document = decodeCardBase64Json(payload);
      }
    }
    cursor += length + 12;
    if (type === 'IEND') {
      ended = true;
      break;
    }
  }
  if (!ended || cursor !== size) return invalidCard();
  if (document === undefined) document = v2Document;
  if (document === undefined) return invalidCard();
  const coverBuffer = Buffer.concat(coverChunks);
  members.set('__png_cover__.png', () => coverBuffer);
  return finalizePngCardDocument(document, attachmentPaths);
}

export async function readCardPath(path: string, name: string, workspaceDirectory?: string) {
  const size = statSync(path).size;
  if (size < 2) return invalidCard();
  if (size > RISU_IMPORT_MAX_UPLOAD_BYTES)
    throw new AppError(413, 'RISU_IMPORT_TOO_LARGE', { maxBytes: RISU_IMPORT_MAX_UPLOAD_BYTES });
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  const file = fileReader(path),
    members = new Map<string, () => Buffer>();
  try {
    const signature = file.read(0, Math.min(8, size));
    const envelope: ImportEnvelope = {
      name,
      bytes: signature,
      sha256: hash.digest('hex'),
      source: { name, uploadId: 'prepared' },
    };
    if (/\.risum$/iu.test(name) || (signature[0] === 111 && signature[1] === 0)) {
      return { envelope, binaryModule: readCardModule(size, file.read) };
    }
    if (signature.equals(pngSignature)) {
      if (!workspaceDirectory)
        throw new Error('PNG preparation requires an owned workspace directory');
      mkdirSync(workspaceDirectory, { recursive: true });
      return {
        envelope,
        members,
        document: readCardPng(size, file.read, workspaceDirectory, members),
        png: true,
      };
    }
    if (
      signature.readUInt16LE(0) === 0x4b50 ||
      signature.readUInt16BE(0) === 0xffd8 ||
      /\.(?:charx|zip)$/iu.test(name)
    )
      return { envelope, members: readCardZip(size, file.read) };
    if (!workspaceDirectory)
      throw new Error('JSON preparation requires an owned workspace directory');
    mkdirSync(workspaceDirectory, { recursive: true });
    const document = await readCardJson(path, workspaceDirectory, members);
    return { envelope, members, document };
  } finally {
    file.close();
  }
}
