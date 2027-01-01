import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FastifyReply } from 'fastify';
import type { ApplyNativeArchive } from '#contracts/operations';
import {
  contentImages,
  isNativeModuleContent,
  isNativePersonaContent,
  isNativeWorkContent,
} from '../../core/content-model.js';
import { resolveCreativePolicy } from '../../core/creative-policy.js';
import { mapLedgerPayloadTexts } from '../../core/narrative-ledger.js';
import {
  collectChatCopyOptionalBlobHashes,
  mapJsonStrings,
  mapNativeWorkPortableTexts,
} from '../../core/portable-media-refs.js';
import { sha256Hex } from '../../core/sha256.js';
import {
  NATIVE_ARCHIVE_FORMAT,
  NATIVE_ARCHIVE_VERSION,
  NATIVE_TRANSFER_VERSION_V6,
  type NativeTransferPrepare,
} from '../../core/native-transfer.js';
import {
  validatePreparedNativeTransfer,
  type PreparedNativeTransferFile,
} from '../../core/native-transfer-validation.js';
import { RISU_AGGREGATE_IMAGES_MAX } from '../../core/risu-limits.js';
import {
  CHAT_BACKUP_FORMAT,
  CHAT_BACKUP_VERSION,
  type ChatBackup,
} from '../../core/chat-backup.js';
import { validateChatTranscript } from '../../core/chat-transcript.js';
import { validateChatVariableState } from '../../core/chat-variables.js';
import type { Store } from '../store.js';
import { fields, record } from '../request-validation.js';
import { readExternalBlobSize } from '../db/blob-store.js';
import { AppError } from '../app-errors.js';
import {
  bundleDigest,
  importPreparedResourceBundle,
  type PreparedBundleImage,
  type PreparedBundleMedia,
} from './resource-bundle.js';
import { readImage } from '../illustration/image-storage.js';
import { readMediaBlob, validatePackageMediaBytes } from './package-media.js';
import { readImportReceipt, saveImportReceipt } from './import-operations.js';
import type { NativeTransferReceipt } from '../../core/native-transfer.js';
import { processImage } from '../illustration/image-processing.js';
import { remapTranscriptRequestImages } from '../chat/chat-media.js';
import { checkedPortableIllustrationReferences } from '../illustration/illustration-reference-copy.js';
import { validatePortableWorkControlsState, validatePortableWorkState } from '../chat/chat-copy.js';
import { acquireImportPreparation, checkImportPreparation } from './import-preparation.js';
import { deleteUpload, uploadDirectory, UPLOAD_MAX_AGE_MS } from './uploads.js';
import {
  NATIVE_ARCHIVE_MAX_BYTES,
  NATIVE_ARCHIVE_METADATA_MAX_BYTES,
  nativeArchiveStream,
  readNativeArchive,
} from './native-transfer-archive-codec.js';

type BinaryImage = { hash: string; mime: PreparedBundleImage['mime']; bytes: number };
type BinaryMedia = {
  hash: string;
  kind: PreparedBundleMedia['kind'];
  mime: PreparedBundleMedia['mime'];
  bytes: number;
};
export type ArchiveBackup = Omit<ChatBackup, 'resources'>;
export type NativeArchiveManifest = {
  format: 'uimori-archive';
  version: 1;
  kind: 'resources' | 'chat';
  resources: PreparedNativeTransferFile;
  images: BinaryImage[];
  media?: BinaryMedia[];
  backup?: ArchiveBackup;
};
export type PreparedArchive = {
  manifest: NativeArchiveManifest;
  images: PreparedBundleImage[];
  media?: PreparedBundleMedia[];
  preview: NativeTransferPrepare;
  createdAt: number;
};
const invalid = (): never => {
  throw new AppError(400, 'NATIVE_TRANSFER_FILE_INVALID');
};
const imagePath = (hash: string) => `images/${hash}.bin`;
const mediaPath = (hash: string) => `media/${hash}.bin`;
function archiveBytes(metadataBytes: number, images: BinaryImage[], media: BinaryMedia[] = []) {
  return (
    metadataBytes +
    images.reduce(
      (sum, image) => sum + image.bytes + 76 + 2 * Buffer.byteLength(imagePath(image.hash)),
      0
    ) +
    media.reduce(
      (sum, item) => sum + item.bytes + 76 + 2 * Buffer.byteLength(mediaPath(item.hash)),
      0
    ) +
    76 +
    2 * Buffer.byteLength('manifest.json') +
    22
  );
}
const archiveDirectory = (store: Store) => join(uploadDirectory(store.path), 'native-prepared');
const activeArchives = new Set<string>();
function preparedPath(store: Store, id: string) {
  if (!/^[a-f0-9]{32}$/u.test(id)) invalid();
  return join(archiveDirectory(store), id);
}

export function deletePreparedArchive(store: Store, id: string): void {
  const directory = preparedPath(store, id);
  if (activeArchives.has(directory)) return;
  try {
    if (lstatSync(directory).isDirectory()) rmSync(directory, { recursive: true, force: true });
  } catch {}
}

export function exportNativeArchive(
  store: Store,
  resources: PreparedNativeTransferFile,
  backup?: ArchiveBackup
) {
  validatePreparedNativeTransfer(resources);
  const hashes = new Set(resources.images.map((image) => image.hash));
  const mediaHashes = new Set((resources.media ?? []).map((item) => item.hash));
  const optionalImageHashes = new Set<string>();
  const optionalMediaHashes = new Set<string>();
  for (const copy of backup?.chats ?? []) {
    validatePortableWorkControlsState(copy.state as Record<string, unknown>);
    if (copy.state.rootWorkState !== undefined) {
      validatePortableWorkState(copy.state.rootWorkState);
    }
    for (const message of copy.state.messages ?? []) {
      if (message.workState !== undefined) {
        validatePortableWorkState(message.workState);
      }
    }
    for (const entry of copy.transcript.entries)
      for (const image of entry.requestImages ?? []) {
        hashes.add(image.hash);
        hashes.add(image.input.hash);
      }
    for (const image of copy.illustrations) {
      if (!/^archive:[a-f0-9]{64}$/u.test(image.base64)) invalid();
      hashes.add(image.base64.slice(8));
    }
    if (copy.state.illustrationReferences)
      for (const image of checkedPortableIllustrationReferences(copy.state.illustrationReferences)
        .images) {
        if (!/^archive:[a-f0-9]{64}$/u.test(image.base64)) invalid();
        hashes.add(image.base64.slice(8));
      }
    for (const entry of [
      ...copy.transcript.entries,
      ...(copy.state.messages ?? []).map((message) => ({
        text: JSON.stringify(message),
        translation: null,
      })),
    ])
      for (const value of [entry.text, entry.translation ?? ''])
        for (const match of value.matchAll(/\/api\/package-image-blobs\/([a-f0-9]{64})/gu))
          hashes.add(match[1]);
    const optionalRefs = collectChatCopyOptionalBlobHashes(copy);
    for (const hash of optionalRefs.imageHashes) optionalImageHashes.add(hash);
    for (const hash of optionalRefs.mediaHashes) optionalMediaHashes.add(hash);
  }
  if (hashes.size > RISU_AGGREGATE_IMAGES_MAX) invalid();
  const releaseBackupRead = store.beginBackupRead();
  const releaseBlobHold = store.holdBlobUnlinks();
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(store.path, { readOnly: true });
    const readerDb = db;
    readerDb.exec('BEGIN');
    const query = readerDb.prepare('SELECT mime,bytes,byte_length FROM image_blobs WHERE hash=?');
    for (const hash of optionalImageHashes) {
      if (query.get(hash)) hashes.add(hash);
    }
    const mediaQuery = readerDb.prepare(
      'SELECT kind,mime,bytes,byte_length FROM media_blobs WHERE hash=?'
    );
    for (const hash of optionalMediaHashes) {
      if (mediaQuery.get(hash)) mediaHashes.add(hash);
    }
    if (hashes.size > RISU_AGGREGATE_IMAGES_MAX || mediaHashes.size > 1000) invalid();
    const images = [...hashes].map((hash) => {
      const row = query.get(hash) as
        | { mime: string; bytes: Uint8Array | null; byte_length: number | null }
        | undefined;
      if (!row) invalid();
      const byteLength = readExternalBlobSize(readerDb, hash, row!.bytes, row!.byte_length);
      if (byteLength === null) invalid();
      return { hash, mime: row!.mime as BinaryImage['mime'], bytes: byteLength! };
    });
    const media = [...mediaHashes].map((hash) => {
      const row = mediaQuery.get(hash) as
        | {
            kind: BinaryMedia['kind'];
            mime: string;
            bytes: Uint8Array | null;
            byte_length: number | null;
          }
        | undefined;
      if (!row) invalid();
      const byteLength = readExternalBlobSize(readerDb, hash, row!.bytes, row!.byte_length);
      if (byteLength === null) invalid();
      return {
        hash,
        kind: row!.kind,
        mime: row!.mime as BinaryMedia['mime'],
        bytes: byteLength!,
      };
    });
    const manifest: NativeArchiveManifest = {
      format: NATIVE_ARCHIVE_FORMAT,
      version: NATIVE_ARCHIVE_VERSION,
      kind: backup ? 'chat' : 'resources',
      resources: {
        ...resources,
        // Uikobo's existing archive reader dereferences defaultPolicy. Keep that
        // projection local to the wire format. An empty policy also marks new exports.
        contents: resources.contents.map((entry) => {
          if (!isNativeWorkContent(entry.source)) return entry;
          const { work } = entry.source;
          return {
            ...entry,
            source: {
              ...entry.source,
              work: {
                ...work,
                policy: work.policy ?? {},
                defaultPolicy: resolveCreativePolicy(undefined, work.policy),
              },
            },
          };
        }),
      },
      images,
      ...(media.length > 0 ? { media } : {}),
      ...(backup ? { backup } : {}),
    };
    const metadata = Buffer.from(JSON.stringify(manifest));
    const estimated = archiveBytes(metadata.length, images, media);
    if (metadata.length > NATIVE_ARCHIVE_METADATA_MAX_BYTES || estimated > NATIVE_ARCHIVE_MAX_BYTES)
      throw new AppError(413, 'NATIVE_TRANSFER_EXPORT_TOO_LARGE', {
        maxBytes: NATIVE_ARCHIVE_MAX_BYTES,
      });
    const entries = [
      { name: 'manifest.json', read: () => metadata },
      ...images.map((image) => ({
        name: imagePath(image.hash),
        read: () => {
          const bytes = readImage(readerDb, image.hash).bytes;
          if (bytes.byteLength !== image.bytes || sha256Hex(bytes) !== image.hash) {
            throw new AppError(500, 'NATIVE_TRANSFER_BLOB_CORRUPT');
          }
          return bytes;
        },
      })),
      ...media.map((item) => ({
        name: mediaPath(item.hash),
        read: () => {
          const bytes = readMediaBlob(readerDb, item.hash).bytes;
          if (bytes.byteLength !== item.bytes || sha256Hex(bytes) !== item.hash) {
            throw new AppError(500, 'NATIVE_TRANSFER_BLOB_CORRUPT');
          }
          return bytes;
        },
      })),
    ];
    const stream = nativeArchiveStream(entries);
    let closed = false;
    const close = () => {
      if (!closed) {
        closed = true;
        try {
          readerDb.close();
        } finally {
          releaseBlobHold();
          releaseBackupRead();
        }
      }
    };
    stream.once('close', close);
    stream.once('end', close);
    stream.once('error', close);
    return stream;
  } catch (error) {
    try {
      db?.close();
    } finally {
      releaseBlobHold();
      releaseBackupRead();
    }
    throw error;
  }
}

export function prunePreparedArchives(store: Store) {
  const directory = archiveDirectory(store);
  if (!existsSync(directory)) return;
  for (const name of readdirSync(directory)) {
    if (!/^[a-f0-9]{32}$/u.test(name) || activeArchives.has(join(directory, name))) continue;
    const path = join(directory, name);
    try {
      const info = lstatSync(path);
      if (info.isDirectory() && info.mtimeMs < Date.now() - UPLOAD_MAX_AGE_MS)
        rmSync(path, { recursive: true, force: true });
    } catch {}
  }
}

export async function prepareNativeArchive(
  store: Store,
  uploadId: string,
  kind: 'resources' | 'chat',
  signal?: AbortSignal
) {
  if (!/^[a-f0-9]{32}$/u.test(uploadId)) invalid();
  const source = join(uploadDirectory(store.path), `${uploadId}.bin`);
  const id = randomBytes(16).toString('hex'),
    directory = preparedPath(store, id);
  const release = acquireImportPreparation(signal);
  let fd: number | undefined;
  let completed = false;
  try {
    prunePreparedArchives(store);
    checkImportPreparation(signal);
    if (!existsSync(source)) throw new AppError(404, 'UPLOAD_NOT_FOUND');
    fd = openSync(source, 'r');
    mkdirSync(directory, { recursive: true });
    activeArchives.add(directory);
    const read = (offset: number, length: number) => {
      checkImportPreparation(signal);
      const result = Buffer.alloc(length);
      if (readSync(fd!, result, 0, length, offset) !== length) invalid();
      return result;
    };
    const members = readNativeArchive(statSync(source).size, read);
    let value: unknown;
    try {
      value = JSON.parse(members.get('manifest.json')!().toString('utf8'));
    } catch {
      invalid();
    }
    const raw = record(value);
    if (
      raw.format === NATIVE_ARCHIVE_FORMAT &&
      typeof raw.version === 'number' &&
      Number.isSafeInteger(raw.version) &&
      raw.version > NATIVE_ARCHIVE_VERSION
    ) {
      throw new AppError(400, 'NATIVE_TRANSFER_UNSUPPORTED_VERSION');
    }
    fields(raw, ['format', 'version', 'kind', 'resources', 'images', 'media', 'backup']);
    if (
      raw.format !== NATIVE_ARCHIVE_FORMAT ||
      raw.version !== NATIVE_ARCHIVE_VERSION ||
      raw.kind !== kind ||
      !Array.isArray(raw.images) ||
      raw.images.length > RISU_AGGREGATE_IMAGES_MAX ||
      (raw.media !== undefined && (!Array.isArray(raw.media) || raw.media.length > 1000))
    )
      invalid();
    const manifest = raw as NativeArchiveManifest;
    if (
      manifest.backup &&
      typeof manifest.backup === 'object' &&
      !Array.isArray(manifest.backup) &&
      manifest.backup.format === CHAT_BACKUP_FORMAT &&
      typeof manifest.backup.version === 'number' &&
      Number.isSafeInteger(manifest.backup.version) &&
      manifest.backup.version > CHAT_BACKUP_VERSION
    ) {
      throw new AppError(400, 'NATIVE_TRANSFER_UNSUPPORTED_VERSION');
    }
    const rawMedia = manifest.media ?? [];
    const initialResources = validatePreparedNativeTransfer(manifest.resources);
    manifest.resources = initialResources.file;
    if (
      (kind === 'chat') !== !!manifest.backup ||
      members.size !== manifest.images.length + rawMedia.length + 1
    )
      invalid();
    if (manifest.backup) {
      const backup = record(manifest.backup);
      if (
        backup.format === CHAT_BACKUP_FORMAT &&
        typeof backup.version === 'number' &&
        Number.isSafeInteger(backup.version) &&
        backup.version > CHAT_BACKUP_VERSION
      ) {
        throw new AppError(400, 'NATIVE_TRANSFER_UNSUPPORTED_VERSION');
      }
      fields(backup, ['format', 'version', 'createdAt', 'title', 'chats', 'notices']);
      if (
        backup.format !== CHAT_BACKUP_FORMAT ||
        backup.version !== CHAT_BACKUP_VERSION ||
        typeof backup.createdAt !== 'string' ||
        typeof backup.title !== 'string' ||
        !Array.isArray(backup.chats) ||
        !backup.chats.length
      )
        invalid();
      for (const rawCopy of backup.chats) {
        const copy = record(rawCopy);
        fields(copy, ['transcript', 'state', 'illustrations']);
        validateChatTranscript(copy.transcript);
        const state = record(copy.state);
        if (state.illustrationReferences !== undefined)
          checkedPortableIllustrationReferences(state.illustrationReferences);
        try {
          validatePortableWorkControlsState(state);
          if (state.rootWorkState !== undefined) {
            validatePortableWorkState(state.rootWorkState);
          }
          if (Array.isArray(state.messages)) {
            for (const msg of state.messages) {
              if (
                msg &&
                typeof msg === 'object' &&
                'workState' in msg &&
                (msg as { workState?: unknown }).workState !== undefined
              ) {
                validatePortableWorkState((msg as { workState?: unknown }).workState);
              }
            }
          }
        } catch {
          invalid();
        }
        validateChatVariableState(state.variables);
        if (!Array.isArray(state.checkpoints) || !Array.isArray(copy.illustrations)) invalid();
        for (const checkpoint of state.checkpoints)
          if (checkpoint !== null) validateChatVariableState(checkpoint);
      }
    }
    const converted = new Map<string, BinaryImage>(),
      blobs = new Map<string, PreparedBundleImage>();
    let total = 0;
    let imageBytesTotal = 0;
    for (const item of manifest.images) {
      checkImportPreparation(signal);
      const descriptor = record(item);
      fields(descriptor, ['hash', 'mime', 'bytes']);
      if (
        !/^[a-f0-9]{64}$/u.test(descriptor.hash) ||
        converted.has(descriptor.hash) ||
        !Number.isSafeInteger(descriptor.bytes) ||
        descriptor.bytes <= 0
      )
        invalid();
      const get = members.get(imagePath(descriptor.hash));
      if (!get) invalid();
      const bytes = get!();
      if (
        bytes.length !== descriptor.bytes ||
        createHash('sha256').update(bytes).digest('hex') !== descriptor.hash
      )
        invalid();
      const processed = await processImage(bytes);
      checkImportPreparation(signal);
      const image = { hash: processed.hash, mime: processed.mime, bytes: processed.bytes.length };
      converted.set(descriptor.hash, image);
      if (!blobs.has(image.hash)) {
        total += image.bytes;
        imageBytesTotal += image.bytes;
        if (total > NATIVE_ARCHIVE_MAX_BYTES)
          throw new AppError(413, 'NATIVE_TRANSFER_IMPORT_TOO_LARGE', {
            maxBytes: NATIVE_ARCHIVE_MAX_BYTES,
          });
        const path = join(directory, `${image.hash}.bin`);
        writeFileSync(path, processed.bytes);
        blobs.set(image.hash, { ...image, path });
      }
    }
    const mediaBlobs = new Map<string, PreparedBundleMedia>();
    for (const item of rawMedia) {
      checkImportPreparation(signal);
      const descriptor = record(item);
      fields(descriptor, ['hash', 'kind', 'mime', 'bytes']);
      if (
        !/^[a-f0-9]{64}$/u.test(descriptor.hash) ||
        mediaBlobs.has(descriptor.hash) ||
        !Number.isSafeInteger(descriptor.bytes) ||
        descriptor.bytes <= 0
      )
        invalid();
      const get = members.get(mediaPath(descriptor.hash));
      if (!get) invalid();
      const bytes = get!();
      if (bytes.length !== descriptor.bytes) invalid();
      let validated: ReturnType<typeof validatePackageMediaBytes>;
      try {
        validated = validatePackageMediaBytes(descriptor.kind, descriptor.mime, bytes);
      } catch {
        invalid();
      }
      if (validated!.hash !== descriptor.hash) invalid();
      total += validated!.bytes.length;
      if (total > NATIVE_ARCHIVE_MAX_BYTES)
        throw new AppError(413, 'NATIVE_TRANSFER_IMPORT_TOO_LARGE', {
          maxBytes: NATIVE_ARCHIVE_MAX_BYTES,
        });
      const path = join(directory, `${validated!.hash}.media.bin`);
      writeFileSync(path, validated!.bytes);
      mediaBlobs.set(validated!.hash, {
        hash: validated!.hash,
        kind: validated!.kind,
        mime: validated!.mime,
        bytes: validated!.bytes.length,
        path,
      });
    }
    const resourceMediaList = manifest.resources.media ?? [];
    if (
      (kind === 'resources' && mediaBlobs.size !== resourceMediaList.length) ||
      resourceMediaList.some((item) => {
        const found = mediaBlobs.get(item.hash);
        return !found || found.kind !== item.kind || found.mime !== item.mime;
      })
    ) {
      invalid();
    }
    const rewriteResourceBlobUrl = (value: string) =>
      value.replace(/\/api\/package-image-blobs\/([a-f0-9]{64})/gu, (url, hash: string) => {
        const image = converted.get(hash);
        return image ? `/api/package-image-blobs/${image.hash}` : url;
      });
    for (const entry of manifest.resources.contents) {
      const entryImages = contentImages(entry.source);
      for (const image of entryImages) {
        const blob = converted.get(image.blobHash);
        if (!blob) invalid();
        image.blobHash = blob!.hash;
        image.mime = blob!.mime;
      }
      if (isNativePersonaContent(entry.source)) {
        entry.source.persona.profileMd = rewriteResourceBlobUrl(entry.source.persona.profileMd);
        for (const doc of entry.source.persona.documents ?? []) {
          doc.textMd = rewriteResourceBlobUrl(doc.textMd);
        }
      } else if (isNativeModuleContent(entry.source)) {
        for (const doc of entry.source.module.documents) {
          doc.textMd = rewriteResourceBlobUrl(doc.textMd);
        }
      } else if (isNativeWorkContent(entry.source)) {
        entry.source.work = mapNativeWorkPortableTexts(
          entry.source.work,
          rewriteResourceBlobUrl
        ).work;
        if (entry.source.work.views?.length) {
          entry.source.work.views = entry.source.work.views.map((view) => ({
            ...view,
            ...(view.css !== undefined ? { css: rewriteResourceBlobUrl(view.css) } : {}),
          }));
        }
        const workCss = entry.source.work.presentation?.css;
        if (workCss) {
          if (workCss.readerCss !== undefined) {
            workCss.readerCss = rewriteResourceBlobUrl(workCss.readerCss);
          }
          if (workCss.viewCss !== undefined) {
            workCss.viewCss = rewriteResourceBlobUrl(workCss.viewCss);
          }
        }
        // Restrict source rewriting to packaged images during archive conversion.
        // Ordinary saves must leave workspace URL literals in code untouched.
        for (const mod of entry.source.work.scripts?.modules ?? []) {
          mod.source = rewriteResourceBlobUrl(mod.source);
        }
      }
      if (entry.narrativeGraph) {
        entry.narrativeGraph = JSON.parse(
          rewriteResourceBlobUrl(JSON.stringify(entry.narrativeGraph))
        );
      }
    }
    const resourceHashes = new Set(manifest.resources.images.map((image) => image.hash));
    manifest.resources.images = [
      ...new Map(
        [...(kind === 'chat' ? converted.keys() : resourceHashes)].map((hash) => {
          const image = converted.get(hash);
          if (!image) invalid();
          return [
            image!.hash,
            { id: image!.hash, revision: 1 as const, hash: image!.hash, mime: image!.mime },
          ] as const;
        })
      ).values(),
    ];
    if (manifest.backup)
      for (const copy of manifest.backup.chats) {
        remapTranscriptRequestImages(copy.transcript, (hash) => {
          const image = converted.get(hash);
          if (!image) invalid();
          return image!.hash;
        });
        const rewrite = (value: string) =>
          value.replace(/\/api\/package-image-blobs\/([a-f0-9]{64})/gu, (url, hash: string) => {
            const image = converted.get(hash);
            if (!image) invalid();
            return image ? `/api/package-image-blobs/${image.hash}` : url;
          });
        const preHashes = copy.transcript.entries.map((entry) => sha256Hex(entry.text));
        for (const entry of copy.transcript.entries) {
          entry.text = rewrite(entry.text);
          if (entry.translation !== null) entry.translation = rewrite(entry.translation);
        }
        const postHashes = copy.transcript.entries.map((entry) => sha256Hex(entry.text));
        if (copy.state.messages)
          copy.state.messages = JSON.parse(rewrite(JSON.stringify(copy.state.messages)));
        const rewriteOptionalBlob = (value: string) =>
          value.replace(/\/api\/package-image-blobs\/([a-f0-9]{64})/gu, (url, hash: string) => {
            const image = converted.get(hash);
            return image ? `/api/package-image-blobs/${image.hash}` : url;
          });
        if (copy.state.rootWorkState !== undefined) {
          copy.state.rootWorkState = mapJsonStrings(copy.state.rootWorkState, rewriteOptionalBlob);
        }
        if (copy.state.rootWorkControls !== undefined) {
          copy.state.rootWorkControls = mapJsonStrings(
            copy.state.rootWorkControls,
            rewriteOptionalBlob
          );
        }
        if (copy.state.workSession !== undefined) {
          copy.state.workSession = mapJsonStrings(copy.state.workSession, rewriteOptionalBlob);
        }
        if (Array.isArray(copy.state.narrativeLedger) && copy.state.narrativeLedger.length) {
          copy.state.narrativeLedger = copy.state.narrativeLedger.map((ev) => ({
            ...ev,
            ...(ev.sourceTextHash !== undefined
              ? {
                  sourceTextHash:
                    ev.atSceneIndex !== null && ev.sourceTextHash === preHashes[ev.atSceneIndex]
                      ? postHashes[ev.atSceneIndex]
                      : ev.sourceTextHash,
                }
              : {}),
            payload:
              ev && typeof ev === 'object' && ev.payload && typeof ev.payload === 'object'
                ? mapLedgerPayloadTexts(ev.payload, rewriteOptionalBlob)
                : ev.payload,
          }));
        }
        for (const image of copy.illustrations) {
          if (!/^archive:[a-f0-9]{64}$/u.test(image.base64)) invalid();
          const blob = converted.get(image.base64.slice(8));
          if (!blob) invalid();
          image.base64 = `archive:${blob!.hash}`;
          image.mime = 'image/webp';
        }
        if (copy.state.illustrationReferences)
          for (const image of checkedPortableIllustrationReferences(
            copy.state.illustrationReferences
          ).images) {
            if (!/^archive:[a-f0-9]{64}$/u.test(image.base64)) invalid();
            const blob = converted.get(image.base64.slice(8));
            if (!blob) invalid();
            image.base64 = `archive:${blob!.hash}`;
            image.mime = blob!.mime;
          }
      }
    manifest.images = [...blobs.values()].map(({ path: _path, ...image }) => image);
    if (mediaBlobs.size > 0) {
      manifest.media = [...mediaBlobs.values()].map(({ path: _path, ...item }) => item);
      if (kind === 'chat') {
        manifest.resources.media = [...mediaBlobs.values()].map((item) => ({
          id: item.hash,
          revision: 1 as const,
          hash: item.hash,
          kind: item.kind,
          mime: item.mime,
        }));
        if (manifest.resources.version < NATIVE_TRANSFER_VERSION_V6) {
          manifest.resources.version = NATIVE_TRANSFER_VERSION_V6;
        }
      }
    } else {
      delete manifest.media;
    }
    const metadataBytes = Buffer.byteLength(JSON.stringify(manifest));
    if (
      metadataBytes > NATIVE_ARCHIVE_METADATA_MAX_BYTES ||
      archiveBytes(metadataBytes, manifest.images, manifest.media ?? []) > NATIVE_ARCHIVE_MAX_BYTES
    )
      throw new AppError(413, 'NATIVE_TRANSFER_IMPORT_TOO_LARGE', {
        maxBytes: NATIVE_ARCHIVE_MAX_BYTES,
      });
    const checked = validatePreparedNativeTransfer(manifest.resources);
    manifest.resources = checked.file;
    const warnings = [...initialResources.warnings];
    const seenWarnings = new Set(
      warnings.map((warning) => `${warning.code}\0${warning.key}\0${warning.message}`)
    );
    for (const warning of checked.warnings) {
      const signature = `${warning.code}\0${warning.key}\0${warning.message}`;
      if (!seenWarnings.has(signature)) {
        seenWarnings.add(signature);
        warnings.push(warning);
      }
    }
    const images = [...blobs.values()];
    const stagedMedia = [...mediaBlobs.values()];
    const preview: NativeTransferPrepare = {
      digest: bundleDigest(manifest),
      entries: checked.entries,
      warnings,
      summary: {
        contents: manifest.resources.contents.length,
        prompts: manifest.resources.prompts.length,
        combinations: manifest.resources.prompts.reduce(
          (sum, item) => sum + item.combinations.length,
          0
        ),
        images: images.length,
        imageBytes: imageBytesTotal,
      },
    };
    const prepared: PreparedArchive = {
      manifest,
      images,
      ...(stagedMedia.length > 0 ? { media: stagedMedia } : {}),
      preview,
      createdAt: Date.now(),
    };
    checkImportPreparation(signal);
    writeFileSync(join(directory, 'prepared.json'), JSON.stringify(prepared));
    completed = true;
    return {
      preparedId: id,
      ...preview,
      ...(manifest.backup
        ? {
            backup: {
              title: manifest.backup.title,
              chats: manifest.backup.chats.length,
              sources: manifest.backup.chats.reduce(
                (sum, chat) => sum + chat.transcript.entries.length,
                0
              ),
            },
          }
        : {}),
    };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  } finally {
    try {
      if (fd !== undefined) closeSync(fd);
    } finally {
      activeArchives.delete(directory);
      release();
      if (completed) {
        try {
          deleteUpload(store.path, uploadId);
        } catch {}
      }
    }
  }
}

export async function prepareNativeArchiveRequest(
  store: Store,
  uploadId: string,
  reply: FastifyReply,
  kind: 'resources' | 'chat'
) {
  const abort = new AbortController();
  const closed = () => {
    if (!reply.raw.writableFinished) abort.abort();
  };
  reply.raw.once('close', closed);
  try {
    return await prepareNativeArchive(store, uploadId, kind, abort.signal);
  } finally {
    reply.raw.removeListener('close', closed);
  }
}

export function readPreparedArchive(
  store: Store,
  id: string,
  digest: string,
  kind: 'resources' | 'chat'
): PreparedArchive {
  const directory = preparedPath(store, id),
    path = join(directory, 'prepared.json');
  if (!existsSync(path)) throw new AppError(410, 'NATIVE_TRANSFER_EXPIRED');
  const result = JSON.parse(readFileSync(path, 'utf8')) as PreparedArchive;
  if (result.createdAt < Date.now() - UPLOAD_MAX_AGE_MS)
    throw new AppError(410, 'NATIVE_TRANSFER_EXPIRED');
  if (result.manifest.kind !== kind || bundleDigest(result.manifest) !== digest)
    throw new AppError(409, 'NATIVE_TRANSFER_DRAFT_CHANGED');
  result.images = result.images.map((image) => ({
    ...image,
    path: join(directory, `${image.hash}.bin`),
  }));
  if (result.media?.length) {
    result.media = result.media.map((item) => ({
      ...item,
      path: join(directory, `${item.hash}.media.bin`),
    }));
  }
  return result;
}

export function applyNativeArchive(store: Store, input: ApplyNativeArchive) {
  const { preparedId: id, digest } = input,
    key = `archive:${input.idempotencyKey}`;
  const command = bundleDigest({ id, digest, modelBindings: [] });
  const result = store.transaction(() => {
    const prior = readImportReceipt<NativeTransferReceipt>(store, key, command);
    if (prior) return { ...prior, created: false };
    const prepared = readPreparedArchive(store, id, digest, 'resources');
    const receipt = importPreparedResourceBundle(
      store,
      prepared.manifest.resources,
      prepared.images,
      { idempotencyKey: `resources:${key}` },
      undefined,
      prepared.media ?? []
    );
    const result = { ...receipt, digest };
    saveImportReceipt(store, key, command, result);
    return result;
  });
  deletePreparedArchive(store, id);
  return result;
}
