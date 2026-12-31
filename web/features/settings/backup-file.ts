import { legacyWorkPolicyWarning } from '../../../core/native-work-policy-compat.js';
import { isNativeWorkContent } from '../../../core/content-model.js';
import { UiError } from '../../lib/ui-error.js';
import { apiBinary } from '../../lib/api.js';
import { parseJsonInput, readJsonFile } from '../../lib/json-input.js';
import {
  CHAT_BACKUP_FORMAT,
  CHAT_BACKUP_MAX_BYTES,
  type ChatBackup,
} from '../../../core/chat-backup.js';
import {
  NATIVE_ARCHIVE_MAX_BYTES,
  NATIVE_ARCHIVE_METADATA_MAX_BYTES,
} from '../../../core/native-archive.js';
import { NATIVE_TRANSFER_FORMAT, type NativeTransferFile } from '../../../core/native-transfer.js';

export type BackupFileContents =
  | { kind: 'database' }
  | { kind: 'resources' | 'chat'; archive: true }
  | { kind: 'resources'; archive: false; file: NativeTransferFile }
  | { kind: 'chat'; archive: false; backup: ChatBackup };
const invalid = (): never => {
  throw new UiError('Uimori 자료 백업, 채팅 백업 또는 전체 작업실 백업 파일을 선택해 주세요.');
};
const decoder = new TextDecoder();

export function uploadBackupArchive(file: File, signal?: AbortSignal) {
  return apiBinary<{ uploadId: string }>('/uploads?purpose=backup', file, signal);
}

export async function inspectBackupFile(file: File): Promise<BackupFileContents> {
  const signature = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  if (decoder.decode(signature) === 'SQLite format 3\0') return { kind: 'database' };
  if (file.size > NATIVE_ARCHIVE_MAX_BYTES)
    throw new UiError(
      `백업은 ${Math.round(NATIVE_ARCHIVE_MAX_BYTES / 1024 / 1024 / 1024)}GiB 이하 파일을 사용해 주세요.`
    );
  if (signature.length >= 4 && new DataView(signature.buffer).getUint32(0, true) === 0x04034b50) {
    if (file.size < 22) invalid();
    const end = new DataView(await file.slice(file.size - 22).arrayBuffer());
    if (end.getUint32(0, true) !== 0x06054b50) invalid();
    const count = end.getUint16(10, true),
      size = end.getUint32(12, true),
      start = end.getUint32(16, true);
    if (start + size !== file.size - 22 || size > NATIVE_ARCHIVE_METADATA_MAX_BYTES) invalid();
    const central = new DataView(await file.slice(start, start + size).arrayBuffer());
    let cursor = 0;
    for (let index = 0; index < count; index++) {
      if (cursor + 46 > central.byteLength || central.getUint32(cursor, true) !== 0x02014b50)
        invalid();
      const length = central.getUint16(cursor + 28, true),
        extra = central.getUint16(cursor + 30, true),
        comment = central.getUint16(cursor + 32, true);
      if (cursor + 46 + length + extra + comment > central.byteLength) invalid();
      const name = decoder.decode(new Uint8Array(central.buffer, cursor + 46, length));
      if (name === 'manifest.json') {
        const bytes = central.getUint32(cursor + 24, true),
          offset = central.getUint32(cursor + 42, true);
        if (
          central.getUint16(cursor + 10, true) !== 0 ||
          bytes > NATIVE_ARCHIVE_METADATA_MAX_BYTES ||
          offset + 30 > start
        )
          invalid();
        const local = new DataView(await file.slice(offset, offset + 30).arrayBuffer());
        const dataStart = offset + 30 + local.getUint16(26, true) + local.getUint16(28, true);
        if (local.getUint32(0, true) !== 0x04034b50 || dataStart + bytes > start) invalid();
        const manifest = parseJsonInput(
          await file.slice(dataStart, dataStart + bytes).text(),
          'Uimori 자료 백업, 채팅 백업 또는 전체 작업실 백업 파일을 선택해 주세요.'
        ) as { format?: unknown; version?: unknown; kind?: unknown } | null;
        const kind = manifest?.kind;
        if (
          manifest?.format !== 'uimori-archive' ||
          manifest.version !== 1 ||
          (kind !== 'resources' && kind !== 'chat')
        )
          return invalid();
        return { kind, archive: true };
      }
      cursor += 46 + length + extra + comment;
    }
    return invalid();
  }
  if (file.size > CHAT_BACKUP_MAX_BYTES)
    throw new UiError('JSON 백업은 256MiB 이하 파일을 사용해 주세요.');
  const value = await readJsonFile(
    file,
    '백업 파일의 형식을 읽지 못했어요. 원본 파일을 확인해 주세요.'
  );
  if (!value || typeof value !== 'object') return invalid();
  const format = (value as { format?: unknown }).format;
  if (format === NATIVE_TRANSFER_FORMAT)
    return { kind: 'resources', archive: false, file: value as NativeTransferFile };
  if (format === CHAT_BACKUP_FORMAT)
    return { kind: 'chat', archive: false, backup: value as ChatBackup };
  return invalid();
}

// JSON chat backups are inspected locally. Avoid uploading the entire resource
// bundle twice just to display the same policy notice as an archive preview.
export function chatBackupPolicyWarning(backup: ChatBackup): string | undefined {
  if (!Array.isArray(backup.resources?.contents)) return;
  for (const entry of backup.resources.contents) {
    if (!isNativeWorkContent(entry?.source)) continue;
    const message = legacyWorkPolicyWarning(entry.source.work);
    if (message) return message;
  }
}
