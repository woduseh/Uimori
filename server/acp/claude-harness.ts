import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import {
  ACP_THOUGHT_ORDER,
  formatAcpThoughtLabel,
  type AcpConfigChoice,
  type AcpConfigOption,
  type AcpHarnessStatus,
} from '../../core/acp.js';
import { type AcpPaths, buildAcpEnvironment } from './acp-environment.js';
import {
  CLAUDE_MINIMUM_VERSION,
  defaultClaudeExecutable,
  parseClaudeVersion,
} from './claude-installation.js';
import { compareSemver } from '../update-check.js';
import { resolveAcpExecutable } from './acp-process.js';
import { HarnessError, type HarnessTurn } from './harness-turn.js';

const runFile = promisify(execFile);
const CLAUDE_MODELS_CACHE_MS = 5 * 60 * 1000;
const CLAUDE_INIT_TIMEOUT_MS = 5_000;
const CLAUDE_MODEL_ID_RE = /^[a-z0-9][a-z0-9._:-]{0,119}$/iu;
const ALLOWED_CLAUDE_EFFORTS = new Set(['default', 'low', 'medium', 'high', 'xhigh', 'max']);

const fallbackModels: AcpConfigChoice[] = [
  { value: 'default', name: '계정 기본 모델' },
  { value: 'sonnet', name: 'Sonnet' },
  { value: 'opus', name: 'Opus' },
  { value: 'haiku', name: 'Haiku' },
  { value: 'fable', name: 'Fable' },
];
const fallbackEfforts: AcpConfigChoice[] = [
  { value: 'default', name: '기본' },
  { value: 'low', name: '낮음' },
  { value: 'medium', name: '중간' },
  { value: 'high', name: '높음' },
  { value: 'xhigh', name: '매우 높음' },
  { value: 'max', name: '최대' },
];
const fallbackConfigOptions: AcpConfigOption[] = [
  {
    id: 'model',
    name: '모델',
    category: 'model',
    currentValue: 'default',
    options: fallbackModels,
  },
  {
    id: 'thought_level',
    category: 'thought_level',
    name: '사고 강도',
    currentValue: 'default',
    options: fallbackEfforts,
  },
];

type RawClaudeModel = {
  value: string;
  displayName: string;
  resolvedModel?: string;
  description?: string;
  overflow?: boolean;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
};

function sortClaudeEfforts(levels: unknown[]): string[] {
  const valid = new Set<string>();
  for (const item of levels) {
    if (typeof item !== 'string') continue;
    const lower = item.trim().toLowerCase();
    if (lower !== 'default' && ALLOWED_CLAUDE_EFFORTS.has(lower)) valid.add(lower);
  }
  return (ACP_THOUGHT_ORDER as readonly string[]).filter((level) => valid.has(level));
}

export function parseClaudeInitModels(payload: unknown): AcpConfigOption[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];
  const root = payload as Record<string, unknown>;
  const outer =
    root.type === 'control_response' && root.response && typeof root.response === 'object'
      ? (root.response as Record<string, unknown>)
      : root;
  const inner =
    outer.response && typeof outer.response === 'object'
      ? (outer.response as Record<string, unknown>)
      : outer;
  const rawModels = Array.isArray(inner.models) ? inner.models : [];
  const entries: RawClaudeModel[] = [];
  const seen = new Set<string>();
  for (const item of rawModels) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    if (typeof row.value !== 'string') continue;
    const value = row.value.trim();
    if (!value || !CLAUDE_MODEL_ID_RE.test(value) || seen.has(value)) continue;
    seen.add(value);
    entries.push({
      value,
      displayName:
        typeof row.displayName === 'string' && row.displayName.trim()
          ? row.displayName.trim()
          : value,
      ...(typeof row.resolvedModel === 'string' && row.resolvedModel.trim()
        ? { resolvedModel: row.resolvedModel.trim() }
        : {}),
      ...(typeof row.description === 'string' && row.description.trim()
        ? { description: row.description.trim() }
        : {}),
      ...(row.overflow === true ? { overflow: true } : {}),
      ...(typeof row.supportsEffort === 'boolean' ? { supportsEffort: row.supportsEffort } : {}),
      ...(Array.isArray(row.supportedEffortLevels)
        ? {
            supportedEffortLevels: row.supportedEffortLevels.filter(
              (level): level is string => typeof level === 'string'
            ),
          }
        : {}),
    });
  }
  if (!entries.length) return [];

  const resolvedNames = new Map<string, string>();
  for (const entry of entries) {
    if (
      entry.value !== 'default' &&
      entry.resolvedModel &&
      !resolvedNames.has(entry.resolvedModel)
    ) {
      resolvedNames.set(entry.resolvedModel, entry.displayName);
    }
  }

  const choices: AcpConfigChoice[] = entries.map((entry) => {
    if (entry.value === 'default') {
      const resolvedLabel = entry.resolvedModel
        ? resolvedNames.get(entry.resolvedModel)
        : undefined;
      return {
        value: 'default',
        name: resolvedLabel ? `기본 (${resolvedLabel})` : '계정 기본 모델',
        description: '계정 기본 추천 모델',
      };
    }
    return {
      value: entry.value,
      name: entry.displayName,
      ...(entry.overflow ? { secondary: true } : {}),
    };
  });

  const options: AcpConfigOption[] = [
    {
      id: 'model',
      name: '모델',
      category: 'model',
      currentValue: choices[0]!.value,
      options: choices,
    },
  ];

  for (const entry of entries) {
    if (entry.supportsEffort === false || !entry.supportedEffortLevels?.length) continue;
    const sorted = sortClaudeEfforts(entry.supportedEffortLevels);
    if (!sorted.length) continue;
    options.push({
      id: `thought_level:${entry.value}`,
      category: 'thought_level',
      name: '사고 강도',
      currentValue: 'default',
      options: [
        { value: 'default', name: '기본' },
        ...sorted.map((value) => ({ value, name: formatAcpThoughtLabel(value) })),
      ],
    });
  }
  return options;
}

export type ClaudeHarnessOptions = {
  executable?: string;
  resolveExecutable?: () => string | undefined;
  args?: string[];
};

function loginCommand(home: string, executable: string): string {
  const config = join(home, '.claude');
  if (process.platform === 'win32') {
    const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
    return `Start-Process -NoNewWindow -Wait -FilePath ${quote(executable)} -ArgumentList auth,login -Environment @{ HOME=${quote(home)}; USERPROFILE=${quote(home)}; CLAUDE_CONFIG_DIR=${quote(config)} }`;
  }
  const quote = (value: string) =>
    /^[a-z0-9_./-]+$/iu.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
  const cmd = `${quote(executable)} auth login`;
  if (home.startsWith('/data/')) {
    return `docker exec -it -e HOME=${quote(home)} -e CLAUDE_CONFIG_DIR=${quote(config)} uimori-app-1 ${cmd}`;
  }
  return `HOME=${quote(home)} CLAUDE_CONFIG_DIR=${quote(config)} ${cmd}`;
}

function prepareArgs(turn: HarnessTurn, id: string, url: string, promptFile: string) {
  return [
    '-p',
    '--verbose',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--include-partial-messages',
    '--prompt-suggestions',
    'false',
    turn.remoteId ? '--resume' : '--session-id',
    id,
    ...(turn.modelId && turn.modelId !== 'default' ? ['--model', turn.modelId] : []),
    ...(turn.thoughtLevel && turn.thoughtLevel !== 'default'
      ? ['--effort', turn.thoughtLevel]
      : []),
    '--append-system-prompt-file',
    promptFile,
    '--system-prompt-snapshot',
    'off',
    '--restricted',
    '--disable-slash-commands',
    '--tools',
    'WebSearch',
    '--allowedTools',
    'WebSearch,mcp__uimori__*',
    '--permission-mode',
    'dontAsk',
    '--permission-prompts',
    'none',
    // @file mentions also need a path deny rule. https://code.claude.com/docs/en/permissions
    '--settings',
    JSON.stringify({ autoMemoryEnabled: false, permissions: { deny: ['Read(//**)'] } }),
    '--strict-mcp-config',
    '--mcp-config',
    JSON.stringify({
      mcpServers: {
        uimori: {
          type: 'http',
          url,
          headers: { Authorization: `Bearer \${UIMORI_MCP_BEARER}` },
          // Leave time for the in-app permission card. https://code.claude.com/docs/en/mcp#time-limits-on-mcp-tool-calls
          timeout: 60 * 60 * 1000,
        },
      },
    }),
  ];
}

function userInput(turn: HarnessTurn, id: string): string {
  return JSON.stringify({
    type: 'user',
    session_id: id,
    parent_tool_use_id: null,
    message: {
      role: 'user',
      content: [
        { type: 'text', text: turn.text },
        ...turn.images.map(({ mimeType, data }) => ({
          type: 'image',
          source: { type: 'base64', media_type: mimeType, data },
        })),
      ],
    },
  });
}

const failed = 'Claude Code 실행이 중단됐어요. 연결 상태와 사용 한도를 확인해 주세요.';
const assistantErrors = new Map([
  [
    'authentication_failed',
    'Claude Code 로그인이 필요해요. 에이전트와 구독 설정에서 로그인 명령을 확인해 주세요.',
  ],
  ['rate_limit', 'Claude Code 사용 한도에 도달했어요.'],
  ['model_not_found', '이 계정에서 사용할 수 있는 Claude 모델을 선택해 주세요.'],
  ['billing_error', 'Claude Code 계정의 결제 상태를 확인해 주세요.'],
  ['max_output_tokens', 'Claude Code의 최대 출력 길이에 도달했어요.'],
]);

function formatClaudeTierToken(raw: string): string | null {
  const cleaned = raw.trim().replace(/^claude[\s_-]+/iu, '');
  if (!cleaned || cleaned.length > 32 || !/^[a-z0-9][a-z0-9\s_-]*$/iu.test(cleaned)) return null;
  const formatted = cleaned
    .split(/[\s_-]+/u)
    .filter(Boolean)
    .map((part) =>
      /^\d+x$/iu.test(part)
        ? part.toLowerCase()
        : part[0]!.toUpperCase() + part.slice(1).toLowerCase()
    )
    .join(' ');
  return formatted ? `Claude ${formatted}` : null;
}

export function parseClaudeAccountTier(stdout: string): string | null {
  try {
    const parsed = JSON.parse(stdout.replace(/^\uFEFF/u, '')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const rawTier =
      (typeof record.planTier === 'string' && record.planTier.trim()) ||
      (typeof record.subscriptionType === 'string' && record.subscriptionType.trim()) ||
      '';
    return rawTier ? formatClaudeTierToken(rawTier) : null;
  } catch {
    return null;
  }
}

function streamReader(turn: HarnessTurn, id: string) {
  let initialized = false;
  let completed = false;
  let emitted = false;
  let inputTokens: number | undefined;
  let outputTokens = 0;
  let model = '';
  let error = failed;
  return {
    read(line: string) {
      if (!line.trim() || turn.signal.aborted) return;
      const record = JSON.parse(line);
      if (record.parent_tool_use_id) return;
      if (record.session_id && record.session_id !== id) throw new Error(failed);
      if (record.type === 'system' && record.subtype === 'init') {
        if (
          record.mcp_servers?.some(
            (entry: { name: string; status: string }) =>
              entry.name === 'uimori' && entry.status === 'failed'
          )
        ) {
          error = 'Claude Code에서 도우미 도구에 연결하지 못했어요.';
          throw new Error(error);
        }
        if (!initialized && !turn.remoteId) turn.onRemoteId(id);
        initialized = true;
      } else if (record.type === 'stream_event') {
        const event = record.event;
        if (event.type === 'message_start') {
          model = event.message.model;
          const usage = event.message.usage;
          inputTokens =
            usage &&
            usage.input_tokens +
              (usage.cache_read_input_tokens ?? 0) +
              (usage.cache_creation_input_tokens ?? 0);
          outputTokens = 0;
          emitted = false;
        } else if (event.type === 'message_delta') {
          outputTokens = event.usage?.output_tokens ?? outputTokens;
        } else if (event.type === 'content_block_delta') {
          const delta = event.delta;
          if (delta.type === 'text_delta' && typeof delta.text === 'string') {
            turn.onText(delta.text);
            emitted = true;
          } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
            turn.onThought(delta.thinking);
          }
        }
      } else if (record.type === 'assistant' && record.error) {
        error = assistantErrors.get(record.error) ?? failed;
      } else if (record.type === 'result') {
        completed = record.subtype === 'success' && record.is_error === false;
        if (!completed) {
          if (turn.remoteId && !initialized && record.subtype === 'error_during_execution') {
            error =
              'Claude Code 대화를 이어가지 못했어요. 서버의 대화 기록과 연결을 확인해 주세요.';
          }
          return;
        }
        if (!emitted && typeof record.result === 'string') turn.onText(record.result);
        const size = record.modelUsage?.[model]?.contextWindow;
        if (Number.isSafeInteger(size) && size > 0 && inputTokens !== undefined) {
          const used = inputTokens + outputTokens;
          if (Number.isSafeInteger(used) && used >= 0) turn.onUsage({ used, size });
        }
      }
    },
    verify(code: number | null) {
      if (!initialized || !completed || code !== 0) throw new Error(error);
    },
    failure: () => new HarnessError(error),
  };
}

export class ClaudeHarness {
  private readonly paths: AcpPaths;
  private readonly options: ClaudeHarnessOptions;
  private cachedModels: { version: string; configOptions: AcpConfigOption[]; at: number } | null =
    null;
  private modelsProbePromise: Promise<AcpConfigOption[] | null> | null = null;

  constructor(paths: AcpPaths, options: ClaudeHarnessOptions = {}) {
    this.paths = {
      ...paths,
      homeDir: join(paths.homeDir, 'claude'),
      workDir: join(paths.workDir, 'claude'),
    };
    this.options = options;
  }

  clearModelCache(): void {
    this.cachedModels = null;
  }

  private executable(): string {
    return (
      this.options.resolveExecutable?.() ??
      this.options.executable ??
      defaultClaudeExecutable(this.paths.homeDir)
    );
  }

  private environment(): NodeJS.ProcessEnv {
    mkdirSync(this.paths.homeDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.paths.workDir, { recursive: true, mode: 0o700 });
    const env = buildAcpEnvironment(this.paths);
    const noProxy = [env.NO_PROXY, env.no_proxy, '127.0.0.1', '::1', '[::1]']
      .filter(Boolean)
      .join(',');
    return {
      ...env,
      NO_PROXY: noProxy,
      no_proxy: noProxy,
      CLAUDE_CONFIG_DIR: join(this.paths.homeDir, '.claude'),
      ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
      ENABLE_TOOL_SEARCH: 'false',
      DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_MAX_RETRIES: '0',
      CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES: '0',
    };
  }

  private async probeModels(
    command: string,
    env: NodeJS.ProcessEnv,
    version: string
  ): Promise<AcpConfigOption[]> {
    if (
      this.cachedModels &&
      this.cachedModels.version === version &&
      Date.now() - this.cachedModels.at < CLAUDE_MODELS_CACHE_MS
    ) {
      return this.cachedModels.configOptions;
    }
    if (!this.modelsProbePromise) {
      this.modelsProbePromise = new Promise<AcpConfigOption[] | null>((resolve) => {
        let settled = false;
        const finish = (value: AcpConfigOption[] | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        };
        const child = spawn(
          command,
          [
            ...(this.options.args ?? []),
            '-p',
            '--verbose',
            '--input-format',
            'stream-json',
            '--output-format',
            'stream-json',
            '--no-session-persistence',
            '--restricted',
            '--disable-slash-commands',
            '--tools',
            '',
            '--strict-mcp-config',
            '--mcp-config',
            JSON.stringify({ mcpServers: {} }),
            '--permission-mode',
            'dontAsk',
            '--permission-prompts',
            'none',
          ],
          {
            cwd: this.paths.workDir,
            env,
            stdio: ['pipe', 'pipe', 'ignore'],
            windowsHide: true,
          }
        );
        const stopChild = () => {
          try {
            child.stdin.end();
          } catch {
            // ignore
          }
          try {
            child.kill();
          } catch {
            // ignore
          }
        };
        const timer = setTimeout(() => {
          stopChild();
          finish(null);
        }, CLAUDE_INIT_TIMEOUT_MS);
        timer.unref();
        child.on('error', () => finish(null));
        child.stdin.on('error', () => {});
        const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
        rl.on('line', (line) => {
          if (settled || !line.trim()) return;
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            if (parsed.type !== 'control_response') return;
            const resp =
              parsed.response && typeof parsed.response === 'object'
                ? (parsed.response as Record<string, unknown>)
                : null;
            if (resp?.request_id !== 'uimori_init') return;
            const options = parseClaudeInitModels(parsed);
            rl.close();
            stopChild();
            finish(options.length ? options : null);
          } catch {
            // Ignore non-JSON lines while waiting for the initialize control response.
          }
        });
        child.once('close', () => finish(null));
        try {
          child.stdin.write(
            `${JSON.stringify({
              type: 'control_request',
              request_id: 'uimori_init',
              request: { subtype: 'initialize' },
            })}\n`
          );
        } catch {
          stopChild();
          finish(null);
        }
      }).finally(() => {
        this.modelsProbePromise = null;
      });
    }
    const probed = await this.modelsProbePromise;
    if (probed?.length) {
      this.cachedModels = { version, configOptions: probed, at: Date.now() };
      return probed;
    }
    return this.cachedModels?.configOptions ?? fallbackConfigOptions;
  }

  async status(): Promise<AcpHarnessStatus> {
    const executable = this.executable();
    const resolved = resolveAcpExecutable(executable);
    const status: AcpHarnessStatus = {
      harness: 'claude',
      state: 'missing',
      configOptions: [],
      loginCommand: loginCommand(this.paths.homeDir, executable),
      error: null,
      version: null,
      accountTier: null,
    };
    if (!resolved.found || resolved.useShell) return status;
    try {
      const env = this.environment();
      const options = {
        env,
        cwd: this.paths.workDir,
        timeout: 5000,
        windowsHide: true,
        maxBuffer: 64 * 1024,
      };
      const probe = (...args: string[]) =>
        runFile(resolved.command, [...(this.options.args ?? []), ...args], options);
      status.version = parseClaudeVersion((await probe('--version')).stdout);
      if (!status.version) throw new Error();
      if (compareSemver(status.version, CLAUDE_MINIMUM_VERSION) === -1) {
        return {
          ...status,
          state: 'error',
          error: `Claude Code ${CLAUDE_MINIMUM_VERSION} 이상이 필요해요.`,
        };
      }
      const auth = await probe('auth', 'status', '--json');
      const liveConfigOptions = await this.probeModels(resolved.command, env, status.version);
      return {
        ...status,
        state: 'idle',
        configOptions: liveConfigOptions,
        accountTier: parseClaudeAccountTier(auth.stdout),
      };
    } catch (cause) {
      this.cachedModels = null;
      // https://code.claude.com/docs/en/cli-reference: auth status exits with 1 when signed out.
      if (status.version && (cause as { code?: unknown }).code === 1) {
        return { ...status, state: 'login_required' };
      }
      return { ...status, state: 'error', error: 'Claude Code 연결을 확인하지 못했어요.' };
    }
  }

  async run(turn: HarnessTurn, mcp: { url: string; token: string }): Promise<void> {
    turn.signal.throwIfAborted();
    const resolved = resolveAcpExecutable(this.executable());
    if (!resolved.found || resolved.useShell)
      throw new HarnessError('Claude Code 실행 파일을 찾지 못했어요.');
    if (
      !CLAUDE_MODEL_ID_RE.test(turn.modelId) ||
      (turn.thoughtLevel !== null && !ALLOWED_CLAUDE_EFFORTS.has(turn.thoughtLevel))
    ) {
      throw new HarnessError('Claude Code 모델과 사고 강도를 확인해 주세요.');
    }
    const id = turn.remoteId ?? randomUUID();
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(id)) {
      throw new HarnessError('Claude Code 대화 ID를 확인할 수 없어요.');
    }
    const reader = streamReader(turn, id);
    const promptFile = join(this.paths.workDir, `prompt-${randomUUID()}.txt`);
    const env = this.environment();
    writeFileSync(promptFile, turn.instructions, { flag: 'wx', mode: 0o600 });
    try {
      const child = spawn(
        resolved.command,
        [...(this.options.args ?? []), ...prepareArgs(turn, id, mcp.url, promptFile)],
        {
          cwd: this.paths.workDir,
          env: { ...env, UIMORI_MCP_BEARER: mcp.token },
          stdio: ['pipe', 'pipe', 'ignore'],
          windowsHide: true,
          signal: turn.signal,
        }
      );
      let processFailed = false;
      child.on('error', () => {
        processFailed = true;
      });
      const closed = new Promise<number | null>((resolve) =>
        child.once('close', (code) => resolve(processFailed ? null : code))
      );
      child.stdin.on('error', () => child.kill());
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      try {
        child.stdin.end(`${userInput(turn, id)}\n`);
        for await (const line of lines) reader.read(line);
      } catch (cause) {
        child.kill();
        await closed;
        throw cause;
      }
      reader.verify(await closed);
    } catch {
      turn.signal.throwIfAborted();
      throw reader.failure();
    } finally {
      rmSync(promptFile, { force: true });
    }
  }
}
