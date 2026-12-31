import { existsSync, realpathSync } from 'node:fs';
import { delimiter, dirname, extname, isAbsolute, join } from 'node:path';
import type { CodexRuntimeStatus } from '#contracts';
import {
  CODEX_BUILTIN_TOOLS,
  CODEX_ENDPOINT,
  type CodexNativeRequest,
} from '../../core/codex-protocol.js';
import type { ContextBudget } from '../../core/context-budget.js';
import type { IllustrationImageMime } from '../../core/illustration.js';
import type { Connection, ModelGeneration } from '../../core/product.js';
import {
  type Json,
  type ProviderConnection,
  ProviderContractError,
  type ProviderExecutionOptions,
  type ProviderRequest,
  type ProviderResult,
  type ProviderRole,
  type ProviderUsage,
} from '../../core/transport.js';
import { type CodexProcess, CodexProcessError } from './codex-process.js';

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

export const boundedString = (v: unknown, max = 300): v is string =>
  typeof v === 'string' && !!v.trim() && v.length <= max;

export const nonNegativeInt = (v: unknown): v is number =>
  Number.isSafeInteger(v) && Number(v) >= 0;

export const tokenUsageBreakdown = (value: unknown): Record<string, number> | undefined => {
  if (!isRecord(value)) return undefined;
  const result: Record<string, number> = {};
  for (const name of [
    'totalTokens',
    'inputTokens',
    'cachedInputTokens',
    'cacheWriteInputTokens',
    'outputTokens',
    'reasoningOutputTokens',
  ])
    if (nonNegativeInt(value[name])) result[name] = value[name];
  return Object.keys(result).length ? result : undefined;
};

export const contractError = (code: string): never => {
  throw new ProviderContractError(code);
};

export const safeCodexError = (value: unknown) =>
  value instanceof CodexProcessError || value instanceof ProviderContractError
    ? value.message
    : 'CODEX_UNAVAILABLE';

export const emptyCodexUsage = (): ProviderUsage => ({
  inputTokens: null,
  outputTokens: null,
  costUsd: null,
  raw: { kind: 'codex-agent-turn', modelCalls: null },
  priceRevision: null,
});

export const codexFailure = (code: string, usage = emptyCodexUsage()): ProviderResult => ({
  status: code === 'CANCELLED' ? 'cancelled' : 'error',
  text: '',
  toolCalls: [],
  refusal: null,
  error: { code },
  usage,
  opaqueState: null,
});

export type CodexRuntimeOptions = {
  enabled?: boolean;
  executable?: string;
  resolveExecutable?: () => string | undefined;
  maxConcurrent?: number;
  launch?: { command: string; args: string[]; env?: NodeJS.ProcessEnv };
};

export type CodexExecutionOptions = ProviderExecutionOptions;
export type CodexAgentRequest = CodexNativeRequest;

export type CodexToolOutcome =
  | {
      success: boolean;
      text: string;
      complete?: false;
      images?: Pick<
        import('../../core/request-images.js').ResolvedRequestImage,
        'mime' | 'base64'
      >[];
    }
  | { success: true; text: string; complete: true };

export type CodexAgentExecutionOptions = CodexExecutionOptions & {
  onToolCall(
    call: { name: string; arguments: Json; callId: string },
    signal: AbortSignal
  ): Promise<CodexToolOutcome>;
  onCommentary?: (text: string) => void | Promise<void>;
  onSteerReady?: (steer: (text: string) => Promise<void>) => (() => void) | undefined;
};

export type CodexImageRequest = {
  modelId: string;
  contextBudget?: ContextBudget;
  reasoningEffort?: ModelGeneration['reasoningEffort'];
  developerInstructions: string;
  text: string;
  outputSchema: Json;
  references: { mime: string; base64: string }[];
};

export type CodexImageResult = {
  status: 'completed' | 'error' | 'cancelled';
  images: { mime: IllustrationImageMime; bytes: Buffer }[];
  revisedPrompt: string | null;
  text: string;
  usage: ProviderUsage;
  error: { code: string; usageLimit?: { limitId: string; resetsAt: number | null } } | null;
};

export interface CodexSession {
  execute(request: ProviderRequest, options: CodexExecutionOptions): Promise<ProviderResult>;
  executeAgent(
    request: CodexAgentRequest,
    options: CodexAgentExecutionOptions
  ): Promise<ProviderResult>;
  generateImage(
    request: CodexImageRequest,
    options: CodexExecutionOptions
  ): Promise<CodexImageResult>;
  close(): Promise<void>;
}

export interface CodexRuntimeService {
  createSession?(connection: ProviderConnection): CodexSession;
  status(): Promise<CodexRuntimeStatus>;
  login(): Promise<CodexRuntimeStatus>;
  cancelLogin(): Promise<CodexRuntimeStatus>;
  logout(): Promise<CodexRuntimeStatus>;
  catalog(): Promise<Connection['catalog']>;
  applyUpdatedExecutable?(): Promise<'applied' | 'pending-restart'>;
  execute(
    connection: ProviderConnection,
    request: ProviderRequest,
    options: CodexExecutionOptions
  ): Promise<ProviderResult>;
  executeAgent(
    connection: ProviderConnection,
    request: CodexAgentRequest,
    options: CodexAgentExecutionOptions
  ): Promise<ProviderResult>;
  generateImage(
    connection: ProviderConnection,
    request: CodexImageRequest,
    options: CodexExecutionOptions
  ): Promise<CodexImageResult>;
  close(): Promise<void>;
}

export type CodexDynamicFunctionTool = {
  type: 'function';
  name: string;
  description: string;
  inputSchema: Json;
};

export type CodexDynamicTool =
  | CodexDynamicFunctionTool
  | { type: 'namespace'; name: string; description: string; tools: CodexDynamicFunctionTool[] };

export const CODEX_HOST_TOOL_NAMESPACE = 'uimori';

export type SessionState = {
  process?: CodexProcess;
  threadId?: string;
  signature?: string;
  revision?: number;
  slots?: Slots;
  busy: boolean;
  closed: boolean;
  maxWriteBytes?: number;
  history: Json[];
  reportedTokens?: number;
  unmeasuredContext?: boolean;
};

export type TurnPlan = {
  role: ProviderRole;
  contextBudget?: ContextBudget;
  modelId: string;
  effort?: string;
  baseInstructions?: string;
  developerInstructions: string;
  input: Json[];
  imagePrompt?: ProviderRequest['prompt'];
  outputSchema?: Json;
  descriptor: Json;
  stablePrefix: string;
  config: Record<string, unknown>;
  maxLineBytes?: number;
  maxWriteBytes?: number;
  allowedItems: readonly string[];
  dynamicTools?: CodexDynamicTool[];
  onToolCall?: CodexAgentExecutionOptions['onToolCall'];
  toolNames?: Map<string, string>;
  onCommentary?: CodexAgentExecutionOptions['onCommentary'];
  onSteerReady?: CodexAgentExecutionOptions['onSteerReady'];
  onItem?: (item: Record<string, unknown>, method: 'item/started' | 'item/completed') => void;
};

export type TurnOutcome =
  | { ok: true; output: string; usage: ProviderUsage }
  | { ok: false; code: string; usage: ProviderUsage };

export class Slots {
  occupied = 0;
  private waiters: { resolve(): void; reject(error: Error): void; cleanup(): void }[] = [];
  readonly limit: number;
  private readonly maxWaiting: number;

  constructor(limit: number, maxWaiting: number) {
    this.limit = limit;
    this.maxWaiting = maxWaiting;
  }

  async acquire(signal: AbortSignal, closed: boolean): Promise<void> {
    if (signal.aborted) contractError('CANCELLED');
    if (closed) contractError('CODEX_CLOSED');
    if (this.occupied < this.limit) {
      this.occupied++;
      return;
    }
    if (this.waiters.length >= this.maxWaiting) contractError('CODEX_BUSY');
    await new Promise<void>((resolve, reject) => {
      const aborted = () => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        waiter.cleanup();
        reject(new ProviderContractError('CANCELLED'));
      };
      const waiter = {
        resolve,
        reject,
        cleanup: () => signal.removeEventListener('abort', aborted),
      };
      this.waiters.push(waiter);
      signal.addEventListener('abort', aborted, { once: true });
      if (signal.aborted) aborted();
    });
  }

  release(): void {
    this.occupied--;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.cleanup();
      this.occupied++;
      waiter.resolve();
    }
  }

  rejectWaiting(code: string): void {
    for (const waiter of this.waiters.splice(0)) {
      waiter.cleanup();
      waiter.reject(new ProviderContractError(code));
    }
  }
}

export function codexExecutable(
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  if (explicit && (!isAbsolute(explicit) || /\.(?:cmd|bat|ps1)$/i.test(explicit)))
    contractError('CODEX_EXECUTABLE_INVALID');
  const platform = process.platform;
  const arch = process.arch;
  const triple =
    platform === 'win32'
      ? `${arch === 'arm64' ? 'aarch64' : 'x86_64'}-pc-windows-msvc`
      : platform === 'darwin'
        ? `${arch === 'arm64' ? 'aarch64' : 'x86_64'}-apple-darwin`
        : `${arch === 'arm64' ? 'aarch64' : 'x86_64'}-unknown-linux-musl`;
  const native = (packageRoot: string) =>
    join(
      packageRoot,
      'node_modules',
      '@openai',
      `codex-${platform === 'win32' ? 'win32' : platform}-${arch}`,
      'vendor',
      triple,
      'bin',
      platform === 'win32' ? 'codex.exe' : 'codex'
    );
  const candidates = explicit
    ? [explicit]
    : [
        ...(env.PATH ?? env.Path ?? '')
          .split(delimiter)
          .filter(Boolean)
          .map((folder) => join(folder, platform === 'win32' ? 'codex.exe' : 'codex')),
        ...(platform === 'win32' && env.APPDATA
          ? [native(join(env.APPDATA, 'npm', 'node_modules', '@openai', 'codex'))]
          : []),
      ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const file = realpathSync(candidate);
    if (extname(file) === '.js') {
      const binary = native(dirname(dirname(file)));
      if (existsSync(binary)) return realpathSync(binary);
      if (explicit) contractError('CODEX_EXECUTABLE_INVALID');
      continue;
    }
    return file;
  }
  return undefined;
}

export function codexEnvironment(
  home: string,
  work: string,
  env: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const name of [
    'PATH',
    'Path',
    'SYSTEMROOT',
    'SystemRoot',
    'WINDIR',
    'COMSPEC',
    'LANG',
    'LC_ALL',
  ])
    if (env[name]) result[name] = env[name];
  return {
    ...result,
    CODEX_HOME: home,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'appdata'),
    LOCALAPPDATA: join(home, 'localappdata'),
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_DATA_HOME: join(home, 'data'),
    XDG_CACHE_HOME: join(home, 'cache'),
    TMPDIR: work,
    TMP: work,
    TEMP: work,
  };
}

export const CODEX_MIN_VERSION = { major: 0, minor: 180, patch: 0 } as const;

export function isSupportedCodexVersion(major: number, minor: number, patch = 0): boolean {
  if (major !== CODEX_MIN_VERSION.major) return major > CODEX_MIN_VERSION.major;
  if (minor !== CODEX_MIN_VERSION.minor) return minor > CODEX_MIN_VERSION.minor;
  return patch >= CODEX_MIN_VERSION.patch;
}

export const CODEX_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const CODEX_SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const CODEX_ARTIFACT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const CODEX_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const CODEX_LOG_SQLITE_MAX_BYTES = 16 * 1024 * 1024;
export const CODEX_SESSION_DIR_MAX_BYTES = 32 * 1024 * 1024;
export const CODEX_ARTIFACT_DIR_MAX_BYTES = 32 * 1024 * 1024;

export const CODEX_RUNTIME_CONFIG = {
  cli_auth_credentials_store: 'file',
  approval_policy: 'never',
  approvals_reviewer: 'user',
  sandbox_mode: 'read-only',
  web_search: CODEX_BUILTIN_TOOLS.webSearch,
  project_doc_max_bytes: 0,
  check_for_update_on_startup: false,
  'analytics.enabled': false,
  'apps._default.enabled': false,
  'agents.enabled': false,
  'skills.bundled.enabled': false,
  'skills.include_instructions': false,
  'features.apps': false,
  'features.plugins': false,
  'features.remote_plugin': false,
  'features.plugin_sharing': false,
  'features.tool_suggest': false,
  'features.memories': false,
  'features.goals': false,
  'features.hooks': false,
  'features.shell_tool': false,
  'features.unified_exec': false,
  'features.code_mode.enabled': CODEX_BUILTIN_TOOLS.codeMode,
  'features.code_mode.excluded_tool_namespaces': ['functions'],
  'features.code_mode_only': false,
  'features.view_image': false,
  'features.browser_use': false,
  'features.computer_use': false,
  'features.multi_agent_v2': false,
  'features.skip_host_skill_discovery': true,
  'features.workspace_dependencies': false,
  'features.request_permissions_tool': false,
  'features.unbounded_connection_retries': false,
  'features.image_generation': false,
} as const;

export const CODEX_LIVE_WEB_SEARCH_CONFIG = {
  ...CODEX_RUNTIME_CONFIG,
  web_search: 'live',
} as const;

export const CODEX_TEXT_ONLY_CONFIG = {
  ...CODEX_RUNTIME_CONFIG,
  web_search: 'disabled',
  'features.code_mode.enabled': false,
} as const;

export const CODEX_ILLUSTRATION_CONFIG = {
  ...CODEX_TEXT_ONLY_CONFIG,
  'features.image_generation': true,
} as const;

export const TEXT_ONLY_ITEMS = [
  'userMessage',
  'agentMessage',
  'reasoning',
  'plan',
  'sleep',
  'contextCompaction',
] as const;
export const TEXT_ITEMS = [...TEXT_ONLY_ITEMS, 'webSearch', 'functionCallOutput'] as const;

export function assertCodexConnection(connection: ProviderConnection): void {
  if (
    connection.protocol !== 'codex-app-server-v1' ||
    connection.endpoint !== CODEX_ENDPOINT ||
    connection.credentialRef
  )
    contractError('CODEX_INVALID_CONNECTION');
}

export function parseRateLimits(value: unknown): CodexRuntimeStatus['limits'] {
  if (!isRecord(value)) return [];
  const snapshots = isRecord(value.rateLimitsByLimitId)
    ? Object.entries(value.rateLimitsByLimitId).slice(0, 10)
    : [['codex', value.rateLimits]];
  const result: CodexRuntimeStatus['limits'] = [];
  for (const [name, snapshot] of snapshots)
    if (isRecord(snapshot))
      for (const slot of ['primary', 'secondary']) {
        const window = snapshot[slot];
        if (
          isRecord(window) &&
          typeof window.usedPercent === 'number' &&
          Number.isFinite(window.usedPercent)
        )
          result.push({
            name: `${String(name).slice(0, 80)} · ${slot}`,
            usedPercent: Math.min(100, Math.max(0, window.usedPercent)),
            resetsAt: nonNegativeInt(window.resetsAt) ? window.resetsAt : null,
            windowDurationMins:
              nonNegativeInt(window.windowDurationMins) && window.windowDurationMins > 0
                ? window.windowDurationMins
                : null,
          });
      }
  return result;
}

export function parseCredits(value: unknown): CodexRuntimeStatus['credits'] {
  if (!isRecord(value)) return null;
  const snapshot =
    isRecord(value.rateLimitsByLimitId) && isRecord(value.rateLimitsByLimitId.codex)
      ? value.rateLimitsByLimitId.codex
      : value.rateLimits;
  if (!isRecord(snapshot) || !isRecord(snapshot.credits)) return null;
  const credits = snapshot.credits;
  if (typeof credits.hasCredits !== 'boolean' || typeof credits.unlimited !== 'boolean')
    return null;
  const balance =
    typeof credits.balance === 'string' && /^\d+(?:\.\d+)?$/u.test(credits.balance)
      ? Number(credits.balance)
      : null;
  return {
    balance: balance !== null && Number.isFinite(balance) ? balance : null,
    hasCredits: credits.hasCredits,
    unlimited: credits.unlimited,
  };
}
