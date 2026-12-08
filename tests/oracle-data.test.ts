import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, test } from 'vitest';
import { copyStoppedData } from '../scripts/oracle-data.mjs';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test('copyStoppedData preserves symlinks verbatim without dereferencing external targets', () => {
  const root = mkdtempSync(join(tmpdir(), 'uimori-oracle-data-'));
  tempDirs.push(root);
  const src = join(root, 'src');
  const dst = join(root, 'dst');
  mkdirSync(src, { recursive: true });
  const db = new DatabaseSync(join(src, 'uimori.sqlite'));
  db.exec('PRAGMA user_version = 24; CREATE TABLE t (id INTEGER PRIMARY KEY);');
  db.close();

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
