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
import { RESOURCE_TITLE_MAX_CHARS, SOURCE_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import { NATIVE_PERSONA_NOTE_MAX_CHARS } from '../../core/native-persona.js';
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

function decodeBase64(raw: string, maxBytes: number): Buffer {
  const cleaned = raw.replace(/\s+/gu, '');
  if (!cleaned || cleaned.length % 4 === 1) return invalidCard();
  const padded =
    cleaned.length % 4 === 0
      ? cleaned
      : cleaned.padEnd(cleaned.length + (4 - (cleaned.length % 4)), '=');
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(padded)) return invalidCard();
  const bytes = Buffer.from(padded, 'base64');
  if (bytes.toString('base64') !== padded || !bytes.length || bytes.length > maxBytes)
    return invalidCard();
  return bytes;
}

function decodeCardBase64Json(raw: string): unknown {
  const bytes = decodeBase64(raw, RISU_IMPORT_MAX_JSON_BYTES);
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return invalidCard();
  }
}

export type RisuPersonaPng = {
  name: string;
  personaPrompt: string;
  note?: string;
};

function decodePersonaPng(payload: string): RisuPersonaPng {
  const raw = decodeCardBase64Json(payload);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalidCard();
  const { name, personaPrompt, note } = raw as Record<string, unknown>;
  if (
    typeof name !== 'string' ||
    !name.trim() ||
    name.length > RESOURCE_TITLE_MAX_CHARS ||
    typeof personaPrompt !== 'string' ||
    !personaPrompt.trim() ||
    personaPrompt.length > SOURCE_TEXT_MAX_CHARS ||
    (note !== undefined &&
      (typeof note !== 'string' || note.length > NATIVE_PERSONA_NOTE_MAX_CHARS))
  )
    return invalidCard();
  return { name, personaPrompt, ...(note !== undefined ? { note } : {}) };
}

// Both upload paths must strip all transport chunks from the portrait, including
// metadata for a different card role. Only the disk path spools large assets.
function readCardPng(
  size: number,
  read: CardRangeReader,
  members: Map<string, () => Buffer>,
  directory?: string
): { document: unknown; personaPng?: RisuPersonaPng } {
  let cursor = 8,
    document: unknown,
    v2Document: unknown,
    personaPayload: string | undefined,
    ended = false,
    assetCount = 0;
  const attachmentPaths = new Map<string, string>();
  const coverChunks: Buffer[] = [];
  const coverPath = directory && join(directory, 'cover.png');
  const cover = coverPath ? openSync(coverPath, 'wx') : undefined;
  let coverBytes = 0;
  const writeCover = (bytes: Buffer) => {
    coverBytes += bytes.length;
    if (coverBytes > RISU_IMPORT_MAX_ENTRY_BYTES) return invalidCard();
    if (cover === undefined) coverChunks.push(bytes);
    else writeSync(cover, bytes);
  };
  try {
    writeCover(pngSignature);
    while (cursor < size) {
      if (cursor + 12 > size) return invalidCard();
      const header = read(cursor, 8),
        length = header.readUInt32BE(0),
        type = header.toString('latin1', 4, 8);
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
      const isAsset = key.startsWith('chara-ext-asset_');
      const metadata = key === 'chara' || key === 'ccv3' || key === 'persona';
      const transport = metadata || isAsset;
      if (metadata && length - payloadOffset > Math.ceil(RISU_IMPORT_MAX_JSON_BYTES / 3) * 4 + 4096)
        return invalidCard();
      let checksum = crc32(header.subarray(4)),
        payload = '';
      const assetKey = key.replace(/^chara-ext-asset_:?/u, '');
      if (
        isAsset &&
        (!assetKey || ++assetCount > RISU_IMPORT_MAX_ASSETS || attachmentPaths.has(assetKey))
      )
        return invalidCard();
      const diskPath = isAsset && directory ? join(directory, `png-${assetCount}.bin`) : undefined;
      const output = diskPath ? base64File(diskPath) : undefined;
      try {
        if (!transport) writeCover(header);
        for (let offset = 0; offset < length; offset += 64 * 1024) {
          const chunk = read(cursor + 8 + offset, Math.min(64 * 1024, length - offset));
          checksum = crc32(chunk, checksum);
          if (!transport) writeCover(chunk);
          else {
            const value = chunk.subarray(Math.max(0, payloadOffset - offset)).toString('latin1');
            if (output) output.write(value);
            else payload += value;
          }
        }
        const footer = read(cursor + 8 + length, 4);
        if (footer.readUInt32BE(0) !== checksum) return invalidCard();
        if (!transport) writeCover(footer);
        else if (isAsset) {
          const memberPath = `__png_asset__/${assetCount}.bin`;
          if (output && diskPath) {
            output.finish();
            members.set(memberPath, () => readFileSync(diskPath));
          } else {
            const bytes = decodeBase64(payload, RISU_IMPORT_MAX_ENTRY_BYTES);
            members.set(memberPath, () => bytes);
          }
          attachmentPaths.set(assetKey, memberPath);
        } else if (key === 'persona') {
          if (personaPayload !== undefined) return invalidCard();
          personaPayload = payload;
        } else if (key === 'ccv3') {
          if (document !== undefined) return invalidCard();
          document = decodeCardBase64Json(payload);
        } else if (key === 'chara' && v2Document === undefined) {
          v2Document = decodeCardBase64Json(payload);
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
    if (cover !== undefined) closeSync(cover);
  }
  if (!ended || cursor !== size) return invalidCard();
  if (document === undefined) document = v2Document;
  // RisuAI's exportUserPersona writes a standalone tEXt "persona".
  // Changing a mixed card's role must never switch its source document.
  let personaPng: RisuPersonaPng | undefined;
  if (personaPayload !== undefined && document === undefined) {
    personaPng = decodePersonaPng(personaPayload);
    document = { name: personaPng.name, description: personaPng.personaPrompt };
  }
  if (document === undefined) return invalidCard();
  if (coverPath) members.set('__png_cover__.png', () => readFileSync(coverPath));
  else {
    const bytes = Buffer.concat(coverChunks);
    members.set('__png_cover__.png', () => bytes);
  }
  return { document: finalizePngCardDocument(document, attachmentPaths), personaPng };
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

export function readCardPngBuffer(bytes: Buffer, members: Map<string, () => Buffer>) {
  return readCardPng(
    bytes.length,
    (offset, length) => bytes.subarray(offset, offset + length),
    members
  );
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
        ...readCardPng(size, file.read, members, workspaceDirectory),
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
