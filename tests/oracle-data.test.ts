import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { sha256Hex } from '../core/sha256.js';
import { Store } from '../server/store.js';
import { blobFilePath, blobStoreDir } from '../server/db/blob-store.js';
import { storeImage } from '../server/illustration/image-storage.js';
import { chatWithSource } from './fixtures/story.js';
import { copyStoppedData, restoreData } from '../scripts/oracle-data.mjs';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test('copyStoppedData preserves symlinks verbatim without dereferencing external targets', () => {
  const root = mkdtempSync(join(tmpdir(), 'uimori-oracle-data-'));
  tempDirs.push(root);
  const src = join(root, 'src');
  const dst = join(root, 'dst');
  workspace(src, 'Symlink fixture');

  const shimDir = join(src, 'acp-home', '.codex', 'tmp', 'arg0');
  mkdirSync(shimDir, { recursive: true });
  writeFileSync(join(shimDir, 'marker.txt'), 'ok', 'utf8');
  const linkPath = join(shimDir, 'apply_patch');
  let symlinkCreated = false;
  try {
    symlinkSync('/nonexistent/read-only/codex-binary', linkPath);
    symlinkCreated = true;
  } catch {
    // Windows without Developer Mode may disallow file symlinks; still verify normal copy.
  }

  const result = copyStoppedData(src, dst);
  expect(result).toEqual({ copied: true, integrity: 'ok' });

  if (symlinkCreated) {
    const copiedLink = join(dst, 'acp-home', '.codex', 'tmp', 'arg0', 'apply_patch');
    expect(lstatSync(copiedLink).isSymbolicLink()).toBe(true);
    expect(readlinkSync(copiedLink)).toBe('/nonexistent/read-only/codex-binary');
  }
});

function workspace(directory: string, title: string) {
  const file = join(directory, 'uimori.sqlite');
  const store = new Store(file);
  try {
    const { source, chat } = chatWithSource(store, title);
    const bytes = Buffer.from(title);
    const hash = sha256Hex(bytes);
    storeImage(store.db, { hash, bytes, mime: 'image/png' });
    return { file, chat, source, bytes, blob: blobFilePath(blobStoreDir(file), hash) };
  } finally {
    store.close();
  }
}

test.each(['missing', 'same-size corruption'])(
  'restore rejects %s before replacing the current database or files',
  (problem) => {
    const root = mkdtempSync(join(tmpdir(), 'uimori-restore-'));
    tempDirs.push(root);
    const src = join(root, 'prior');
    const dst = join(root, 'current');
    const backup = workspace(src, 'Backup');
    const current = workspace(dst, 'Current');
    const before = sha256Hex(readFileSync(current.file));
    const files = readdirSync(dst);
    if (problem === 'missing') rmSync(backup.blob);
    else writeFileSync(backup.blob, Buffer.alloc(backup.bytes.length));

    expect(() => restoreData(src, dst)).toThrow(/asset/i);
    expect(sha256Hex(readFileSync(current.file))).toBe(before);
    expect(readFileSync(current.blob)).toEqual(current.bytes);
    expect(readdirSync(dst)).toEqual(files);
    expect(() => copyStoppedData(src, join(root, 'copy'))).toThrow(/asset/i);
  }
);

test('restoring stopped data leaves a self-contained working copy', () => {
  const root = mkdtempSync(join(tmpdir(), 'uimori-restore-'));
  tempDirs.push(root);
  const src = join(root, 'prior');
  const dst = join(root, 'current');
  const backup = workspace(src, 'Backup');
  const current = workspace(dst, 'Current');
  expect(restoreData(src, dst).integrity).toBe('ok');
  expect(existsSync(current.blob)).toBe(false);
  rmSync(backup.blob);
  expect(readFileSync(blobFilePath(blobStoreDir(current.file), sha256Hex(backup.bytes)))).toEqual(
    backup.bytes
  );
  const restored = new Store(current.file);
  try {
    expect(restored.chat(backup.chat.id).title).toBe('Backup');
    expect(restored.source(backup.source.id).text).toBe(backup.source.text);
  } finally {
    restored.close();
  }
});
