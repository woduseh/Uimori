import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChatBackupImport } from '../../core/chat-backup.js';
import { NATIVE_ARCHIVE_FORMAT, NATIVE_ARCHIVE_VERSION } from '../../core/native-transfer.js';
import type { PreparedNativeTransferFile } from '../../core/native-transfer-validation.js';
import {
  exportChatBackupArchive,
  importChatBackupArchiveRequest,
} from '../../server/chat/chat-backup.js';
import { readImage } from '../../server/illustration/image-storage.js';
import {
  type ArchiveBackup,
  exportNativeArchive,
  prepareNativeArchive,
} from '../../server/library/native-transfer-archive.js';
import { nativeArchiveStream } from '../../server/library/native-transfer-archive-codec.js';
import { uploadDirectory } from '../../server/library/uploads.js';
import type { Store } from '../../server/store.js';

export async function collectArchiveBytes(stream: AsyncIterable<unknown>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

export function stageArchiveBytes(store: Store, bytes: Buffer): string {
  const id = randomBytes(16).toString('hex');
  mkdirSync(uploadDirectory(store.path), { recursive: true });
  writeFileSync(join(uploadDirectory(store.path), `${id}.bin`), bytes);
  return id;
}

export async function importChatArchiveBytes(
  target: Store,
  archive: Buffer,
  idempotencyKey: string
): Promise<ChatBackupImport> {
  const uploadId = stageArchiveBytes(target, archive);
  const preview = await prepareNativeArchive(target, uploadId, 'chat');
  return importChatBackupArchiveRequest(target, {
    preparedId: preview.preparedId,
    digest: preview.digest,
    idempotencyKey,
  });
}

export async function roundTripChatArchive(
  source: Store,
  target: Store,
  chatId: string,
  idempotencyKey: string
): Promise<ChatBackupImport> {
  const archive = await collectArchiveBytes(exportChatBackupArchive(source, chatId));
  return importChatArchiveBytes(target, archive, idempotencyKey);
}

export async function importExportedChatArchive(
  source: Store,
  target: Store,
  resources: PreparedNativeTransferFile,
  backup: ArchiveBackup,
  idempotencyKey: string
): Promise<ChatBackupImport> {
  const archive = await collectArchiveBytes(exportNativeArchive(source, resources, backup));
  return importChatArchiveBytes(target, archive, idempotencyKey);
}

export async function importCraftedChatArchive(
  target: Store,
  {
    resources,
    backup,
    source,
    images,
  }: {
    resources: PreparedNativeTransferFile;
    backup: ArchiveBackup | Record<string, unknown>;
    source?: Store;
    images?: { hash: string; mime: string; bytes: Buffer }[];
  },
  idempotencyKey: string
): Promise<ChatBackupImport> {
  const resolvedImages =
    images ??
    (source
      ? resources.images.map((image) => {
          const loaded = readImage(source.db, image.hash);
          return { hash: image.hash, mime: loaded.mime, bytes: loaded.bytes };
        })
      : []);
  const manifest = {
    format: NATIVE_ARCHIVE_FORMAT,
    version: NATIVE_ARCHIVE_VERSION,
    kind: 'chat' as const,
    resources,
    images: resolvedImages.map(({ hash, mime, bytes }) => ({ hash, mime, bytes: bytes.length })),
    backup,
  };
  const archive = await collectArchiveBytes(
    nativeArchiveStream([
      { name: 'manifest.json', read: () => Buffer.from(JSON.stringify(manifest)) },
      ...resolvedImages.map(({ hash, bytes }) => ({
        name: `images/${hash}.bin`,
        read: () => bytes,
      })),
    ])
  );
  return importChatArchiveBytes(target, archive, idempotencyKey);
}
