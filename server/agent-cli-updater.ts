import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { AgentCliToolUpdateStatus, AgentCliUpdateStatus } from '#contracts';
import { providerFetch } from '../core/provider-fetch.js';
import {
  CLAUDE_MINIMUM_VERSION,
  CLAUDE_RELEASES,
  claudePlatform,
  defaultClaudeExecutable,
  parseClaudeVersion,
} from './acp/claude-installation.js';
import { resolveAcpPaths } from './acp/acp-environment.js';
import { resolveAcpExecutable } from './acp/acp-process.js';
import { codexExecutable } from './providers/codex-runtime-primitives.js';
import type { Store } from './store.js';
import { compareSemver } from './update-check.js';

const execFileAsync = promisify(execFile);

const METADATA_KEY = 'agent-cli:auto-update';
const DEFAULT_INITIAL_DELAY_MS = 3 * 60 * 1000;
const DEFAULT_CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 180_000;
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const KEEP_MANAGED_VERSIONS = 2;

const AGY_MANIFEST_BASE =
  'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
const CODEX_REGISTRY_URL = 'https://registry.npmjs.org/@openai%2fcodex/latest';

const AGY_VERSION_RE = /^(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?)$/u;
const STABLE_VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/u;
const CODEX_CLI_OUTPUT_RE = /^codex-cli (\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/u;
const SHA512_HEX_RE = /^[0-9a-f]{128}$/iu;

const CLI_TOOLS = ['agy', 'codex', 'claude'] as const;
export type ManagedCliTool = keyof AgentCliUpdateStatus['tools'];
type ActiveBinary = {
  source: AgentCliToolUpdateStatus['source'];
  executable: string | null;
  version: string | null;
};
export type CliFetch = (url: string | URL, init?: RequestInit) => Promise<Response>;

type ManagedPointer = {
  version: string;
  executable: string;
  installedAt: string;
};

type SystemBinaryInfo = {
  command: string | null;
  version: string | null;
};

type ToolRuntimeHooks = {
  isBusy?: () => boolean;
  applyUpdatedExecutable?: () => Promise<'applied' | 'pending-restart'>;
};

export type AgentCliUpdateServiceOptions = {
  store: Store;
  dbPath: string;
  toolsDir?: string | null;
  envAutoUpdateEnabled?: boolean;
  testMode?: boolean;
  agyExecutable?: string;
  claudeExecutable?: string;
  acpHomeDir?: string;
  codexEnabled?: boolean;
  codexExecutable?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  initialDelayMs?: number;
  checkIntervalMs?: number;
  canRun?: () => boolean;
  onStatusChanged?: () => void;
  fetchImpl?: CliFetch;
  agyManifestUrl?: string;
  codexRegistryUrl?: string;
  allowUntrustedDownloadUrl?: boolean;
  probeVersion?: (tool: ManagedCliTool, executable: string) => Promise<string | null>;
  installCodexIntoDir?: (stagingDir: string, version: string) => Promise<string>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isWithinDir(baseDir: string, targetPath: string): boolean {
  const rel = relative(resolve(baseDir), resolve(targetPath));
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
}

function isCustomExecutableSpec(raw: string | undefined, defaultName: ManagedCliTool): boolean {
  const trimmed = raw?.trim();
  if (!trimmed) return false;
  if (trimmed === defaultName) return false;
  if (process.platform === 'win32' && trimmed.toLowerCase() === `${defaultName}.exe`) return false;
  return true;
}

export function agyManifestPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string | null {
  const normalizedArch = arch === 'arm64' ? 'arm64' : arch === 'x64' ? 'amd64' : null;
  if (!normalizedArch) return null;
  if (platform === 'linux') return `linux_${normalizedArch}`;
  if (platform === 'darwin') return `darwin_${normalizedArch}`;
  return null;
}

function isTrustedAgyDownloadUrl(rawUrl: string): boolean {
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

export function validateAgyVersion(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return AGY_VERSION_RE.test(trimmed) ? trimmed : null;
}

export function validateCodexVersion(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = STABLE_VERSION_RE.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major === 0 && minor < 153) return null;
  return trimmed;
}

export function validateClaudeVersion(value: unknown): string | null {
  if (typeof value !== 'string' || !STABLE_VERSION_RE.test(value)) return null;
  return (compareSemver(value, CLAUDE_MINIMUM_VERSION) ?? -1) >= 0 ? value : null;
}

function parseAgyVersionOutput(stdout: string): string | null {
  const firstLine = stdout.trim().split(/\r?\n/u)[0]?.trim() ?? '';
  if (!firstLine) return null;
  const match = /(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?)/u.exec(firstLine);
  return match ? validateAgyVersion(match[1]) : null;
}

function parseCodexVersionOutput(stdout: string): string | null {
  const firstLine = stdout.trim().split(/\r?\n/u)[0]?.trim() ?? '';
  const match = CODEX_CLI_OUTPUT_RE.exec(firstLine);
  if (!match) return null;
  return validateCodexVersion(`${match[1]}.${match[2]}.${match[3]}`);
}

async function defaultProbeVersion(
  tool: ManagedCliTool,
  executable: string
): Promise<string | null> {
  try {
    const useShell = process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(executable);
    const { stdout } = await execFileAsync(executable, ['--version'], {
      timeout: 5_000,
      maxBuffer: 16 * 1024,
      windowsHide: true,
      shell: useShell,
    });
    if (tool === 'claude') return parseClaudeVersion(stdout);
    return tool === 'agy' ? parseAgyVersionOutput(stdout) : parseCodexVersionOutput(stdout);
  } catch {
    return null;
  }
}

function readManagedPointer(toolsDir: string, tool: ManagedCliTool): ManagedPointer | null {
  const pointerPath = join(toolsDir, tool, 'current.json');
  if (!existsSync(pointerPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(pointerPath, 'utf8'));
    if (!isRecord(parsed)) return null;
    const version =
      tool === 'agy'
        ? validateAgyVersion(parsed.version)
        : tool === 'claude'
          ? validateClaudeVersion(parsed.version)
          : validateCodexVersion(parsed.version);
    const executable = typeof parsed.executable === 'string' ? parsed.executable.trim() : '';
    const installedAt = typeof parsed.installedAt === 'string' ? parsed.installedAt : '';
    if (!version || !executable) return null;
    const versionsDir = join(toolsDir, tool, 'versions');
    if (!isWithinDir(versionsDir, executable)) return null;
    if (!existsSync(executable)) return null;
    return { version, executable: resolve(executable), installedAt };
  } catch {
    return null;
  }
}

function writeManagedPointerAtomic(
  toolsDir: string,
  tool: ManagedCliTool,
  pointer: ManagedPointer
): void {
  const toolDir = join(toolsDir, tool);
  mkdirSync(toolDir, { recursive: true, mode: 0o755 });
  const target = join(toolDir, 'current.json');
  const temp = join(toolDir, `current.${randomUUID()}.tmp`);
  writeFileSync(temp, `${JSON.stringify(pointer, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 });
  renameSync(temp, target);
}

function pruneOldVersions(toolsDir: string, tool: ManagedCliTool, keepVersion: string): void {
  const versionsDir = join(toolsDir, tool, 'versions');
  if (!existsSync(versionsDir)) return;
  try {
    const names = readdirSync(versionsDir);
    const sorted = names
      .filter((name) => name !== keepVersion)
      .sort((a, b) => compareSemver(b, a) ?? b.localeCompare(a));
    const stale = sorted.slice(Math.max(0, KEEP_MANAGED_VERSIONS - 1));
    for (const name of stale) {
      try {
        rmSync(join(versionsDir, name), { recursive: true, force: true });
      } catch {
        // Best-effort cleanup; ignore locked directories.
      }
    }
  } catch {
    // Best-effort cleanup.
  }
}

function moveDirectory(src: string, dest: string): void {
  if (existsSync(dest)) {
    rmSync(dest, { recursive: true, force: true });
  }
  mkdirSync(dirname(dest), { recursive: true, mode: 0o755 });
  renameSync(src, dest);
}

function safeResolveCodexFromPrefix(prefixDir: string): string | null {
  const binScript = join(prefixDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  if (existsSync(binScript)) {
    try {
      const resolved = codexExecutable(binScript);
      if (resolved && existsSync(resolved)) return resolved;
    } catch {
      // Fall through to .bin lookup.
    }
  }
  const dotBin = join(
    prefixDir,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'codex.exe' : 'codex'
  );
  if (existsSync(dotBin)) {
    try {
      const resolved = codexExecutable(dotBin);
      if (resolved && existsSync(resolved)) return resolved;
    } catch {
      return null;
    }
  }
  return null;
}

async function defaultInstallCodexIntoDir(stagingDir: string, version: string): Promise<string> {
  const npmCacheDir = join(stagingDir, '.npm-cache');
  const npmLogsDir = join(stagingDir, '.npm-logs');
  mkdirSync(npmCacheDir, { recursive: true, mode: 0o700 });
  mkdirSync(npmLogsDir, { recursive: true, mode: 0o700 });
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  await execFileAsync(
    npmCmd,
    [
      'install',
      '--prefix',
      stagingDir,
      '--no-audit',
      '--no-fund',
      '--no-save',
      `@openai/codex@${version}`,
    ],
    {
      timeout: DEFAULT_DOWNLOAD_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
      shell: process.platform === 'win32',
      env: {
        ...process.env,
        npm_config_cache: npmCacheDir,
        npm_config_logs_dir: npmLogsDir,
        npm_config_update_notifier: 'false',
      },
    }
  );
  rmSync(npmCacheDir, { recursive: true, force: true });
  rmSync(npmLogsDir, { recursive: true, force: true });
  const binary = safeResolveCodexFromPrefix(stagingDir);
  if (!binary) {
    throw new Error('Installed @openai/codex package did not contain a runnable binary');
  }
  return binary;
}

function findExtractedAgyBinary(extractDir: string): string | null {
  for (const name of ['antigravity', 'agy']) {
    const candidate = join(extractDir, name);
    if (!existsSync(candidate)) continue;
    try {
      const stat = lstatSync(candidate);
      if (stat.isFile() && !stat.isSymbolicLink()) return candidate;
    } catch {
      // ignore
    }
  }
  return null;
}

async function downloadAndVerify(
  fetchImpl: CliFetch,
  url: string,
  destPath: string,
  hash: { algorithm: 'sha512' | 'sha256'; digest: string; size?: number },
  signal?: AbortSignal
): Promise<void> {
  const timeoutSignal = AbortSignal.timeout(DEFAULT_DOWNLOAD_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { 'User-Agent': 'Uimori-CLI-Updater' },
    signal: combinedSignal,
    ...(hash.algorithm === 'sha256' ? { redirect: 'error' } : {}),
  });
  if (!response.ok || !response.body) {
    throw new Error(`Download failed (${response.status})`);
  }
  const hasher = createHash(hash.algorithm);
  let totalBytes = 0;
  const webBody = response.body;
  const nodeStream = Readable.fromWeb(
    webBody as unknown as import('node:stream/web').ReadableStream
  );
  const out = createWriteStream(destPath, { mode: 0o600 });
  nodeStream.on('data', (chunk: Buffer) => {
    totalBytes += chunk.length;
    if (totalBytes > (hash.size ?? MAX_DOWNLOAD_BYTES)) {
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
    throw new Error(
      hash.algorithm === 'sha512'
        ? 'SHA-512 checksum mismatch'
        : 'Claude Code SHA-256 또는 크기가 일치하지 않아요.'
    );
  }
}

export class AgentCliUpdateService {
  private readonly store: Store;
  private readonly toolsDir: string | null;
  private readonly envDisabled: boolean;
  private readonly testMode: boolean;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly custom: Record<ManagedCliTool, string | null>;
  private readonly claudeHome: string;
  private pendingClaude: ActiveBinary | null = null;
  private readonly codexEnabled: boolean;
  private readonly initialDelayMs: number;
  private readonly checkIntervalMs: number;
  private readonly canRun?: () => boolean;
  private readonly onStatusChanged?: () => void;
  private readonly fetchImpl: CliFetch;
  private readonly agyManifestUrl?: string;
  private readonly codexRegistryUrl: string;
  private readonly allowUntrustedDownloadUrl: boolean;
  private readonly probeVersionFn: (
    tool: ManagedCliTool,
    executable: string
  ) => Promise<string | null>;
  private readonly installCodexFn: (stagingDir: string, version: string) => Promise<string>;

  private hooks: Record<ManagedCliTool, ToolRuntimeHooks> = { agy: {}, codex: {}, claude: {} };
  private systemInfo: Record<ManagedCliTool, SystemBinaryInfo> = {
    agy: { command: null, version: null },
    codex: { command: null, version: null },
    claude: { command: null, version: null },
  };
  private managedInfo: Record<ManagedCliTool, ManagedPointer | null> = {
    agy: null,
    codex: null,
    claude: null,
  };
  private toolState: Record<ManagedCliTool, AgentCliToolUpdateStatus>;
  private lastCheckedAt: string | null = null;
  private inFlight: Promise<AgentCliUpdateStatus> | null = null;
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private readonly closeController = new AbortController();
  private closed = false;

  constructor(options: AgentCliUpdateServiceOptions) {
    this.store = options.store;
    this.testMode = options.testMode === true;
    this.envDisabled = options.envAutoUpdateEnabled === false;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
    this.checkIntervalMs = options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
    this.canRun = options.canRun;
    this.onStatusChanged = options.onStatusChanged;
    this.fetchImpl = options.fetchImpl ?? providerFetch;
    this.agyManifestUrl = options.agyManifestUrl;
    this.codexRegistryUrl = options.codexRegistryUrl ?? CODEX_REGISTRY_URL;
    this.allowUntrustedDownloadUrl = options.allowUntrustedDownloadUrl === true;
    this.probeVersionFn = options.probeVersion ?? defaultProbeVersion;
    this.installCodexFn = options.installCodexIntoDir ?? defaultInstallCodexIntoDir;

    if (options.toolsDir !== undefined) {
      this.toolsDir = options.toolsDir ? resolve(options.toolsDir) : null;
    } else if (options.dbPath && options.dbPath !== ':memory:') {
      this.toolsDir = resolve(dirname(resolve(options.dbPath)), 'cli-tools');
    } else {
      this.toolsDir = null;
    }

    this.codexEnabled = options.codexEnabled === true;
    this.claudeHome = join(
      resolveAcpPaths(options.dbPath, { homeDir: options.acpHomeDir }).homeDir,
      'claude'
    );
    const customSpec = (tool: ManagedCliTool, raw?: string) =>
      isCustomExecutableSpec(raw, tool) ? raw!.trim() : null;
    this.custom = {
      agy: customSpec('agy', options.agyExecutable),
      codex: customSpec('codex', options.codexExecutable),
      claude: customSpec('claude', options.claudeExecutable),
    };

    this.reloadManagedPointers();
    this.toolState = {
      agy: this.buildInitialToolStatus('agy'),
      codex: this.buildInitialToolStatus('codex'),
      claude: this.buildInitialToolStatus('claude'),
    };
  }

  attachRuntime(tool: ManagedCliTool, hooks: ToolRuntimeHooks): void {
    this.hooks[tool] = hooks;
  }

  private reloadManagedPointers(): void {
    for (const tool of CLI_TOOLS)
      this.managedInfo[tool] = this.toolsDir ? readManagedPointer(this.toolsDir, tool) : null;
  }

  private readPersistedAutoUpdate(): boolean {
    const row = this.store.db
      .prepare('SELECT value FROM app_metadata WHERE key=?')
      .get(METADATA_KEY) as { value?: unknown } | undefined;
    if (typeof row?.value !== 'string') return true;
    try {
      const parsed = JSON.parse(row.value);
      if (isRecord(parsed) && typeof parsed.enabled === 'boolean') return parsed.enabled;
    } catch {
      // Fall back to default enabled.
    }
    return true;
  }

  private isAutoUpdateEnabled(): boolean {
    if (this.envDisabled) return false;
    return this.readPersistedAutoUpdate();
  }

  private evaluateToolCapability(tool: ManagedCliTool): {
    enabled: boolean;
    canAutoUpdate: boolean;
    reason: string | null;
  } {
    if (tool === 'codex' && !this.codexEnabled) {
      return { enabled: false, canAutoUpdate: false, reason: 'disabled' };
    }
    const customSpec = this.custom[tool];
    if (customSpec) {
      return { enabled: true, canAutoUpdate: false, reason: 'custom-executable' };
    }
    if (!this.toolsDir) {
      return { enabled: true, canAutoUpdate: false, reason: 'no-storage' };
    }
    if (tool === 'claude') {
      if (!claudePlatform(this.platform, this.arch))
        return { enabled: true, canAutoUpdate: false, reason: 'unsupported-platform' };
      if (!this.managedInfo.claude && !this.systemInfo.claude.command)
        return { enabled: true, canAutoUpdate: false, reason: 'not-installed' };
    }
    if (tool === 'agy' && !this.agyManifestUrl && !agyManifestPlatform(this.platform, this.arch)) {
      return { enabled: true, canAutoUpdate: false, reason: 'unsupported-platform' };
    }
    return { enabled: true, canAutoUpdate: true, reason: null };
  }

  applyPendingClaudeUpdate(): void {
    if (!this.pendingClaude || this.hooks.claude.isBusy?.()) return;
    this.pendingClaude = null;
    this.toolState.claude.state = 'updated';
    this.syncToolMetadata('claude');
    if (!this.closed) this.store.invalidated('settings');
  }

  private activeSelection(tool: ManagedCliTool): ActiveBinary {
    if (tool === 'claude' && this.pendingClaude) return this.pendingClaude;
    const customSpec = this.custom[tool];
    if (customSpec) {
      return {
        source: 'custom',
        executable: customSpec,
        version: this.systemInfo[tool].version,
      };
    }
    const managed = this.managedInfo[tool];
    const system = this.systemInfo[tool];
    if (managed && (!system.command || !system.version)) {
      return { source: 'managed', executable: managed.executable, version: managed.version };
    }
    if (managed && system.version) {
      const cmp = compareSemver(managed.version, system.version);
      if (cmp !== null && cmp > 0) {
        return { source: 'managed', executable: managed.executable, version: managed.version };
      }
    }
    if (system.command) {
      return { source: 'system', executable: system.command, version: system.version };
    }
    return { source: 'missing', executable: null, version: null };
  }

  private buildInitialToolStatus(tool: ManagedCliTool): AgentCliToolUpdateStatus {
    const cap = this.evaluateToolCapability(tool);
    const active = this.activeSelection(tool);
    return {
      enabled: cap.enabled,
      canAutoUpdate: cap.canAutoUpdate,
      reason: cap.reason,
      source: active.source,
      currentVersion: active.version,
      latestVersion: null,
      state: 'idle',
      lastCheckedAt: null,
      lastUpdatedAt: this.managedInfo[tool]?.installedAt || null,
      error: null,
    };
  }

  resolveExecutable(tool: ManagedCliTool): string | undefined {
    const active = this.activeSelection(tool);
    return active.executable ?? undefined;
  }

  async init(): Promise<void> {
    this.reloadManagedPointers();
    if (this.testMode && !this.agyManifestUrl && this.probeVersionFn === defaultProbeVersion) {
      for (const tool of CLI_TOOLS) this.syncToolMetadata(tool);
      return;
    }
    await this.refreshInstalledVersions();
  }

  async refreshInstalledVersions(): Promise<void> {
    this.reloadManagedPointers();
    const agySystem = this.custom.agy
      ? resolveAcpExecutable(this.custom.agy)
      : resolveAcpExecutable('agy');
    let codexSystemCmd: string | undefined;
    try {
      codexSystemCmd = this.custom.codex
        ? codexExecutable(this.custom.codex)
        : codexExecutable(undefined);
    } catch {
      codexSystemCmd = undefined;
    }

    const claude = resolveAcpExecutable(
      this.custom.claude ?? defaultClaudeExecutable(this.claudeHome)
    );
    const claudeCommand = claude.found && !claude.useShell ? claude.command : null;
    const [agyVer, codexVer, claudeVer] = await Promise.all([
      agySystem.found ? this.probeVersionFn('agy', agySystem.command) : Promise.resolve(null),
      this.codexEnabled && codexSystemCmd
        ? this.probeVersionFn('codex', codexSystemCmd)
        : Promise.resolve(null),
      claudeCommand ? this.probeVersionFn('claude', claudeCommand) : null,
    ]);

    this.systemInfo.claude = { command: claudeCommand, version: claudeVer };
    this.systemInfo.agy = {
      command: agySystem.found ? agySystem.command : null,
      version: agyVer,
    };
    this.systemInfo.codex = {
      command: codexSystemCmd ?? null,
      version: codexVer,
    };
    for (const tool of CLI_TOOLS) this.syncToolMetadata(tool);
  }

  private syncToolMetadata(tool: ManagedCliTool): void {
    const cap = this.evaluateToolCapability(tool);
    const active = this.activeSelection(tool);
    const current = this.toolState[tool];
    this.toolState[tool] = {
      ...current,
      enabled: cap.enabled,
      canAutoUpdate: cap.canAutoUpdate,
      reason: cap.reason,
      source: active.source,
      currentVersion: active.version,
      lastUpdatedAt: current.lastUpdatedAt ?? (this.managedInfo[tool]?.installedAt || null),
    };
  }

  startScheduler(): void {
    if (this.closed || this.testMode || this.envDisabled || !this.toolsDir) return;
    if (this.initialTimer || this.intervalTimer) return;
    const trigger = () => {
      if (this.closed || !this.isAutoUpdateEnabled()) return;
      if (this.canRun && !this.canRun()) return;
      void this.checkAndUpdate({ apply: true }).catch(() => {});
    };
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      trigger();
    }, this.initialDelayMs);
    this.initialTimer.unref?.();

    this.intervalTimer = setInterval(trigger, this.checkIntervalMs);
    this.intervalTimer.unref?.();
  }

  status(): AgentCliUpdateStatus {
    for (const tool of CLI_TOOLS) this.syncToolMetadata(tool);
    return {
      autoUpdateEnabled: this.isAutoUpdateEnabled(),
      envDisabled: this.envDisabled,
      checkIntervalHours: Math.max(1, Math.round(this.checkIntervalMs / (60 * 60 * 1000))),
      running: this.inFlight !== null,
      lastCheckedAt: this.lastCheckedAt,
      tools: {
        agy: { ...this.toolState.agy },
        codex: { ...this.toolState.codex },
        claude: { ...this.toolState.claude },
      },
    };
  }

  updateSettings(autoUpdateEnabled: boolean): AgentCliUpdateStatus {
    this.store.db
      .prepare(
        'INSERT INTO app_metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
      )
      .run(METADATA_KEY, JSON.stringify({ enabled: autoUpdateEnabled }));
    this.store.invalidated('settings');
    return this.status();
  }

  checkAndUpdate(options?: {
    apply?: boolean;
    tool?: ManagedCliTool;
  }): Promise<AgentCliUpdateStatus> {
    if (this.inFlight) return this.inFlight;
    const shouldApply = options?.apply ?? this.isAutoUpdateEnabled();
    const targets: readonly ManagedCliTool[] = options?.tool ? [options.tool] : CLI_TOOLS;
    this.inFlight = (async () => {
      await this.refreshInstalledVersions();
      for (const tool of targets) {
        await this.processTool(tool, shouldApply);
      }
      this.lastCheckedAt = new Date().toISOString();
      this.onStatusChanged?.();
      this.store.invalidated('settings');
      return { ...this.status(), running: false };
    })().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async processTool(tool: ManagedCliTool, shouldApply: boolean): Promise<void> {
    const cap = this.evaluateToolCapability(tool);
    if (!cap.enabled || (tool === 'claude' && !cap.canAutoUpdate)) {
      this.syncToolMetadata(tool);
      return;
    }
    const checkedAt = new Date().toISOString();
    const active = this.activeSelection(tool);
    if (tool === 'claude' && this.pendingClaude) return;
    this.toolState[tool] = {
      ...this.toolState[tool],
      state: 'checking',
      error: null,
      lastCheckedAt: checkedAt,
    };

    try {
      if (tool === 'agy') {
        await this.processAgy(active.version, cap.canAutoUpdate, shouldApply, checkedAt);
      } else {
        await this.processVersioned(tool, active, cap.canAutoUpdate && shouldApply, checkedAt);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.toolState[tool] = {
        ...this.toolState[tool],
        state: 'error',
        lastCheckedAt: checkedAt,
        error: message.slice(0, 300),
      };
    }
  }

  private async processAgy(
    currentVersion: string | null,
    canAutoUpdate: boolean,
    shouldApply: boolean,
    checkedAt: string
  ): Promise<void> {
    const platform = agyManifestPlatform(this.platform, this.arch);
    const manifestUrl =
      this.agyManifestUrl ?? (platform ? `${AGY_MANIFEST_BASE}/${platform}.json` : null);
    if (!manifestUrl) {
      this.syncToolMetadata('agy');
      this.toolState.agy = {
        ...this.toolState.agy,
        state: 'idle',
        lastCheckedAt: checkedAt,
        reason: 'unsupported-platform',
      };
      return;
    }
    const response = await this.fetchImpl(manifestUrl, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'Uimori-CLI-Updater' },
      signal: AbortSignal.any([
        this.closeController.signal,
        AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
      ]),
    });
    if (!response.ok) {
      throw new Error(`Antigravity 릴리스 매니페스트 조회 실패 (${response.status})`);
    }
    const payload = (await response.json()) as unknown;
    if (!isRecord(payload))
      throw new Error('Antigravity 릴리스 매니페스트 형식이 올바르지 않아요.');
    const latestVersion = validateAgyVersion(payload.version);
    const downloadUrl = typeof payload.url === 'string' ? payload.url.trim() : '';
    const sha512 = typeof payload.sha512 === 'string' ? payload.sha512.trim() : '';
    if (!latestVersion || !downloadUrl || !SHA512_HEX_RE.test(sha512)) {
      throw new Error('Antigravity 릴리스 매니페스트 필드가 누락됐어요.');
    }
    if (!this.allowUntrustedDownloadUrl && !isTrustedAgyDownloadUrl(downloadUrl)) {
      throw new Error('허용되지 않은 Antigravity 다운로드 호스트예요.');
    }

    const cmp = currentVersion ? compareSemver(latestVersion, currentVersion) : 1;
    if (cmp !== null && cmp <= 0) {
      this.syncToolMetadata('agy');
      this.toolState.agy = {
        ...this.toolState.agy,
        latestVersion,
        state: 'up-to-date',
        lastCheckedAt: checkedAt,
        error: null,
      };
      return;
    }

    if (!canAutoUpdate || !shouldApply || !this.toolsDir) {
      this.syncToolMetadata('agy');
      this.toolState.agy = {
        ...this.toolState.agy,
        latestVersion,
        state: 'update-available',
        lastCheckedAt: checkedAt,
        error: null,
      };
      return;
    }

    this.toolState.agy = {
      ...this.toolState.agy,
      latestVersion,
      state: 'updating',
      lastCheckedAt: checkedAt,
      error: null,
    };

    const stagingDir = join(this.toolsDir, 'staging', `agy-${latestVersion}-${randomUUID()}`);
    mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
    try {
      const isTarGz = /\.tar\.gz(?:$|\?)/iu.test(downloadUrl);
      const payloadPath = join(stagingDir, isTarGz ? 'agy.tar.gz' : 'agy');
      await downloadAndVerify(
        this.fetchImpl,
        downloadUrl,
        payloadPath,
        { algorithm: 'sha512', digest: sha512 },
        this.closeController.signal
      );

      let stagedBinary: string;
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
        for (const entry of entries) {
          if (entry.startsWith('/') || entry.includes('..') || entry.includes('\\')) {
            throw new Error('Archive contained unsafe path entry');
          }
        }
        const extractDir = join(stagingDir, 'extracted');
        mkdirSync(extractDir, { recursive: true, mode: 0o700 });
        await execFileAsync('tar', ['-xzf', payloadPath, '-C', extractDir], {
          timeout: 30_000,
          maxBuffer: 1024 * 1024,
          windowsHide: true,
        });
        const found = findExtractedAgyBinary(extractDir);
        if (!found) throw new Error('Extracted Antigravity archive did not contain binary');
        stagedBinary = found;
      } else {
        stagedBinary = payloadPath;
      }

      if (this.platform !== 'win32') {
        chmodSync(stagedBinary, 0o755);
      }

      const verifiedVersion = await this.probeVersionFn('agy', stagedBinary);
      if (!verifiedVersion) {
        throw new Error('Downloaded Antigravity binary failed --version smoke check');
      }

      const finalVersionDir = join(this.toolsDir, 'agy', 'versions', latestVersion);
      const finalBinaryName = this.platform === 'win32' ? 'agy.exe' : 'agy';
      const finalBinaryPath = join(finalVersionDir, finalBinaryName);
      mkdirSync(finalVersionDir, { recursive: true, mode: 0o755 });
      copyFileSync(stagedBinary, finalBinaryPath);
      if (this.platform !== 'win32') {
        chmodSync(finalBinaryPath, 0o755);
      }

      const installedAt = new Date().toISOString();
      writeManagedPointerAtomic(this.toolsDir, 'agy', {
        version: latestVersion,
        executable: finalBinaryPath,
        installedAt,
      });
      this.reloadManagedPointers();
      pruneOldVersions(this.toolsDir, 'agy', latestVersion);

      const applyOutcome = await this.hooks.agy.applyUpdatedExecutable?.();
      this.syncToolMetadata('agy');
      this.toolState.agy = {
        ...this.toolState.agy,
        latestVersion,
        state: applyOutcome === 'pending-restart' ? 'pending-restart' : 'updated',
        lastCheckedAt: checkedAt,
        lastUpdatedAt: installedAt,
        error: null,
      };
    } finally {
      rmSync(stagingDir, { recursive: true, force: true });
    }
  }

  private async codexVersion(): Promise<string> {
    const response = await this.fetchImpl(this.codexRegistryUrl, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'Uimori-CLI-Updater' },
      signal: AbortSignal.any([
        this.closeController.signal,
        AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
      ]),
    });
    if (!response.ok) {
      throw new Error(`Codex 최신 버전 조회 실패 (${response.status})`);
    }
    const payload = (await response.json()) as unknown;
    const latestVersion = isRecord(payload) ? validateCodexVersion(payload.version) : null;
    if (!latestVersion) {
      throw new Error('지원되는 안정 버전의 Codex 정보를 확인하지 못했어요.');
    }

    return latestVersion;
  }

  private async claudeRelease(file: string): Promise<Response> {
    const response = await this.fetchImpl(`${CLAUDE_RELEASES}/${file}`, {
      method: 'GET',
      redirect: 'error',
      headers: { 'User-Agent': 'Uimori-CLI-Updater' },
      signal: AbortSignal.any([
        this.closeController.signal,
        AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
      ]),
    });
    if (!response.ok)
      throw new Error(`Claude Code 안정 버전 조회에 실패했어요 (${response.status}).`);
    return response;
  }

  private async claudeVersion(): Promise<string> {
    const version = validateClaudeVersion(
      (await (await this.claudeRelease('stable')).text()).trim()
    );
    if (!version) throw new Error('Claude Code 안정 버전을 확인하지 못했어요.');
    return version;
  }

  private async installClaude(stagingDir: string, version: string): Promise<string> {
    const platform = claudePlatform(this.platform, this.arch);
    const manifest: unknown = await (await this.claudeRelease(`${version}/manifest.json`)).json();
    const entry =
      platform && isRecord(manifest) && manifest.version === version && isRecord(manifest.platforms)
        ? manifest.platforms[platform]
        : null;
    const name = this.platform === 'win32' ? 'claude.exe' : 'claude';
    if (
      !isRecord(entry) ||
      entry.binary !== name ||
      typeof entry.checksum !== 'string' ||
      !/^[0-9a-f]{64}$/iu.test(entry.checksum) ||
      typeof entry.size !== 'number' ||
      !Number.isSafeInteger(entry.size) ||
      entry.size <= 0 ||
      entry.size > MAX_DOWNLOAD_BYTES
    )
      throw new Error('Claude Code 배포 정보가 올바르지 않아요.');
    const path = join(stagingDir, name);
    await downloadAndVerify(
      this.fetchImpl,
      `${CLAUDE_RELEASES}/${version}/${platform}/${name}`,
      path,
      { algorithm: 'sha256', digest: entry.checksum, size: entry.size },
      this.closeController.signal
    );
    if (this.platform !== 'win32') chmodSync(path, 0o755);
    return path;
  }

  private async processVersioned(
    tool: 'codex' | 'claude',
    active: ActiveBinary,
    shouldApply: boolean,
    checkedAt: string
  ): Promise<void> {
    const currentVersion = active.version;
    const latestVersion = tool === 'codex' ? await this.codexVersion() : await this.claudeVersion();
    const cmp = currentVersion ? compareSemver(latestVersion, currentVersion) : 1;
    if (cmp !== null && cmp <= 0) {
      this.syncToolMetadata(tool);
      this.toolState[tool] = {
        ...this.toolState[tool],
        latestVersion,
        state: 'up-to-date',
        lastCheckedAt: checkedAt,
        error: null,
      };
      return;
    }

    if (!shouldApply || !this.toolsDir) {
      this.syncToolMetadata(tool);
      this.toolState[tool] = {
        ...this.toolState[tool],
        latestVersion,
        state: 'update-available',
        lastCheckedAt: checkedAt,
        error: null,
      };
      return;
    }

    this.toolState[tool] = {
      ...this.toolState[tool],
      latestVersion,
      state: 'updating',
      lastCheckedAt: checkedAt,
      error: null,
    };

    const stagingDir = join(this.toolsDir, 'staging', `${tool}-${latestVersion}-${randomUUID()}`);
    mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
    try {
      const stagedBinary =
        tool === 'codex'
          ? await this.installCodexFn(stagingDir, latestVersion)
          : await this.installClaude(stagingDir, latestVersion);
      this.closeController.signal.throwIfAborted();
      if (!isWithinDir(stagingDir, stagedBinary)) {
        throw new Error('Installed CLI escaped staging directory');
      }
      const verifiedVersion = await this.probeVersionFn(tool, stagedBinary);
      if (verifiedVersion !== latestVersion) {
        throw new Error(
          `${tool === 'claude' ? 'Claude Code' : 'Codex'} 실행 파일의 버전이 일치하지 않아요.`
        );
      }

      this.closeController.signal.throwIfAborted();
      if (this.canRun && !this.canRun())
        throw new Error('점검 중이라 업데이트를 적용하지 않았어요.');
      const relBinary = relative(stagingDir, stagedBinary);
      const finalVersionDir = join(this.toolsDir, tool, 'versions', latestVersion);
      moveDirectory(stagingDir, finalVersionDir);
      const finalBinaryPath = resolve(finalVersionDir, relBinary);
      if (!existsSync(finalBinaryPath) || !isWithinDir(finalVersionDir, finalBinaryPath)) {
        throw new Error('Relocated CLI binary missing after move');
      }

      const installedAt = new Date().toISOString();
      writeManagedPointerAtomic(this.toolsDir, tool, {
        version: latestVersion,
        executable: finalBinaryPath,
        installedAt,
      });
      this.reloadManagedPointers();
      pruneOldVersions(this.toolsDir, tool, latestVersion);

      if (tool === 'claude' && this.hooks.claude.isBusy?.()) this.pendingClaude = active;
      const applyOutcome = await this.hooks[tool].applyUpdatedExecutable?.();
      this.syncToolMetadata(tool);
      this.toolState[tool] = {
        ...this.toolState[tool],
        latestVersion,
        state:
          (tool === 'claude' && this.pendingClaude) || applyOutcome === 'pending-restart'
            ? 'pending-restart'
            : 'updated',
        lastCheckedAt: checkedAt,
        lastUpdatedAt: installedAt,
        error: null,
      };
    } finally {
      if (existsSync(stagingDir)) {
        rmSync(stagingDir, { recursive: true, force: true });
      }
    }
  }

  close(): void {
    this.closed = true;
    this.closeController.abort();
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }
}
