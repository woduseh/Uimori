import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BackupManifest } from '../../core/backups.js';
import { verifySnapshot } from './backup-service.js';
import { blobStoreDir, copySnapshotBlobs } from './blob-store.js';
import { databaseSchemaVersion } from './database-schema.js';
import { markWorkspaceBackup } from './workspace-backup.js';

export async function restoreBackup(input: string, destination: string) {
  const from = realpathSync(input);
  const folder = lstatSync(from).isDirectory();
  const source = folder ? join(from, 'uimori.sqlite') : from;
  const manifest = join(dirname(source), 'manifest.json');
  if (!lstatSync(source).isFile()) throw new Error('백업 DB 파일을 확인해 주세요.');
  if (
    ['-wal', '-journal'].some(
      (suffix) => lstatSync(source + suffix, { throwIfNoEntry: false })?.size
    )
  )
    throw new Error('기록 중인 변경이 있어요. 실행 중인 DB 대신 완료된 백업을 선택해 주세요.');

  const directory = resolve(destination);
  function requireNewPath() {
    if (lstatSync(directory, { throwIfNoEntry: false }))
      throw new Error('이미 있는 경로예요. 새 복원 폴더를 지정해 주세요.');
  }
  requireNewPath();
  const work = mkdtempSync(join(dirname(directory), '.uimori-restore-'));
  const staging = join(work, 'uimori.sqlite');
  try {
    copyFileSync(source, staging);
    chmodSync(staging, 0o600);
    const verified = await verifySnapshot(staging);
    if (folder || (basename(source) === 'uimori.sqlite' && existsSync(manifest))) {
      const metadata = JSON.parse(readFileSync(manifest, 'utf8')) as BackupManifest;
      if (
        metadata.format !== 'uimori-snapshot-v1' ||
        verified.sha256 !== metadata.sha256 ||
        verified.schema !== metadata.schema ||
        verified.bytes !== metadata.bytes
      )
        throw new Error('백업 정보와 DB가 일치하지 않아요.');
    }
    const copy = new DatabaseSync(staging);
    try {
      databaseSchemaVersion(copy);
      markWorkspaceBackup(copy);
    } finally {
      copy.close();
    }
    await copySnapshotBlobs(staging, source, blobStoreDir(staging));
    requireNewPath();
    renameSync(work, directory);
    return { file: join(directory, 'uimori.sqlite'), schema: verified.schema };
  } catch (error) {
    rmSync(work, { recursive: true, force: true });
    throw error;
  }
}

if (import.meta.main) {
  const [input, destination, ...extra] = process.argv.slice(2);
  try {
    if (!input || !destination || extra.length)
      throw new Error('사용법은 npm run backup:restore -- <백업 파일 또는 폴더> <새 폴더>예요.');
    const { file, schema } = await restoreBackup(input, destination);
    console.log(`스키마 ${schema} 백업 사본을 준비했어요. UIMORI_DB로 지정할 경로는 ${file}예요.`);
  } catch (error) {
    console.error(`복원 사본을 만들지 못했어요. ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
