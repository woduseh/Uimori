import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, test } from 'vitest';
import {
  packWindowsPortable,
  parseNodeExeSha256,
  trimRuntimeThirdParty,
} from '../scripts/pack-windows-portable.mjs';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createSyntheticRepo(version: string): { repoDir: string; fakeNodeExe: string } {
  const repoDir = makeTempDir('uimori-win-portable-src-');
  mkdirSync(path.join(repoDir, 'dist/server'), { recursive: true });
  mkdirSync(path.join(repoDir, 'dist/web'), { recursive: true });
  mkdirSync(path.join(repoDir, 'deploy/windows'), { recursive: true });
  mkdirSync(path.join(repoDir, 'third_party/risuai/sub'), { recursive: true });
  mkdirSync(path.join(repoDir, 'third_party/tokenizers/model'), { recursive: true });

  writeFileSync(
    path.join(repoDir, 'package.json'),
    JSON.stringify({ name: 'uimori', version, engines: { node: '>=26.13.0 <27' } }, null, 2),
    'utf8'
  );
  writeFileSync(
    path.join(repoDir, 'package-lock.json'),
    JSON.stringify({ name: 'uimori', version, lockfileVersion: 3 }, null, 2),
    'utf8'
  );
  writeFileSync(path.join(repoDir, '.nvmrc'), '26.13.0\n', 'utf8');
  writeFileSync(path.join(repoDir, 'LICENSE'), 'AGPL-3.0-only\n', 'utf8');
  writeFileSync(path.join(repoDir, 'THIRD_PARTY_NOTICES.md'), '# Third-party notices\n', 'utf8');
  writeFileSync(
    path.join(repoDir, 'dist/server/index.js'),
    `console.log(${JSON.stringify(version)});\n`,
    'utf8'
  );
  writeFileSync(path.join(repoDir, 'dist/web/index.html'), '<!doctype html>\n', 'utf8');
  writeFileSync(
    path.join(repoDir, 'dist/build-identity.json'),
    JSON.stringify({ buildId: `build-${version}` }),
    'utf8'
  );

  // Copy real launcher scripts from repo under test
  const realRoot = path.resolve(import.meta.dirname, '..');
  writeFileSync(
    path.join(repoDir, 'deploy/windows/start-portable.ps1'),
    readFileSync(path.join(realRoot, 'deploy/windows/start-portable.ps1'), 'utf8'),
    'utf8'
  );
  writeFileSync(
    path.join(repoDir, 'deploy/windows/update-portable.ps1'),
    readFileSync(path.join(realRoot, 'deploy/windows/update-portable.ps1'), 'utf8'),
    'utf8'
  );

  // Populate third_party files to verify runtime trimming matches Dockerfile
  writeFileSync(path.join(repoDir, 'third_party/risuai/LICENSE.txt'), 'MIT\n', 'utf8');
  writeFileSync(path.join(repoDir, 'third_party/risuai/sub/extra.ts'), 'drop me\n', 'utf8');
  writeFileSync(path.join(repoDir, 'third_party/tokenizers/model/tokenizer.json'), '{}', 'utf8');
  writeFileSync(path.join(repoDir, 'third_party/tokenizers/model/convert.py'), '# drop', 'utf8');
  writeFileSync(path.join(repoDir, 'third_party/tokenizers/model/PARITY.json'), '{}', 'utf8');

  const fakeNodeExe = path.join(repoDir, 'stub-node.exe');
  writeFileSync(fakeNodeExe, 'stub-node-binary', 'utf8');
  return { repoDir, fakeNodeExe };
}

describe('Windows portable packaging and atomic updater', () => {
  test('parses win-x64/node.exe SHA-256 from official Node SHASUMS256.txt format', () => {
    const sample = [
      '1111111111111111111111111111111111111111111111111111111111111111  node-v26.13.0-linux-x64.tar.xz',
      'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789  win-x64/node.exe',
      '2222222222222222222222222222222222222222222222222222222222222222  win-arm64/node.exe',
    ].join('\n');
    expect(parseNodeExeSha256(sample)).toBe(
      'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789'
    );
    expect(() => parseNodeExeSha256('deadbeef  other.txt')).toThrow(/win-x64\/node\.exe/u);
  });

  test('stages isolated app/ layout, trims dev third_party files, and emits UTF-8 BOM ps1 + CRLF cmd launchers', async () => {
    const { repoDir, fakeNodeExe } = createSyntheticRepo('1.5.5');
    const outDir = makeTempDir('uimori-win-portable-out-');
    const packed = await packWindowsPortable({
      sourceRoot: repoDir,
      outDir,
      tag: 'v1.5.5',
      nodeExe: fakeNodeExe,
      skipBuild: true,
      skipNpmCi: true,
      skipZip: process.platform !== 'win32',
    });

    expect(existsSync(path.join(packed.bundleDir, 'Uimori 실행.cmd'))).toBe(true);
    expect(existsSync(path.join(packed.bundleDir, 'Uimori 업데이트.cmd'))).toBe(true);
    expect(existsSync(path.join(packed.bundleDir, 'LICENSE'))).toBe(true);
    expect(existsSync(path.join(packed.bundleDir, 'THIRD_PARTY_NOTICES.md'))).toBe(true);
    expect(existsSync(path.join(packed.bundleDir, 'app/dist/server/index.js'))).toBe(true);
    expect(existsSync(path.join(packed.bundleDir, 'app/package-lock.json'))).toBe(false);

    // Trimmed third_party checks matching Dockerfile
    expect(existsSync(path.join(packed.bundleDir, 'app/third_party/risuai/LICENSE.txt'))).toBe(
      true
    );
    expect(existsSync(path.join(packed.bundleDir, 'app/third_party/risuai/sub/extra.ts'))).toBe(
      false
    );
    expect(
      existsSync(path.join(packed.bundleDir, 'app/third_party/tokenizers/model/tokenizer.json'))
    ).toBe(true);
    expect(
      existsSync(path.join(packed.bundleDir, 'app/third_party/tokenizers/model/convert.py'))
    ).toBe(false);

    // Windows PowerShell 5.1 requires UTF-8 BOM for Korean string literals in .ps1
    const ps1Bytes = readFileSync(path.join(packed.bundleDir, 'app/launcher/start-portable.ps1'));
    expect(ps1Bytes[0]).toBe(0xef);
    expect(ps1Bytes[1]).toBe(0xbb);
    expect(ps1Bytes[2]).toBe(0xbf);

    const trimDir = makeTempDir('uimori-trim-only-');
    mkdirSync(path.join(trimDir, 'risuai'), { recursive: true });
    writeFileSync(path.join(trimDir, 'risuai/LICENSE'), 'ok', 'utf8');
    writeFileSync(path.join(trimDir, 'risuai/notes.md'), 'drop', 'utf8');
    trimRuntimeThirdParty(trimDir);
    expect(existsSync(path.join(trimDir, 'risuai/LICENSE'))).toBe(true);
    expect(existsSync(path.join(trimDir, 'risuai/notes.md'))).toBe(false);
  });

  test.runIf(process.platform === 'win32')(
    'update-portable.ps1 verifies SHA-256, snapshots SQLite DB into backups/, swaps app/, and preserves data/',
    async () => {
      const v1 = createSyntheticRepo('1.5.5');
      const v2 = createSyntheticRepo('1.6.0');
      const installOut = makeTempDir('uimori-win-install-');
      const releaseOut = makeTempDir('uimori-win-release-');

      const initial = await packWindowsPortable({
        sourceRoot: v1.repoDir,
        outDir: installOut,
        tag: 'v1.5.5',
        nodeExe: v1.fakeNodeExe,
        skipBuild: true,
        skipNpmCi: true,
        skipZip: true,
      });
      // Remove stub node.exe so updater uses UIMORI_PORTABLE_SYSTEM_NODE=1 real Node 26 for VACUUM INTO
      rmSync(path.join(initial.bundleDir, 'app/runtime/node.exe'), { force: true });

      // Seed real user manuscript data inside isolated data/uimori.sqlite
      const dataDir = path.join(initial.bundleDir, 'data');
      mkdirSync(dataDir, { recursive: true });
      const userDbPath = path.join(dataDir, 'uimori.sqlite');
      const db = new DatabaseSync(userDbPath);
      db.exec('CREATE TABLE manuscripts (id INTEGER PRIMARY KEY, prose TEXT NOT NULL);');
      db.prepare('INSERT INTO manuscripts (prose) VALUES (?)').run('소중한 창작 원고 1화');
      db.close();

      const candidate = await packWindowsPortable({
        sourceRoot: v2.repoDir,
        outDir: releaseOut,
        tag: 'v1.6.0',
        nodeExe: v2.fakeNodeExe,
        skipBuild: true,
        skipNpmCi: true,
        skipZip: false,
      });
      expect(candidate.zipPath && existsSync(candidate.zipPath)).toBe(true);

      // 1. Tampered .sha256 must abort before modifying app/
      const origShaContent = readFileSync(candidate.sha256Path!, 'utf8');
      writeFileSync(candidate.sha256Path!, `${'0'.repeat(64)}  tampered.zip\n`, 'utf8');
      expect(() =>
        execFileSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            path.join(initial.bundleDir, 'app/launcher/update-portable.ps1'),
            '-Root',
            initial.bundleDir,
            '-ZipPath',
            candidate.zipPath!,
          ],
          {
            env: {
              ...process.env,
              UIMORI_PORTABLE_SYSTEM_NODE: '1',
              UIMORI_SKIP_PORT_CHECK: '1',
            },
            stdio: 'pipe',
          }
        )
      ).toThrow();
      const stillV1 = JSON.parse(
        readFileSync(path.join(initial.bundleDir, 'app/package.json'), 'utf8')
      );
      expect(stillV1.version).toBe('1.5.5');

      // 2. Restore valid SHA-256 and execute real atomic update via Uimori 업데이트.cmd (even inside a Korean path!)
      const koreanParent = path.join(installOut, '우이모리 포터블 폴더');
      mkdirSync(koreanParent, { recursive: true });
      const koreanInstallDir = path.join(koreanParent, '우이모리');
      renameSync(initial.bundleDir, koreanInstallDir);

      writeFileSync(candidate.sha256Path!, origShaContent, 'utf8');
      const cmdRun = spawnSync(
        process.env.ComSpec || 'cmd.exe',
        [
          '/d',
          '/s',
          '/c',
          `""${path.join(koreanInstallDir, 'Uimori 업데이트.cmd')}" -ZipPath "${candidate.zipPath!}""`,
        ],
        {
          windowsVerbatimArguments: true,
          encoding: 'utf8',
          env: {
            ...process.env,
            UIMORI_PORTABLE_SYSTEM_NODE: '1',
            UIMORI_SKIP_PORT_CHECK: '1',
            UIMORI_UPDATER_NO_PAUSE: '1',
          },
        }
      );
      expect(cmdRun.status, `${cmdRun.stdout}\n${cmdRun.stderr}`).toBe(0);

      const upgradedPkg = JSON.parse(
        readFileSync(path.join(koreanInstallDir, 'app/package.json'), 'utf8')
      );
      expect(upgradedPkg.version).toBe('1.6.0');
      expect(existsSync(path.join(koreanInstallDir, 'app.prev'))).toBe(false);

      // Verify user DB in data/ survived intact
      const movedUserDbPath = path.join(koreanInstallDir, 'data/uimori.sqlite');
      const verifyDb = new DatabaseSync(movedUserDbPath, { readOnly: true });
      const row = verifyDb.prepare('SELECT prose FROM manuscripts WHERE id = 1').get() as {
        prose: string;
      };
      verifyDb.close();
      expect(row.prose).toBe('소중한 창작 원고 1화');

      // Verify pre-update SQLite snapshot was written to backups/
      const backupFiles = readdirSync(path.join(koreanInstallDir, 'backups')).filter((f) =>
        f.startsWith('pre-update-v1.5.5-to-v1.6.0-')
      );
      expect(backupFiles).toHaveLength(1);
      const snapshotDb = new DatabaseSync(path.join(koreanInstallDir, 'backups', backupFiles[0]!), {
        readOnly: true,
      });
      const snapRow = snapshotDb.prepare('SELECT prose FROM manuscripts WHERE id = 1').get() as {
        prose: string;
      };
      snapshotDb.close();
      expect(snapRow.prose).toBe('소중한 창작 원고 1화');
    }
  );
});
