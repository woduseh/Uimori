import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  agyManifestPlatform,
  installAgy,
  isTrustedAgyDownloadUrl,
  validateTarEntries,
} from '../scripts/install-agy.mjs';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha512Hex(data: Buffer): string {
  return createHash('sha512').update(data).digest('hex');
}

function makeFakeAgyScript(version: string): Buffer {
  return Buffer.from(`#!/bin/sh\necho "antigravity ${version}"\n`, 'utf8');
}

function createTarGz(files: Record<string, Buffer>, extraTarArgs: string[] = []): Buffer {
  const workDir = makeTempDir('uimori-tar-src-');
  const outPath = join(workDir, 'archive.tar.gz');
  const names: string[] = [];
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(workDir, name), content, { mode: 0o755 });
    names.push(name);
  }
  execFileSync('tar', ['-czf', outPath, ...extraTarArgs, '-C', workDir, ...names]);
  return readFileSync(outPath);
}

describe('scripts/install-agy.mjs', () => {
  test('maps supported platforms and validates trusted HTTPS download hosts', () => {
    expect(agyManifestPlatform('linux', 'x64')).toBe('linux_amd64');
    expect(agyManifestPlatform('linux', 'arm64')).toBe('linux_arm64');
    expect(agyManifestPlatform('darwin', 'arm64')).toBe('darwin_arm64');
    expect(agyManifestPlatform('win32', 'x64')).toBeNull();
    expect(agyManifestPlatform('linux', 'ia32')).toBeNull();

    expect(
      isTrustedAgyDownloadUrl('https://storage.googleapis.com/antigravity-public/agy-1.6.0.tar.gz')
    ).toBe(true);
    expect(isTrustedAgyDownloadUrl('https://antigravity.google/releases/agy')).toBe(true);
    expect(isTrustedAgyDownloadUrl('https://dl.google.com/antigravity/agy')).toBe(true);
    expect(isTrustedAgyDownloadUrl('http://storage.googleapis.com/antigravity/agy')).toBe(false);
    expect(isTrustedAgyDownloadUrl('https://evil.example.com/agy')).toBe(false);
    expect(isTrustedAgyDownloadUrl('https://storage.googleapis.com.evil.com/agy')).toBe(false);
  });

  test('installs a verified raw binary for a pinned version', async () => {
    const installDir = makeTempDir('uimori-agy-bin-');
    const binary = makeFakeAgyScript('1.6.0');
    const digest = sha512Hex(binary);

    const result = await installAgy({
      requestedVersion: '1.6.0',
      installDir,
      platform: 'linux',
      arch: 'x64',
      fetchImpl: async (url: string | URL) => {
        const href = String(url);
        if (href.endsWith('/linux_amd64.json')) {
          return new Response(
            JSON.stringify({
              version: '1.6.0',
              url: 'https://storage.googleapis.com/antigravity-public/agy-1.6.0',
              sha512: digest,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (href === 'https://storage.googleapis.com/antigravity-public/agy-1.6.0') {
          return new Response(new Uint8Array(binary), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });

    expect(result).toEqual({
      version: '1.6.0',
      executable: join(installDir, 'agy'),
    });
    expect(existsSync(result.executable)).toBe(true);
    expect(statSync(result.executable).mode & 0o111).not.toBe(0);
    expect(readFileSync(result.executable)).toEqual(binary);
  });

  test('installs a verified tar.gz archive when requestedVersion is latest', async () => {
    const installDir = makeTempDir('uimori-agy-tgz-');
    const binary = makeFakeAgyScript('1.7.2');
    const archive = createTarGz({ antigravity: binary });
    const digest = sha512Hex(archive);

    const result = await installAgy({
      requestedVersion: 'latest',
      installDir,
      platform: 'linux',
      arch: 'arm64',
      fetchImpl: async (url: string | URL) => {
        const href = String(url);
        if (href.endsWith('/linux_arm64.json')) {
          return new Response(
            JSON.stringify({
              version: '1.7.2',
              url: 'https://storage.googleapis.com/antigravity-public/agy-1.7.2.tar.gz',
              sha512: digest,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (href === 'https://storage.googleapis.com/antigravity-public/agy-1.7.2.tar.gz') {
          return new Response(new Uint8Array(archive), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });

    expect(result).toEqual({
      version: '1.7.2',
      executable: join(installDir, 'agy'),
    });
    expect(readFileSync(result.executable)).toEqual(binary);
  });

  test('rejects download when SHA-512 checksum mismatches', async () => {
    const installDir = makeTempDir('uimori-agy-badsha-');

    await expect(
      installAgy({
        requestedVersion: '1.6.1',
        installDir,
        platform: 'linux',
        arch: 'x64',
        fetchImpl: async (url: string | URL) => {
          if (String(url).endsWith('/linux_amd64.json')) {
            return new Response(
              JSON.stringify({
                version: '1.6.1',
                url: 'https://storage.googleapis.com/antigravity-public/agy-1.6.1',
                sha512: '0'.repeat(128),
              }),
              { status: 200 }
            );
          }
          return new Response(new Uint8Array(makeFakeAgyScript('1.6.1')), { status: 200 });
        },
      })
    ).rejects.toThrow(/SHA-512 checksum mismatch/u);

    expect(existsSync(join(installDir, 'agy'))).toBe(false);
  });

  test('rejects untrusted download hosts', async () => {
    const installDir = makeTempDir('uimori-agy-untrusted-');
    let downloadedPayload = false;

    await expect(
      installAgy({
        requestedVersion: '1.6.1',
        installDir,
        platform: 'linux',
        arch: 'x64',
        fetchImpl: async (url: string | URL) => {
          if (String(url).endsWith('/linux_amd64.json')) {
            return new Response(
              JSON.stringify({
                version: '1.6.1',
                url: 'https://untrusted.example.com/agy-1.6.1',
                sha512: 'a'.repeat(128),
              }),
              { status: 200 }
            );
          }
          downloadedPayload = true;
          return new Response('should not fetch', { status: 200 });
        },
      })
    ).rejects.toThrow(/Untrusted Antigravity download host/u);

    expect(downloadedPayload).toBe(false);
    expect(existsSync(join(installDir, 'agy'))).toBe(false);
  });

  test('rejects tar archives containing path traversal or absolute paths', async () => {
    expect(() => validateTarEntries(['/etc/passwd'])).toThrow(/unsafe path entry/iu);
    expect(() => validateTarEntries(['../escape'])).toThrow(/unsafe path entry/iu);
    expect(() => validateTarEntries(['foo\\bar'])).toThrow(/unsafe path entry/iu);

    const installDir = makeTempDir('uimori-agy-traversal-');
    const binary = makeFakeAgyScript('1.6.1');
    const archive = createTarGz({ agy: binary }, ['--transform=s,^agy$,../agy,']);
    const digest = sha512Hex(archive);

    await expect(
      installAgy({
        requestedVersion: '1.6.1',
        installDir,
        platform: 'linux',
        arch: 'x64',
        fetchImpl: async (url: string | URL) => {
          if (String(url).endsWith('/linux_amd64.json')) {
            return new Response(
              JSON.stringify({
                version: '1.6.1',
                url: 'https://storage.googleapis.com/antigravity-public/agy-1.6.1.tar.gz',
                sha512: digest,
              }),
              { status: 200 }
            );
          }
          return new Response(new Uint8Array(archive), { status: 200 });
        },
      })
    ).rejects.toThrow(/unsafe path entry/iu);

    expect(existsSync(join(installDir, 'agy'))).toBe(false);
  });

  test('rejects tar archives where the extracted binary is a symlink', async () => {
    const installDir = makeTempDir('uimori-agy-symlink-');
    const workDir = makeTempDir('uimori-tar-sym-');
    const outPath = join(workDir, 'symlink.tar.gz');
    symlinkSync('/bin/sh', join(workDir, 'agy'));
    execFileSync('tar', ['-czf', outPath, '-C', workDir, 'agy']);
    const archive = readFileSync(outPath);
    const digest = sha512Hex(archive);

    await expect(
      installAgy({
        requestedVersion: '1.6.1',
        installDir,
        platform: 'linux',
        arch: 'x64',
        fetchImpl: async (url: string | URL) => {
          if (String(url).endsWith('/linux_amd64.json')) {
            return new Response(
              JSON.stringify({
                version: '1.6.1',
                url: 'https://storage.googleapis.com/antigravity-public/agy-1.6.1.tar.gz',
                sha512: digest,
              }),
              { status: 200 }
            );
          }
          return new Response(new Uint8Array(archive), { status: 200 });
        },
      })
    ).rejects.toThrow(/did not contain binary/u);

    expect(existsSync(join(installDir, 'agy'))).toBe(false);
  });

  test('fails when pinned UIMORI_AGY_VERSION does not match manifest or probed binary version', async () => {
    const installDir = makeTempDir('uimori-agy-mismatch-');
    let downloadedOnManifestMismatch = false;

    await expect(
      installAgy({
        requestedVersion: '1.5.0',
        installDir,
        platform: 'linux',
        arch: 'x64',
        fetchImpl: async (url: string | URL) => {
          if (String(url).endsWith('/linux_amd64.json')) {
            return new Response(
              JSON.stringify({
                version: '1.6.0',
                url: 'https://storage.googleapis.com/antigravity-public/agy-1.6.0',
                sha512: 'b'.repeat(128),
              }),
              { status: 200 }
            );
          }
          downloadedOnManifestMismatch = true;
          return new Response('should not fetch', { status: 200 });
        },
      })
    ).rejects.toThrow(/does not match manifest version 1\.6\.0/u);
    expect(downloadedOnManifestMismatch).toBe(false);

    const mismatchedBinary = makeFakeAgyScript('1.6.9');
    const digest = sha512Hex(mismatchedBinary);
    await expect(
      installAgy({
        requestedVersion: '1.6.0',
        installDir,
        platform: 'linux',
        arch: 'x64',
        fetchImpl: async (url: string | URL) => {
          if (String(url).endsWith('/linux_amd64.json')) {
            return new Response(
              JSON.stringify({
                version: '1.6.0',
                url: 'https://storage.googleapis.com/antigravity-public/agy-1.6.0',
                sha512: digest,
              }),
              { status: 200 }
            );
          }
          return new Response(new Uint8Array(mismatchedBinary), { status: 200 });
        },
      })
    ).rejects.toThrow(/does not match requested version 1\.6\.0/u);

    expect(existsSync(join(installDir, 'agy'))).toBe(false);
  });

  test('Dockerfiles use verified scripts/install-agy.mjs without curl-to-bash or BuildKit mounts', () => {
    const dockerignore = readFileSync(join(process.cwd(), '.dockerignore'), 'utf8');
    expect(dockerignore).toContain('!scripts/install-agy.mjs');

    for (const relPath of ['Dockerfile', 'deploy/Dockerfile.oracle']) {
      const content = readFileSync(join(process.cwd(), relPath), 'utf8');
      expect(content).not.toContain('antigravity.google/cli/install.sh');
      expect(content).not.toMatch(/^\s*RUN\s+--mount/mu);
      expect(content).toContain('ca-certificates');
      expect(content).toContain('COPY scripts/install-agy.mjs /tmp/install-agy.mjs');
      expect(content).toContain(
        'node /tmp/install-agy.mjs "$UIMORI_AGY_VERSION" /usr/local/bin && rm -f /tmp/install-agy.mjs && agy --version'
      );
    }
  });
});
