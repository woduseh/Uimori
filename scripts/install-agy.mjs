import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const AGY_MANIFEST_BASE =
  'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 180_000;
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const USER_AGENT = 'Uimori-CLI-Installer';

const AGY_VERSION_RE = /^(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?)$/u;
const SHA512_HEX_RE = /^[0-9a-f]{128}$/iu;

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function agyManifestPlatform(platform = process.platform, arch = process.arch) {
  const normalizedArch = arch === 'arm64' ? 'arm64' : arch === 'x64' ? 'amd64' : null;
  if (!normalizedArch) return null;
  if (platform === 'linux') return `linux_${normalizedArch}`;
  if (platform === 'darwin') return `darwin_${normalizedArch}`;
  return null;
}

export function isTrustedAgyDownloadUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'storage.googleapis.com' ||
      host === 'antigravity.google' ||
      host.endsWith('.googleapis.com') ||
      host.endsWith('.google.com')
    );
  } catch {
    return false;
  }
}

export function validateAgyVersion(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return AGY_VERSION_RE.test(trimmed) ? trimmed : null;
}

export function parseAgyVersionOutput(stdout) {
  const firstLine = stdout.trim().split(/\r?\n/u)[0]?.trim() ?? '';
  if (!firstLine) return null;
  const match = /(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?)/u.exec(firstLine);
  return match ? validateAgyVersion(match[1]) : null;
}

export function validateTarEntries(entries) {
  for (const entry of entries) {
    if (entry.startsWith('/') || entry.includes('..') || entry.includes('\\')) {
      throw new Error(`Archive contained unsafe path entry: ${entry}`);
    }
  }
}

export function findExtractedAgyBinary(extractDir) {
  for (const name of ['antigravity', 'agy']) {
    const candidate = join(extractDir, name);
    if (!existsSync(candidate)) continue;
    try {
      const stat = lstatSync(candidate);
      if (stat.isFile() && !stat.isSymbolicLink()) return candidate;
    } catch {
      // Ignore unreadable candidates.
    }
  }
  return null;
}

async function defaultProbeVersion(executable) {
  try {
    const { stdout } = await execFileAsync(executable, ['--version'], {
      timeout: 5_000,
      maxBuffer: 16 * 1024,
      windowsHide: true,
    });
    return parseAgyVersionOutput(stdout);
  } catch {
    return null;
  }
}

export async function downloadAndVerify(fetchImpl, url, destPath, hash, signal) {
  const timeoutSignal = AbortSignal.timeout(DEFAULT_DOWNLOAD_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { 'User-Agent': USER_AGENT },
    signal: combinedSignal,
  });
  if (!response.ok || !response.body) {
    throw new Error(`Download failed (${response.status})`);
  }
  const hasher = createHash('sha512');
  let totalBytes = 0;
  const maxBytes = hash.size ?? MAX_DOWNLOAD_BYTES;
  const nodeStream = Readable.fromWeb(response.body);
  const out = createWriteStream(destPath, { mode: 0o600 });
  nodeStream.on('data', (chunk) => {
    totalBytes += chunk.length;
    if (totalBytes > maxBytes) {
      nodeStream.destroy(new Error('Downloaded CLI archive exceeded maximum allowed size'));
      return;
    }
    hasher.update(chunk);
  });
  await pipeline(nodeStream, out);
  const actual = hasher.digest('hex').toLowerCase();
  if (
    (hash.size !== undefined && hash.size !== totalBytes) ||
    actual !== hash.digest.toLowerCase()
  ) {
    throw new Error('SHA-512 checksum mismatch');
  }
}

export async function installAgy(options) {
  const {
    requestedVersion: rawRequestedVersion,
    installDir = '/usr/local/bin',
    platform = process.platform,
    arch = process.arch,
    fetchImpl = fetch,
    manifestUrl: customManifestUrl,
    allowUntrustedDownloadUrl = false,
    probeVersion = defaultProbeVersion,
  } = options ?? {};

  const requestedVersion =
    typeof rawRequestedVersion === 'string' ? rawRequestedVersion.trim() : '';
  if (!requestedVersion) {
    throw new Error('Requested Antigravity CLI version is required');
  }
  if (requestedVersion !== 'latest' && !validateAgyVersion(requestedVersion)) {
    throw new Error(`Invalid requested Antigravity CLI version: ${requestedVersion}`);
  }

  const manifestPlatform = agyManifestPlatform(platform, arch);
  const manifestUrl =
    customManifestUrl ??
    (manifestPlatform ? `${AGY_MANIFEST_BASE}/${manifestPlatform}.json` : null);
  if (!manifestUrl) {
    throw new Error(`Unsupported Antigravity CLI platform/arch: ${platform}/${arch}`);
  }

  const response = await fetchImpl(manifestUrl, {
    method: 'GET',
    headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch Antigravity release manifest (${response.status})`);
  }

  const payload = await response.json();
  if (!isRecord(payload)) {
    throw new Error('Invalid Antigravity release manifest format');
  }

  const manifestVersion = validateAgyVersion(payload.version);
  const downloadUrl = typeof payload.url === 'string' ? payload.url.trim() : '';
  const sha512 = typeof payload.sha512 === 'string' ? payload.sha512.trim() : '';
  if (!manifestVersion || !downloadUrl || !SHA512_HEX_RE.test(sha512)) {
    throw new Error('Antigravity release manifest is missing required fields');
  }

  if (!allowUntrustedDownloadUrl && !isTrustedAgyDownloadUrl(downloadUrl)) {
    throw new Error(`Untrusted Antigravity download host: ${downloadUrl}`);
  }

  if (requestedVersion !== 'latest' && manifestVersion !== requestedVersion) {
    throw new Error(
      `Requested Antigravity CLI version ${requestedVersion} does not match manifest version ${manifestVersion}`
    );
  }

  const stagingDir = mkdtempSync(join(tmpdir(), 'uimori-agy-install-'));
  try {
    const isTarGz = /\.tar\.gz(?:$|\?)/iu.test(downloadUrl);
    const payloadPath = join(stagingDir, isTarGz ? 'agy.tar.gz' : 'agy');
    await downloadAndVerify(fetchImpl, downloadUrl, payloadPath, { digest: sha512 });

    let stagedBinary;
    if (isTarGz) {
      const listResult = await execFileAsync('tar', ['-tzf', payloadPath], {
        timeout: 15_000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      });
      const entries = listResult.stdout
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean);
      validateTarEntries(entries);

      const extractDir = join(stagingDir, 'extracted');
      mkdirSync(extractDir, { recursive: true, mode: 0o700 });
      await execFileAsync('tar', ['-xzf', payloadPath, '-C', extractDir], {
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      });
      const found = findExtractedAgyBinary(extractDir);
      if (!found) {
        throw new Error('Extracted Antigravity archive did not contain binary');
      }
      stagedBinary = found;
    } else {
      stagedBinary = payloadPath;
    }

    if (platform !== 'win32') {
      chmodSync(stagedBinary, 0o755);
    }

    const verifiedVersion = await probeVersion(stagedBinary);
    if (!verifiedVersion) {
      throw new Error('Downloaded Antigravity binary failed --version smoke check');
    }
    if (requestedVersion !== 'latest' && verifiedVersion !== requestedVersion) {
      throw new Error(
        `Installed Antigravity CLI version ${verifiedVersion} does not match requested version ${requestedVersion}`
      );
    }
    if (verifiedVersion !== manifestVersion) {
      throw new Error(
        `Installed Antigravity CLI version ${verifiedVersion} does not match manifest version ${manifestVersion}`
      );
    }

    mkdirSync(installDir, { recursive: true, mode: 0o755 });
    const targetName = platform === 'win32' ? 'agy.exe' : 'agy';
    const targetPath = join(installDir, targetName);
    const tempTargetPath = join(installDir, `.${targetName}.${randomUUID()}.tmp`);
    try {
      copyFileSync(stagedBinary, tempTargetPath);
      if (platform !== 'win32') {
        chmodSync(tempTargetPath, 0o755);
      }
      renameSync(tempTargetPath, targetPath);
    } catch (error) {
      rmSync(tempTargetPath, { force: true });
      throw error;
    }

    return { version: verifiedVersion, executable: targetPath };
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

async function main() {
  const [requestedVersion, installDir = '/usr/local/bin'] = process.argv.slice(2);
  const result = await installAgy({ requestedVersion, installDir });
  console.log(`Installed agy ${result.version} to ${result.executable}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
