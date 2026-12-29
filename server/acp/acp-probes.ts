import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AcpConfigOption, AcpConnectionState, AcpQuotaSnapshot } from '../../core/acp.js';
import type { Store } from '../store.js';
import type { AcpPaths } from './acp-environment.js';
import { resolveAcpExecutable } from './acp-process.js';
import { probeAcpQuota, type AcpQuotaProbeResult } from './acp-quota.js';
import { mergeAgyConfigOptions, probeAgyModels, type AcpModelsProbeResult } from './agy-models.js';

const execFileAsync = promisify(execFile);

const ACP_QUOTA_CACHE_MS = 30_000;
const ACP_MODELS_CACHE_MS = 10 * 60 * 1000;
const ACP_MODELS_RETRY_MS = 30_000;
const ACP_VERSION_RETRY_MS = 30_000;

export type AcpProbeHost = {
  readonly store: Store;
  readonly paths: AcpPaths;
  readonly signal: AbortSignal;
  readonly customArgs?: string[];
  readonly testMode: boolean;
  readonly quotaProbeFn?: (executable: string, paths: AcpPaths) => Promise<AcpQuotaProbeResult>;
  readonly modelsProbeFn?: (executable: string, paths: AcpPaths) => Promise<AcpModelsProbeResult>;
  currentExecutable(): string;
  isProcAlive(): boolean;
  getState(): AcpConnectionState;
  setState(next: AcpConnectionState): void;
};

export class AcpProbeManager {
  version: string | null = null;
  configOptions: AcpConfigOption[] = [];
  quota: AcpQuotaSnapshot | null = null;

  private quotaAt = 0;
  private quotaPromise: Promise<void> | null = null;
  private modelsAt = 0;
  private modelsRetryAt = 0;
  private modelsPromise: Promise<void> | null = null;
  private probedVersion = false;
  private versionRetryAt = 0;
  private versionPromise: Promise<void> | null = null;

  private readonly host: AcpProbeHost;

  constructor(host: AcpProbeHost) {
    this.host = host;
  }

  private get closed() {
    return this.host.signal.aborted;
  }

  get hasPendingModels(): boolean {
    return this.modelsPromise !== null;
  }

  get hasPendingQuota(): boolean {
    return this.quotaPromise !== null;
  }

  reset(): void {
    this.probedVersion = false;
    this.version = null;
    this.versionRetryAt = 0;
    this.quotaAt = 0;
    this.modelsAt = 0;
    this.modelsRetryAt = 0;
    this.configOptions = [];
  }

  invalidateQuota(): void {
    this.quotaAt = 0;
    this.modelsRetryAt = 0;
  }

  clearConfigOptions(): void {
    this.configOptions = [];
  }

  setConfigOptions(options: AcpConfigOption[]): void {
    this.configOptions = options;
    this.modelsAt = Date.now();
  }

  pendingPromises(): (Promise<void> | null)[] {
    return [this.versionPromise, this.quotaPromise, this.modelsPromise];
  }

  async probeVersionIfNeeded(options?: { notify?: boolean }): Promise<void> {
    if (this.closed || this.version || this.host.customArgs || this.host.testMode) return;
    if (this.probedVersion && Date.now() < this.versionRetryAt) return;
    if (this.versionPromise) {
      await this.versionPromise;
      return;
    }
    const resolved = resolveAcpExecutable(this.host.currentExecutable());
    if (!resolved.found) {
      this.host.setState('missing');
      return;
    }
    this.probedVersion = true;
    const notify = options?.notify === true;
    let shouldNotify = false;
    this.versionPromise = (async () => {
      try {
        const { stdout } = await execFileAsync(resolved.command, ['--version'], {
          timeout: 4_000,
          windowsHide: true,
          shell: resolved.useShell,
          signal: this.host.signal,
        });
        if (this.closed) return;
        const text = stdout.trim();
        if (text) {
          this.version = text.split(/\r?\n/u)[0]!.trim();
          this.versionRetryAt = 0;
          shouldNotify = notify;
        } else {
          this.versionRetryAt = Date.now() + ACP_VERSION_RETRY_MS;
        }
      } catch {
        // Non-fatal; version will also be reported by initialize.
        this.versionRetryAt = Date.now() + ACP_VERSION_RETRY_MS;
      }
    })().finally(() => {
      this.versionPromise = null;
      if (shouldNotify && !this.closed) this.host.store.invalidated('acp-status');
    });
    await this.versionPromise;
  }

  async probeQuotaIfNeeded(options?: { force?: boolean; notify?: boolean }): Promise<void> {
    if (this.closed) return;
    if (!this.host.quotaProbeFn && (this.host.customArgs || this.host.testMode)) return;
    const activeState = this.host.isProcAlive() ? 'running' : this.host.getState();
    if (activeState !== 'idle' && activeState !== 'running') return;
    const force = options?.force === true;
    if (!force && this.quotaAt > 0 && Date.now() - this.quotaAt < ACP_QUOTA_CACHE_MS) return;
    if (this.quotaPromise) {
      await this.quotaPromise;
      return;
    }
    const executable = this.host.currentExecutable();
    const runner = this.host.quotaProbeFn
      ? (cmd: string, paths: AcpPaths) => this.host.quotaProbeFn!(cmd, paths)
      : (cmd: string, paths: AcpPaths) => probeAcpQuota(cmd, paths, { signal: this.host.signal });
    const notify = options?.notify === true;
    let shouldNotify = false;
    this.quotaPromise = (async () => {
      try {
        const result = await runner(executable, this.host.paths);
        if (this.closed) return;
        if (result.authRequired) {
          this.quota = null;
          this.quotaAt = Date.now();
          if (!this.host.isProcAlive()) this.host.setState('login_required');
          return;
        }
        this.quota = result.quota;
        this.quotaAt = Date.now();
      } catch {
        this.quotaAt = Date.now();
      } finally {
        shouldNotify = notify && !this.closed;
      }
    })().finally(() => {
      this.quotaPromise = null;
      if (shouldNotify && !this.closed) this.host.store.invalidated('acp-status');
    });
    await this.quotaPromise;
  }

  async probeModelsIfNeeded(options?: { force?: boolean; notify?: boolean }): Promise<void> {
    if (this.closed) return;
    if (!this.host.modelsProbeFn && (this.host.customArgs || this.host.testMode)) return;
    const activeState = this.host.isProcAlive() ? 'running' : this.host.getState();
    if (activeState !== 'idle' && activeState !== 'running') return;
    const force = options?.force === true;
    if (!force) {
      if (
        this.configOptions.length > 0 &&
        this.modelsAt > 0 &&
        Date.now() - this.modelsAt < ACP_MODELS_CACHE_MS
      ) {
        return;
      }
      if (this.configOptions.length === 0 && Date.now() < this.modelsRetryAt) {
        return;
      }
    }
    if (this.modelsPromise) {
      await this.modelsPromise;
      return;
    }
    const executable = this.host.currentExecutable();
    const runner = this.host.modelsProbeFn
      ? (cmd: string, paths: AcpPaths) => this.host.modelsProbeFn!(cmd, paths)
      : (cmd: string, paths: AcpPaths) => probeAgyModels(cmd, paths, { signal: this.host.signal });
    const notify = options?.notify === true;
    let shouldNotify = false;
    this.modelsPromise = (async () => {
      try {
        const result = await runner(executable, this.host.paths);
        if (this.closed) return;
        if (result.authRequired) {
          this.configOptions = [];
          this.modelsAt = Date.now();
          this.modelsRetryAt = 0;
          if (!this.host.isProcAlive()) this.host.setState('login_required');
          return;
        }
        if (result.configOptions.length) {
          this.configOptions = this.host.isProcAlive()
            ? mergeAgyConfigOptions(result.configOptions, this.configOptions)
            : result.configOptions;
          this.modelsAt = Date.now();
          this.modelsRetryAt = 0;
        } else {
          this.modelsRetryAt = Date.now() + ACP_MODELS_RETRY_MS;
        }
      } catch {
        // Non-fatal; session/new and session/load also populate live configOptions.
        this.modelsRetryAt = Date.now() + ACP_MODELS_RETRY_MS;
      } finally {
        shouldNotify = notify && !this.closed;
      }
    })().finally(() => {
      this.modelsPromise = null;
      if (shouldNotify && !this.closed) this.host.store.invalidated('acp-status');
    });
    await this.modelsPromise;
  }
}
