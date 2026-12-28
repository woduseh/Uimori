import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { root } from './lib.mjs';
import { isMain } from './release-common.mjs';

const START_CMD = [
  '@echo off',
  'setlocal',
  'set "ROOT=%~dp0"',
  'if "%ROOT:~-1%"=="\\" set "ROOT=%ROOT:~0,-1%"',
  'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%ROOT%\\app\\launcher\\start-portable.ps1" -Root "%ROOT%" %*',
  'set "EXIT_CODE=%ERRORLEVEL%"',
  'if not "%EXIT_CODE%"=="0" (',
  '  echo.',
  '  pause',
  ')',
  'exit /b %EXIT_CODE%',
  '',
].join('\r\n');

// Copies update-portable.ps1 out of app\ into %TEMP% before running so NTFS never locks app\ during atomic swap.
const UPDATE_CMD = [
  '@echo off',
  'setlocal',
  'set "ROOT=%~dp0"',
  'if "%ROOT:~-1%"=="\\" set "ROOT=%ROOT:~0,-1%"',
  'set "TMP_UPDATER=%TEMP%\\uimori-update-%RANDOM%%RANDOM%.ps1"',
  'copy /y "%ROOT%\\app\\launcher\\update-portable.ps1" "%TMP_UPDATER%" >nul',
  'if errorlevel 1 (',
  '  echo Failed to stage updater script.',
  '  pause',
  '  exit /b 1',
  ')',
  'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%TMP_UPDATER%" -Root "%ROOT%" %*',
  'set "EXIT_CODE=%ERRORLEVEL%"',
  'del /q "%TMP_UPDATER%" >nul 2>&1',
  'echo.',
  'if not "%UIMORI_UPDATER_NO_PAUSE%"=="1" pause',
  'exit /b %EXIT_CODE%',
  '',
].join('\r\n');

export function buildWindowsReadmeText(versionTag) {
  return [
    `Uimori (우이모리) ${versionTag} — Windows 무설치 포터블 패키지`,
    '====================================================================',
    '',
    '1. 바로 실행하기',
    '   - 먼저 ZIP 압축을 원하는 폴더에 모두 풀어 주세요 (압축 파일 안에서 바로 실행하지 마세요).',
    '   - [Uimori 실행.cmd]를 더블클릭하면 내장 Node 런타임으로 서버가 켜지고 브라우저(http://127.0.0.1:4310)가 자동으로 열려요.',
    '   - 도우미를 쓰려면 [설정 → 에이전트와 구독]에서 [도우미 실행기 자동 설치]를 누르고 [Google 계정으로 로그인]을 선택해요.',
    '     인증 후 표시된 코드나 완료 주소를 10분 안에 붙여넣고 [로그인 완료]를 눌러 주세요.',
    '   - 종료할 때는 열려 있는 검은색 콘솔 창에서 Ctrl+C를 누르면 안전하게 저장 후 종료돼요.',
    '',
    '2. 데이터와 백업 위치',
    '   - data\\uimori.sqlite에 원고, 서재, 설정, API 키를 저장하고 data\\uimori.sqlite.blobs에 이미지와 미디어를 보관해요.',
    '   - backups\\에는 자동·수동 백업과 업데이트 직전 스냅샷을 저장해요. 폴더를 옮길 때 data\\와 backups\\를 함께 보관해요.',
    '   - UIMORI_DB나 UIMORI_BACKUP_DIR로 경로를 바꿀 때는 app\\ 밖의 절대 경로를 사용하고 실행과 업데이트에 같은 값을 지정하세요.',
    '',
    '3. 새 버전으로 업데이트하기',
    '   - [설정 → 백업과 복원]에서 전체 작업실 백업을 별도로 내려받고 실행 중인 우이모리 콘솔 창을 Ctrl+C로 종료해요.',
    '   - [Uimori 업데이트.cmd]를 더블클릭하면 GitHub Releases의 ZIP과 SHA-256을 대조해요. 검증에 실패하면 중단해요.',
    '   - 기존 작업실이 있으면 외부 자산까지 합친 pre-update-*.sqlite를 백업 폴더에 남겨요. 충분한 디스크 여유를 확보해 주세요.',
    '     이 백업은 자동 정리되지 않아요. API 키를 포함하므로 안전하게 보관해요.',
    '   - data\\와 기존 백업을 유지하고 app\\ 및 맨 위의 실행·업데이트 파일, 안내문, 라이선스를 갱신해요.',
    '',
    '4. 전체 작업실을 새 폴더로 복원하기',
    '   - 서버를 종료하고 원본을 보관해요. 내려받은 전체 백업을 포터블 폴더에 uimori-backup.sqlite로 두세요.',
    '     v1.6.1 이상 업데이터가 만든 pre-update-*.sqlite도 사용할 수 있어요. 이전 업데이터의 사본에는 외부 자산이 빠질 수 있어요.',
    '   - 포터블 폴더에서 PowerShell을 열고 다음 명령을 한 줄씩 실행해요. recovered는 아직 없는 폴더여야 해요.',
    '     & .\\app\\runtime\\node.exe .\\app\\dist\\server\\db\\restore-backup.js .\\uimori-backup.sqlite .\\recovered',
    '   - 복원에 성공하면 같은 창에서 다음 두 줄로 사본을 열어 원고와 삽화 등을 확인해요.',
    "     $env:UIMORI_DB = (Resolve-Path -LiteralPath '.\\recovered\\uimori.sqlite').Path",
    "     & '.\\Uimori 실행.cmd'",
    '   - 새 창에서는 경로 설정이 초기화돼요. 사본을 계속 쓸 때는 실행·업데이트 전에 UIMORI_DB를 다시 지정해요.',
    '',
    '5. 라이선스 및 대응 소스',
    '   - Uimori는 AGPL-3.0-only 라이선스로 제공돼요 (LICENSE, THIRD_PARTY_NOTICES.md 참고).',
    `   - 이 빌드의 전체 소스는 https://github.com/woduseh/Uimori/releases/tag/${versionTag} 에서 확인할 수 있어요.`,
    '',
  ].join('\r\n');
}

export function parsePackArgs(argv) {
  const options = {
    outDir: 'output/portable',
    tag: '',
    nodeVersion: '',
    nodeExe: '',
    skipBuild: false,
    skipNpmCi: false,
    skipZip: false,
    sourceRoot: root,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out') options.outDir = argv[++i] ?? options.outDir;
    else if (arg === '--tag') options.tag = argv[++i] ?? '';
    else if (arg === '--node-version') options.nodeVersion = argv[++i] ?? '';
    else if (arg === '--node-exe') options.nodeExe = argv[++i] ?? '';
    else if (arg === '--source-root') options.sourceRoot = argv[++i] ?? options.sourceRoot;
    else if (arg === '--skip-build') options.skipBuild = true;
    else if (arg === '--skip-npm-ci') options.skipNpmCi = true;
    else if (arg === '--skip-zip') options.skipZip = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  return options;
}

function writeUtf8WithBomAndCrlf(destPath, text) {
  const normalized = text.replace(/^\uFEFF/u, '').replace(/\r?\n/gu, '\r\n');
  writeFileSync(destPath, `\uFEFF${normalized}`, 'utf8');
}

export function trimRuntimeThirdParty(thirdPartyDir) {
  const risuDir = path.join(thirdPartyDir, 'risuai');
  if (existsSync(risuDir)) {
    const walkRisu = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walkRisu(full);
          if (readdirSync(full).length === 0) rmSync(full, { recursive: true, force: true });
        } else if (!entry.name.startsWith('LICENSE')) {
          unlinkSync(full);
        }
      }
    };
    walkRisu(risuDir);
  }
  const tokenizersDir = path.join(thirdPartyDir, 'tokenizers');
  const dropTokenizerFiles = new Set([
    'convert.py',
    'PARITY.json',
    'reference-vectors.json',
    'SOURCE.json',
  ]);
  if (existsSync(tokenizersDir)) {
    const walkTok = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkTok(full);
        else if (dropTokenizerFiles.has(entry.name)) unlinkSync(full);
      }
    };
    walkTok(tokenizersDir);
  }
}

export function parseNodeExeSha256(shasumsText) {
  for (const rawLine of shasumsText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    const match = /^([a-fA-F0-9]{64})\s+\*?win-x64\/node\.exe$/u.exec(line);
    if (match) return match[1].toLowerCase();
  }
  throw new Error('Could not find win-x64/node.exe entry in Node.js SHASUMS256.txt');
}

export function sha256File(filePath) {
  const hash = createHash('sha256');
  hash.update(readFileSync(filePath));
  return hash.digest('hex');
}

async function fetchVerifiedWindowsNodeExe(nodeVersion, cacheDir) {
  const cleanVer = nodeVersion.replace(/^v/u, '').trim();
  mkdirSync(cacheDir, { recursive: true });
  const cachedExe = path.join(cacheDir, `node-v${cleanVer}-win-x64.exe`);
  const baseUrl = `https://nodejs.org/dist/v${cleanVer}`;
  const shasumsRes = await fetch(`${baseUrl}/SHASUMS256.txt`);
  if (!shasumsRes.ok) {
    throw new Error(`Failed to fetch ${baseUrl}/SHASUMS256.txt: HTTP ${shasumsRes.status}`);
  }
  const expectedSha = parseNodeExeSha256(await shasumsRes.text());

  if (existsSync(cachedExe) && sha256File(cachedExe) === expectedSha) {
    return cachedExe;
  }
  const exeRes = await fetch(`${baseUrl}/win-x64/node.exe`);
  if (!exeRes.ok) {
    throw new Error(`Failed to fetch ${baseUrl}/win-x64/node.exe: HTTP ${exeRes.status}`);
  }
  const bytes = Buffer.from(await exeRes.arrayBuffer());
  writeFileSync(cachedExe, bytes);
  const actualSha = sha256File(cachedExe);
  if (actualSha !== expectedSha) {
    unlinkSync(cachedExe);
    throw new Error(
      `SHA-256 mismatch for win-x64/node.exe v${cleanVer}: expected ${expectedSha}, got ${actualSha}`
    );
  }
  return cachedExe;
}

function runNpm(args, cwd) {
  const bundledNpmCli = path.join(
    path.dirname(process.execPath),
    'node_modules',
    'npm',
    'bin',
    'npm-cli.js'
  );
  if (existsSync(bundledNpmCli)) {
    execFileSync(process.execPath, [bundledNpmCli, ...args], { cwd, stdio: 'inherit' });
    return;
  }
  if (process.platform === 'win32') {
    execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm.cmd', ...args], {
      cwd,
      stdio: 'inherit',
    });
    return;
  }
  execFileSync('npm', args, { cwd, stdio: 'inherit' });
}

function createZipArchive(sourceFolder, zipPath) {
  if (existsSync(zipPath)) unlinkSync(zipPath);
  if (process.platform === 'win32') {
    try {
      execFileSync(
        'tar.exe',
        ['-a', '-c', '-f', zipPath, '-C', path.dirname(sourceFolder), path.basename(sourceFolder)],
        {
          stdio: 'inherit',
        }
      );
      return;
    } catch {
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          'Compress-Archive -LiteralPath $env:UIMORI_ZIP_SRC -DestinationPath $env:UIMORI_ZIP_DST -Force',
        ],
        {
          env: { ...process.env, UIMORI_ZIP_SRC: sourceFolder, UIMORI_ZIP_DST: zipPath },
          stdio: 'inherit',
        }
      );
      return;
    }
  }
  execFileSync('zip', ['-qry', zipPath, path.basename(sourceFolder)], {
    cwd: path.dirname(sourceFolder),
    stdio: 'inherit',
  });
}

export async function packWindowsPortable(rawOptions = {}) {
  const sourceRoot = path.resolve(rawOptions.sourceRoot ?? root);
  const pkg = JSON.parse(readFileSync(path.join(sourceRoot, 'package.json'), 'utf8'));
  const nvmrc = readFileSync(path.join(sourceRoot, '.nvmrc'), 'utf8').trim();
  const nodeVersion = (rawOptions.nodeVersion || nvmrc).replace(/^v/u, '');
  const versionTag = rawOptions.tag || `v${pkg.version}`;
  const outDir = path.resolve(sourceRoot, rawOptions.outDir ?? 'output/portable');

  if (!rawOptions.skipBuild) {
    runNpm(['run', 'build'], sourceRoot);
  }

  for (const requiredRel of [
    'dist/server/index.js',
    'dist/web/index.html',
    'dist/build-identity.json',
    'deploy/windows/start-portable.ps1',
    'deploy/windows/update-portable.ps1',
    'deploy/windows/snapshot-portable.mjs',
    'LICENSE',
    'THIRD_PARTY_NOTICES.md',
  ]) {
    const abs = path.join(sourceRoot, requiredRel);
    if (!existsSync(abs)) {
      throw new Error(`Missing required build/source file for portable bundle: ${requiredRel}`);
    }
  }

  const bundleName = `uimori-${versionTag}-win-x64`;
  const bundleDir = path.join(outDir, bundleName);
  const appDir = path.join(bundleDir, 'app');
  const runtimeDir = path.join(appDir, 'runtime');
  const launcherDir = path.join(appDir, 'launcher');

  rmSync(bundleDir, { recursive: true, force: true });
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(launcherDir, { recursive: true });

  cpSync(path.join(sourceRoot, 'package.json'), path.join(appDir, 'package.json'));
  cpSync(path.join(sourceRoot, 'package-lock.json'), path.join(appDir, 'package-lock.json'));

  if (!rawOptions.skipNpmCi) {
    runNpm(['ci', '--omit=dev', '--no-audit', '--no-fund'], appDir);
  }
  unlinkSync(path.join(appDir, 'package-lock.json'));

  cpSync(path.join(sourceRoot, 'dist'), path.join(appDir, 'dist'), { recursive: true });
  const destThirdParty = path.join(appDir, 'third_party');
  cpSync(path.join(sourceRoot, 'third_party'), destThirdParty, { recursive: true });
  trimRuntimeThirdParty(destThirdParty);

  cpSync(path.join(sourceRoot, 'LICENSE'), path.join(bundleDir, 'LICENSE'));
  cpSync(
    path.join(sourceRoot, 'THIRD_PARTY_NOTICES.md'),
    path.join(bundleDir, 'THIRD_PARTY_NOTICES.md')
  );

  const resolvedNodeExe = rawOptions.nodeExe
    ? path.resolve(rawOptions.nodeExe)
    : await fetchVerifiedWindowsNodeExe(nodeVersion, path.join(outDir, '.node-cache'));
  cpSync(resolvedNodeExe, path.join(runtimeDir, 'node.exe'));

  writeUtf8WithBomAndCrlf(
    path.join(launcherDir, 'start-portable.ps1'),
    readFileSync(path.join(sourceRoot, 'deploy/windows/start-portable.ps1'), 'utf8')
  );
  writeUtf8WithBomAndCrlf(
    path.join(launcherDir, 'update-portable.ps1'),
    readFileSync(path.join(sourceRoot, 'deploy/windows/update-portable.ps1'), 'utf8')
  );
  cpSync(
    path.join(sourceRoot, 'deploy/windows/snapshot-portable.mjs'),
    path.join(launcherDir, 'snapshot-portable.mjs')
  );

  writeFileSync(path.join(bundleDir, 'Uimori 실행.cmd'), START_CMD, 'utf8');
  writeFileSync(path.join(bundleDir, 'Uimori 업데이트.cmd'), UPDATE_CMD, 'utf8');
  writeUtf8WithBomAndCrlf(
    path.join(bundleDir, 'README-WINDOWS.txt'),
    buildWindowsReadmeText(versionTag)
  );

  let zipPath = null;
  let sha256Path = null;
  let zipSha256 = null;
  if (!rawOptions.skipZip) {
    zipPath = path.join(outDir, `${bundleName}.zip`);
    createZipArchive(bundleDir, zipPath);
    zipSha256 = sha256File(zipPath);
    sha256Path = `${zipPath}.sha256`;
    writeFileSync(sha256Path, `${zipSha256}  ${path.basename(zipPath)}\n`, 'utf8');
  }

  return {
    versionTag,
    nodeVersion,
    bundleDir,
    zipPath,
    sha256Path,
    zipSha256,
    zipBytes: zipPath && existsSync(zipPath) ? statSync(zipPath).size : 0,
  };
}

if (isMain(import.meta.url)) {
  const options = parsePackArgs(process.argv.slice(2));
  const result = await packWindowsPortable(options);
  console.log(JSON.stringify({ status: 'PASS', ...result }, null, 2));
}
