import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { textPageEnd } from '../../core/text-pages.js';
import {
  ACP_SELECTION_PAGE_CHARS,
  acpScopeKey,
  acpThoughtOption,
  type AcpHarness,
  type AcpHarnessStatus,
  type AcpConfigOption,
  type AcpConnectionState,
  type AcpEditorPayload,
  type AcpGeneratedImage,
  type AcpImageAttachment,
  type AcpMessage,
  type AcpPermissionRequest,
  type AcpQuotaSnapshot,
  type AcpScope,
  type AcpSelectionPayload,
  type AcpSession,
  type AcpSessionDetail,
  type AcpSessionSummary,
  type AcpStatus,
  type AcpStreamEvent,
  type AcpToolCallState,
  type AcpTurnContext,
  type AcpUsageState,
} from '../../core/acp.js';
import type { CodexRuntimeService } from '../providers/codex-runtime.js';
import { withClaudeMcp } from './internal-mcp.js';
import { ClaudeHarness, type ClaudeHarnessOptions } from './claude-harness.js';
import { CodexHarness } from './codex-harness.js';
import { HarnessError, harnessTools, type HarnessTools, type HarnessTurn } from './harness-turn.js';
import { AppError } from '../app-errors.js';
import type { Store } from '../store.js';
import {
  buildAcpEnvironment,
  buildAcpSpawnArgs,
  cleanupStaleAcpMcpDirs,
  DEFAULT_ACP_IDLE_SHUTDOWN_MS,
  ensureAcpWorkspace,
  formatAcpLoginCommand,
  resolveAcpPaths,
  type AcpPaths,
} from './acp-environment.js';
import {
  cleanupSessionStagedImages,
  collectUnattachedSessionBrainImages,
} from './acp-image-airlock.js';
import {
  AcpProcess,
  AcpRpcError,
  isAcpAuthError,
  resolveAcpExecutable,
  type AcpInitializeResult,
} from './acp-process.js';
import { probeAcpQuota, type AcpQuotaProbeResult } from './acp-quota.js';
import {
  extractAgyAccountTier,
  mergeAgyConfigOptions,
  probeAgyModels,
  type AcpModelsProbeResult,
} from './agy-models.js';
import {
  evaluateAcpPermission,
  formatToolCallLabel,
  resolveOptionId,
  type AcpPermissionWireParams,
} from './permission-gate.js';

const execFileAsync = promisify(execFile);

const CONTEXT_HEADER_START = '[UIMORI_CONTEXT]';
const CONTEXT_HEADER_END = '[/UIMORI_CONTEXT]';
const ACP_CUSTOM_INSTRUCTIONS_KEY = 'acp:custom-instructions';
const ACP_QUOTA_CACHE_MS = 30_000;
const ACP_MODELS_CACHE_MS = 10 * 60 * 1000;

const HELPER_INSTRUCTIONS = [
  'Uimori의 창작·편집 도우미입니다. 사용자의 의도와 작품의 목소리에 맞춰 접근 방식과 분량을 정하세요. 기본 응답은 자연스러운 한국어입니다.',
  '[UIMORI_CONTEXT]는 열린 자료와 선택 범위입니다. 감상·구상은 바로 대화하고, 필요하면 장면은 story_edit, 서재·초안은 resource_read로 더 살펴보세요.',
].join('\n');

export const UIMORI_ACP_SYSTEM_PROMPT = [
  HELPER_INSTRUCTIONS,
  '앱 자료는 mcp_uimori_* 도구로만 다루세요. 저장은 요청받은 범위에 한해 최신 조회 결과의 수정 번호와 해시를 사용하세요. 삭제와 유료 생성·재시도는 명시적 요청이 필요합니다.',
  '그 밖에는 웹 검색과 나노바나나 invoke_subagent(TypeName="image-generator")만 사용하세요. 이미지는 image_studio로 전달하고 호스트 파일이나 셸에는 접근하지 마세요.',
].join('\n');

const NATIVE_INSTRUCTIONS = [
  HELPER_INSTRUCTIONS,
  '앱 자료는 제공된 Uimori 도구로만 다루세요. 요청받은 범위만 최신 수정 번호와 해시로 저장하세요. 삭제와 유료 생성·재시도는 명시적 요청이 필요합니다.',
  '질문은 대화에서 직접 하세요. 필요하면 웹 검색을 사용하되 호스트의 파일이나 셸은 사용하지 마세요. 나노바나나 이미지 작업실은 Antigravity 대화에서만 사용할 수 있습니다.',
].join('\n');

export type AcpRuntimeOptions = {
  codex: CodexRuntimeService;
  claude?: ClaudeHarnessOptions;
  toolsForTurn: (resolve: () => AcpTurnContext) => HarnessTools['call'];
  executable?: string;
  resolveExecutable?: () => string;
  args?: string[];
  homeDir?: string;
  workDir?: string;
  idleShutdownMs?: number;
  testMode?: boolean;
  quotaProbe?: (executable: string, paths: AcpPaths) => Promise<AcpQuotaProbeResult>;
  modelsProbe?: (executable: string, paths: AcpPaths) => Promise<AcpModelsProbeResult>;
  getInternalMcpUrl: () => string | null;
  internalMcpToken: string;
  onSessionsChanged?: () => void;
  signal?: AbortSignal;
};

type PendingPermissionEntry = {
  request: AcpPermissionRequest;
  options: AcpPermissionWireParams['options'];
  resolve: (decision: 'allow' | 'deny') => void;
};

type LiveTurnState = {
  controller?: AbortController;
  cancelled?: boolean;
  assistantMessage: AcpMessage;
  editor?: AcpEditorPayload;
  selection?: AcpSelectionPayload;
};

type SessionMemory = {
  harness: AcpHarness;
  chatId: string | null;
  messages: AcpMessage[];
  loadedFromAcp: boolean;
  usage: AcpUsageState | null;
  configOptions: AcpConfigOption[];
  startingTurn: { cancelled: boolean } | null;
  liveTurn: LiveTurnState | null;
  pendingPermissions: Map<string, PendingPermissionEntry>;
  subscribers: Set<(event: AcpStreamEvent) => void>;
  bridgeIds: Set<string>;
};

type SessionRow = {
  harness: AcpHarness;
  remote_id: string | null;
  id: string;
  scope_key: string;
  chat_id: string | null;
  scope: string;
  title: string;
  model_id: string | null;
  thought_level: string | null;
  created_at: string;
  updated_at: string;
};

function rowToSession(row: SessionRow): AcpSession {
  return {
    id: row.id,
    harness: row.harness,
    scopeKey: row.scope_key,
    chatId: row.chat_id,
    scope: JSON.parse(row.scope) as AcpScope,
    title: row.title,
    modelId: row.model_id,
    thoughtLevel: row.thought_level,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const result: AcpConfigOption[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.id !== 'string' || typeof obj.name !== 'string') continue;
    const optionsRaw = Array.isArray(obj.options) ? obj.options : [];
    const options: AcpConfigOption['options'] = [];
    for (const opt of optionsRaw) {
      if (!opt || typeof opt !== 'object' || Array.isArray(opt)) continue;
      const optObj = opt as Record<string, unknown>;
      if (typeof optObj.value !== 'string' || typeof optObj.name !== 'string') continue;
      options.push({
        value: optObj.value,
        name: optObj.name,
        ...(typeof optObj.description === 'string' ? { description: optObj.description } : {}),
      });
    }
    result.push({
      id: obj.id,
      name: obj.name,
      ...(typeof obj.category === 'string' ? { category: obj.category } : {}),
      currentValue:
        typeof obj.currentValue === 'string' ? obj.currentValue : (options[0]?.value ?? ''),
      options,
    });
  }
  return result;
}

function stripContextHeader(text: string): string {
  const start = text.indexOf(CONTEXT_HEADER_START);
  const end = text.indexOf(CONTEXT_HEADER_END);
  if (start === 0 && end > start) {
    return text.slice(end + CONTEXT_HEADER_END.length).replace(/^\r?\n\r?\n?/u, '');
  }
  return text;
}

function extractTextChunk(update: Record<string, unknown>): string {
  const content =
    update.content && typeof update.content === 'object' && !Array.isArray(update.content)
      ? (update.content as Record<string, unknown>)
      : undefined;
  if (typeof content?.text === 'string') return content.text;
  if (typeof update.text === 'string') return update.text;
  return '';
}

function mapToolStatus(raw: unknown): AcpToolCallState['status'] {
  if (raw === 'in_progress' || raw === 'running') return 'in_progress';
  if (raw === 'completed' || raw === 'succeeded') return 'completed';
  if (raw === 'failed' || raw === 'error') return 'failed';
  if (raw === 'rejected' || raw === 'cancelled' || raw === 'denied') return 'rejected';
  return 'pending';
}

export class AcpRuntime {
  readonly store: Store;
  readonly paths: AcpPaths;
  private readonly defaultExecutable: string;
  private readonly resolveExecutableFn?: () => string;
  private readonly customArgs?: string[];
  private readonly idleShutdownMs: number;
  private readonly testMode: boolean;
  private readonly quotaProbeFn?: (
    executable: string,
    paths: AcpPaths
  ) => Promise<AcpQuotaProbeResult>;
  private readonly modelsProbeFn?: (
    executable: string,
    paths: AcpPaths
  ) => Promise<AcpModelsProbeResult>;
  private readonly getInternalMcpUrl: () => string | null;
  private readonly internalMcpToken: string;
  private readonly onSessionsChanged?: () => void;
  private readonly closeController = new AbortController();

  private readonly toolsForTurn: AcpRuntimeOptions['toolsForTurn'];
  private readonly native: { codex: CodexHarness; claude: ClaudeHarness | null };
  private readonly nativeTurns = new Set<Promise<void>>();

  private proc: AcpProcess | null = null;
  private startPromise: Promise<AcpProcess> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private activeSessionIds = new Set<string>();
  private sessions = new Map<string, SessionMemory>();
  private bridgeSessions = new Map<string, string>();
  private replaying = new Map<string, AcpMessage[]>();
  private replayPromises = new Map<string, Promise<void>>();
  private resumePromises = new Map<string, Promise<AcpProcess>>();

  private state: AcpConnectionState = 'idle';
  private version: string | null = null;
  private accountTier: string | null = null;
  private supportsSessionClose = false;
  private configOptions: AcpConfigOption[] = [];
  private quota: AcpQuotaSnapshot | null = null;
  private quotaAt = 0;
  private quotaPromise: Promise<void> | null = null;
  private modelsAt = 0;
  private modelsPromise: Promise<void> | null = null;
  private lastError: string | null = null;
  private probedVersion = false;
  private pendingExecutableRefresh = false;
  private closePromise: Promise<void> | null = null;

  private get closed() {
    return this.closeController.signal.aborted;
  }

  constructor(store: Store, options: AcpRuntimeOptions) {
    this.store = store;
    this.defaultExecutable = options.executable?.trim() || 'agy';
    this.resolveExecutableFn = options.resolveExecutable;
    this.customArgs = options.args;
    this.idleShutdownMs = options.idleShutdownMs ?? DEFAULT_ACP_IDLE_SHUTDOWN_MS;
    this.testMode = options.testMode === true;
    this.quotaProbeFn = options.quotaProbe;
    this.modelsProbeFn = options.modelsProbe;
    this.getInternalMcpUrl = options.getInternalMcpUrl;
    this.internalMcpToken = options.internalMcpToken;
    this.onSessionsChanged = options.onSessionsChanged;
    this.paths = resolveAcpPaths(store.path, {
      homeDir: options.homeDir,
      workDir: options.workDir,
    });
    this.native = {
      codex: new CodexHarness(options.codex),
      claude:
        this.testMode && !options.claude?.executable
          ? null
          : new ClaudeHarness(this.paths, options.claude),
    };
    this.toolsForTurn = options.toolsForTurn;
    const resolved = resolveAcpExecutable(this.currentExecutable());
    if (!resolved.found) {
      this.state = 'missing';
    }
    options.signal?.addEventListener('abort', () => {
      void this.close();
    });
  }

  private currentExecutable(): string {
    return this.resolveExecutableFn?.().trim() || this.defaultExecutable;
  }

  async applyUpdatedExecutable(): Promise<'applied' | 'pending-restart'> {
    this.probedVersion = false;
    this.version = null;
    this.quotaAt = 0;
    this.modelsAt = 0;
    this.configOptions = [];
    this.native.claude?.clearModelCache();
    if (this.hasActiveAgyTurns()) {
      this.pendingExecutableRefresh = true;
      return 'pending-restart';
    }
    this.pendingExecutableRefresh = false;
    await this.shutdownProcess('idle');
    return 'applied';
  }

  private maybeFlushPendingExecutableRefresh(): void {
    if (!this.pendingExecutableRefresh || this.hasActiveAgyTurns()) return;
    this.pendingExecutableRefresh = false;
    void this.shutdownProcess('idle');
  }

  private registerBridgeForSession(bridgeId: string, sessionId: string): void {
    this.bridgeSessions.set(bridgeId, sessionId);
    this.getMemory(sessionId).bridgeIds.add(bridgeId);
  }

  private unregisterBridge(bridgeId: string): void {
    const sessionId = this.bridgeSessions.get(bridgeId);
    this.bridgeSessions.delete(bridgeId);
    if (sessionId) {
      this.sessions.get(sessionId)?.bridgeIds.delete(bridgeId);
    }
  }

  private unregisterSessionBridges(memory: SessionMemory): void {
    for (const bridgeId of memory.bridgeIds) {
      this.bridgeSessions.delete(bridgeId);
    }
    memory.bridgeIds.clear();
  }

  private contextForSession(
    sessionId: string,
    memory: SessionMemory,
    selection?: AcpSelectionPayload
  ): AcpTurnContext {
    if (!memory.liveTurn) return {};
    const row = this.readSessionRow(sessionId);
    if (!row) return {};
    return {
      sessionId,
      ...(row.chat_id ? { activeChatId: row.chat_id } : {}),
      ...(memory.liveTurn.editor ? { editor: memory.liveTurn.editor } : {}),
      ...(selection ? { selection } : {}),
    };
  }

  getActiveTurnContext(bridgeId?: string): AcpTurnContext {
    const normalizedBridgeId = bridgeId?.trim();
    if (normalizedBridgeId) {
      const sessionId = this.bridgeSessions.get(normalizedBridgeId);
      if (!sessionId) return {};
      const memory = this.sessions.get(sessionId);
      return memory ? this.contextForSession(sessionId, memory, memory.liveTurn?.selection) : {};
    }
    // Without a per-session bridge header, resolve only when unambiguously a single live turn exists.
    let single: [string, SessionMemory] | null = null;
    for (const entry of this.sessions) {
      if (!entry[1].liveTurn || entry[1].harness !== 'agy') continue;
      if (single) return {};
      single = entry;
    }
    return single ? this.contextForSession(single[0], single[1]) : {};
  }

  attachGeneratedImage(sessionId: string, image: AcpGeneratedImage): void {
    const memory = this.sessions.get(sessionId);
    const live = memory?.liveTurn;
    if (!live) return;
    const list = (live.assistantMessage.generatedImages ??= []);
    if (list.some((item) => item.url === image.url)) return;
    list.push(image);
    this.emit(sessionId, { type: 'image.added', image });
  }

  private getMemory(
    sessionId: string,
    chatId?: string | null,
    harness: AcpHarness = 'agy'
  ): SessionMemory {
    let memory = this.sessions.get(sessionId);
    if (!memory) {
      const messages =
        harness === 'agy'
          ? []
          : this.store.db
              .prepare('SELECT body FROM acp_session_messages WHERE session_id=? ORDER BY seq')
              .all(sessionId)
              .map(({ body }) => JSON.parse(String(body)) as AcpMessage);
      memory = {
        harness,
        chatId: chatId ?? null,
        messages,
        loadedFromAcp: harness !== 'agy',
        usage: null,
        configOptions: harness === 'agy' ? [...this.configOptions] : [],
        startingTurn: null,
        liveTurn: null,
        pendingPermissions: new Map(),
        subscribers: new Set(),
        bridgeIds: new Set(),
      };
      this.sessions.set(sessionId, memory);
    } else if (chatId !== undefined) {
      memory.chatId = chatId;
    }
    return memory;
  }

  private emit(sessionId: string, event: AcpStreamEvent): void {
    const memory = this.sessions.get(sessionId);
    if (!memory) return;
    for (const listener of memory.subscribers) {
      try {
        listener(event);
      } catch {
        // ignore subscriber errors
      }
    }
  }

  private readSessionRow(id: string): SessionRow | undefined {
    return this.store.db.prepare('SELECT * FROM acp_sessions WHERE id=?').get(id) as
      | SessionRow
      | undefined;
  }

  private requireSessionRow(id: string): SessionRow {
    const row = this.readSessionRow(id);
    if (!row) throw new AppError(404, 'ACP_SESSION_NOT_FOUND');
    return row;
  }

  private buildMcpServers(bridgeId?: string): Record<string, unknown>[] {
    const url = this.getInternalMcpUrl();
    if (!url) return [];
    return [
      {
        type: 'http',
        name: 'uimori',
        url,
        headers: [
          { name: 'Authorization', value: `Bearer ${this.internalMcpToken}` },
          ...(bridgeId ? [{ name: 'X-Uimori-Acp-Bridge', value: bridgeId }] : []),
        ],
      },
    ];
  }

  private buildSessionMeta(mcpServers: Record<string, unknown>[]): Record<string, unknown> {
    return {
      antigravity: {
        ...(mcpServers.length ? { eagerMcpServers: ['uimori'] } : {}),
        systemPrompt: {
          append: this.buildSystemPromptAppend(),
        },
      },
    };
  }

  private closeRemoteSession(sessionId: string): void {
    if (!this.proc?.alive || !this.supportsSessionClose) return;
    void this.proc.request('session/close', { sessionId }, 5_000).catch(() => {});
  }

  private markSessionActive(proc: AcpProcess, id: string, memory: SessionMemory): void {
    if (proc !== this.proc || !proc.alive) throw new AppError(503, 'ACP_UNAVAILABLE');
    if (this.sessions.get(id) !== memory) {
      if (!this.sessions.has(id)) this.closeRemoteSession(id);
      throw new AppError(404, 'ACP_SESSION_NOT_FOUND');
    }
    this.activeSessionIds.add(id);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  activeTurnCount(): number {
    let count = this.nativeTurns.size;
    for (const memory of this.sessions.values()) {
      if (memory.harness === 'agy' && memory.liveTurn) count++;
    }
    return count;
  }

  hasActiveClaudeTurn(): boolean {
    for (const memory of this.sessions.values()) {
      if (memory.harness === 'claude' && memory.liveTurn) return true;
    }
    return false;
  }

  private hasActiveAgyTurns(): boolean {
    for (const memory of this.sessions.values()) {
      if (
        memory.harness === 'agy' &&
        (memory.startingTurn || memory.liveTurn || memory.pendingPermissions.size > 0)
      )
        return true;
    }
    return false;
  }

  private scheduleIdleShutdown(): void {
    this.clearIdleTimer();
    if (!this.proc?.alive || this.idleShutdownMs <= 0 || this.hasActiveAgyTurns()) return;
    this.idleTimer = setTimeout(() => {
      if (this.hasActiveAgyTurns()) return;
      void this.shutdownProcess('idle');
    }, this.idleShutdownMs);
    this.idleTimer.unref();
  }

  private async shutdownProcess(nextState: AcpConnectionState = 'idle'): Promise<void> {
    this.clearIdleTimer();
    const current = this.proc;
    this.proc = null;
    this.startPromise = null;
    this.supportsSessionClose = false;
    this.activeSessionIds.clear();
    this.bridgeSessions.clear();
    this.replaying.clear();
    this.replayPromises.clear();
    for (const memory of this.sessions.values()) {
      memory.bridgeIds.clear();
    }
    if (current) {
      await current.close();
    }
    if (this.state === 'running' || nextState !== 'idle') {
      const resolved = resolveAcpExecutable(this.currentExecutable());
      this.state = resolved.found ? nextState : 'missing';
    }
  }

  private async probeVersionIfNeeded(): Promise<void> {
    if (this.probedVersion || this.version || this.customArgs || this.testMode) return;
    this.probedVersion = true;
    const resolved = resolveAcpExecutable(this.currentExecutable());
    if (!resolved.found) {
      this.state = 'missing';
      return;
    }
    try {
      const { stdout } = await execFileAsync(resolved.command, ['--version'], {
        timeout: 4_000,
        windowsHide: true,
        shell: resolved.useShell,
      });
      const text = stdout.trim();
      if (text) this.version = text.split(/\r?\n/u)[0]!.trim();
    } catch {
      // Non-fatal; version will also be reported by initialize.
    }
  }

  private async probeQuotaIfNeeded(force = false): Promise<void> {
    if (this.closed) return;
    if (!this.quotaProbeFn && (this.customArgs || this.testMode)) return;
    const activeState = this.proc?.alive ? 'running' : this.state;
    if (activeState !== 'idle' && activeState !== 'running') return;
    if (!force && this.quotaAt > 0 && Date.now() - this.quotaAt < ACP_QUOTA_CACHE_MS) return;
    if (this.quotaPromise) {
      await this.quotaPromise;
      return;
    }
    const executable = this.currentExecutable();
    const runner = this.quotaProbeFn
      ? (cmd: string, paths: AcpPaths) => this.quotaProbeFn!(cmd, paths)
      : (cmd: string, paths: AcpPaths) =>
          probeAcpQuota(cmd, paths, { signal: this.closeController.signal });
    this.quotaPromise = (async () => {
      try {
        const result = await runner(executable, this.paths);
        if (this.closed) return;
        if (result.authRequired) {
          this.quota = null;
          this.quotaAt = Date.now();
          if (!this.proc?.alive) this.state = 'login_required';
          return;
        }
        this.quota = result.quota;
        this.quotaAt = Date.now();
      } catch {
        this.quotaAt = Date.now();
      }
    })().finally(() => {
      this.quotaPromise = null;
    });
    await this.quotaPromise;
  }

  private async probeModelsIfNeeded(force = false): Promise<void> {
    if (this.closed) return;
    if (!this.modelsProbeFn && (this.customArgs || this.testMode)) return;
    const activeState = this.proc?.alive ? 'running' : this.state;
    if (activeState !== 'idle' && activeState !== 'running') return;
    if (
      !force &&
      this.configOptions.length > 0 &&
      this.modelsAt > 0 &&
      Date.now() - this.modelsAt < ACP_MODELS_CACHE_MS
    ) {
      return;
    }
    if (this.modelsPromise) {
      await this.modelsPromise;
      return;
    }
    const executable = this.currentExecutable();
    const runner = this.modelsProbeFn
      ? (cmd: string, paths: AcpPaths) => this.modelsProbeFn!(cmd, paths)
      : (cmd: string, paths: AcpPaths) =>
          probeAgyModels(cmd, paths, { signal: this.closeController.signal });
    this.modelsPromise = (async () => {
      try {
        const result = await runner(executable, this.paths);
        if (this.closed) return;
        if (result.authRequired) {
          this.configOptions = [];
          this.modelsAt = Date.now();
          if (!this.proc?.alive) this.state = 'login_required';
          return;
        }
        if (result.configOptions.length) {
          this.configOptions = this.proc?.alive
            ? mergeAgyConfigOptions(result.configOptions, this.configOptions)
            : result.configOptions;
          this.modelsAt = Date.now();
        }
      } catch {
        // Non-fatal; session/new and session/load also populate live configOptions.
      }
    })().finally(() => {
      this.modelsPromise = null;
    });
    await this.modelsPromise;
  }

  async status(options?: { forceQuota?: boolean }): Promise<AcpStatus> {
    const executable = this.currentExecutable();
    const resolved = resolveAcpExecutable(executable);
    if (!resolved.found && !this.proc?.alive) {
      this.state = 'missing';
    } else if (this.state === 'missing' && resolved.found) {
      this.state = 'idle';
    }
    if (this.state === 'idle') {
      await this.probeVersionIfNeeded();
    }
    const [codex, claude] = await Promise.all([
      this.nativeStatus('codex'),
      this.nativeStatus('claude'),
      this.probeQuotaIfNeeded(options?.forceQuota === true),
      this.probeModelsIfNeeded(options?.forceQuota === true),
    ]);
    const effectiveState = this.proc?.alive ? 'running' : this.state;
    const agyReady = effectiveState === 'idle' || effectiveState === 'running';
    if (!agyReady && !this.proc?.alive) {
      this.configOptions = [];
    }
    const agy = {
      state: effectiveState,
      version: this.version,
      accountTier: this.accountTier,
      configOptions: agyReady ? this.configOptions : [],
      loginCommand: formatAcpLoginCommand(this.paths, executable),
      error: this.lastError,
    };
    return {
      ...agy,
      harnesses: [{ harness: 'agy', ...agy }, codex, claude],
      executable,
      accountTier: this.accountTier,
      idleShutdownMs: this.idleShutdownMs,
      activeSessions: this.activeSessionIds.size,
      customInstructions: this.readCustomInstructions(),
      quota: agyReady ? this.quota : null,
    };
  }

  async refreshQuota(): Promise<AcpStatus> {
    this.quotaAt = 0;
    return this.status({ forceQuota: true });
  }

  readCustomInstructions(): string {
    const row = this.store.db
      .prepare('SELECT value FROM app_metadata WHERE key=?')
      .get(ACP_CUSTOM_INSTRUCTIONS_KEY) as { value?: unknown } | undefined;
    return typeof row?.value === 'string' ? row.value : '';
  }

  saveCustomInstructions(instructions: string): { instructions: string } {
    const normalized = instructions.replaceAll('\r\n', '\n').trim();
    if (!normalized) {
      this.store.db
        .prepare('DELETE FROM app_metadata WHERE key=?')
        .run(ACP_CUSTOM_INSTRUCTIONS_KEY);
    } else {
      this.store.db
        .prepare(
          'INSERT INTO app_metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
        )
        .run(ACP_CUSTOM_INSTRUCTIONS_KEY, normalized);
    }
    this.store.invalidated('settings');
    return { instructions: normalized };
  }

  private buildSystemPromptAppend(base = UIMORI_ACP_SYSTEM_PROMPT): string {
    const custom = this.readCustomInstructions().trim();
    if (!custom) return base;
    return `${base}\n\n[사용자 도우미 지침]\n${custom}`;
  }

  async reconnect(): Promise<AcpStatus> {
    this.lastError = null;
    this.probedVersion = false;
    this.version = null;
    this.quotaAt = 0;
    this.modelsAt = 0;
    this.configOptions = [];
    this.native.claude?.clearModelCache();
    await this.shutdownProcess('idle');
    const resolved = resolveAcpExecutable(this.currentExecutable());
    if (!resolved.found) {
      this.state = 'missing';
      return this.status();
    }
    try {
      const proc = await this.ensureProcess();
      try {
        await proc.request('session/list', { cwd: this.paths.workDir }, 15_000);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (isAcpAuthError(message)) {
          this.state = 'login_required';
          this.lastError = message;
          await this.shutdownProcess('login_required');
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.lastError = message;
      this.state = isAcpAuthError(message) ? 'login_required' : 'error';
    }
    return this.status({ forceQuota: true });
  }

  private async ensureProcess(): Promise<AcpProcess> {
    if (this.closed) throw new AppError(503, 'ACP_UNAVAILABLE');
    if (this.proc?.alive) return this.proc;
    if (this.startPromise) return this.startPromise;

    const executable = this.currentExecutable();
    const resolved = resolveAcpExecutable(executable);
    if (!resolved.found) {
      this.state = 'missing';
      this.lastError = `Executable not found: ${executable}`;
      throw new AppError(503, 'ACP_UNAVAILABLE');
    }

    this.startPromise = (async () => {
      ensureAcpWorkspace(this.paths);
      cleanupStaleAcpMcpDirs(this.paths);
      const env = buildAcpEnvironment(this.paths);
      const args = this.customArgs ?? buildAcpSpawnArgs(this.paths);
      const proc = new AcpProcess({
        executable,
        args,
        cwd: this.paths.workDir,
        env,
        onNotification: (method, params) => this.handleNotification(method, params),
        onRequest: (method, params) => this.handleIncomingRequest(method, params),
        onExit: ({ stderr }) => {
          if (this.proc === proc) {
            this.proc = null;
            this.supportsSessionClose = false;
            this.activeSessionIds.clear();
            this.bridgeSessions.clear();
            this.replaying.clear();
            this.replayPromises.clear();
            for (const memory of this.sessions.values()) {
              memory.bridgeIds.clear();
            }
            this.clearIdleTimer();
            if (isAcpAuthError(stderr)) {
              this.state = 'login_required';
              this.lastError = stderr;
            } else if (!this.closed) {
              this.state = stderr ? 'error' : 'idle';
              this.lastError = stderr || null;
            }
            this.failRunningTurns(stderr || 'ACP 프로세스가 예기치 않게 종료됐어요.');
          }
        },
      });
      try {
        const init: AcpInitializeResult = await proc.initialize(30_000);
        if (this.closed) throw new AppError(503, 'ACP_UNAVAILABLE');
        if (init.agentInfo?.version) this.version = init.agentInfo.version;
        const caps =
          init.agentCapabilities && typeof init.agentCapabilities === 'object'
            ? (init.agentCapabilities as Record<string, unknown>)
            : undefined;
        const mcpCaps = (caps?.mcpCapabilities ?? caps?.mcp_capabilities) as
          | Record<string, unknown>
          | undefined;
        if (mcpCaps?.http !== true) {
          throw new Error(
            'Antigravity CLI(agy)가 HTTP MCP를 지원하지 않아요. agy 1.5.26 이상으로 업데이트해 주세요.'
          );
        }
        const sessionCaps = (caps?.sessionCapabilities ?? caps?.session_capabilities) as
          | Record<string, unknown>
          | undefined;
        this.supportsSessionClose =
          sessionCaps !== undefined &&
          sessionCaps !== null &&
          typeof sessionCaps.close === 'object' &&
          sessionCaps.close !== null;
        const tier = extractAgyAccountTier(init._meta);
        if (tier) this.accountTier = tier;
        this.proc = proc;
        this.state = 'running';
        this.lastError = null;
        this.scheduleIdleShutdown();
        return proc;
      } catch (error) {
        await proc.close();
        const message = error instanceof Error ? error.message : String(error);
        this.lastError = message;
        if (isAcpAuthError(message)) {
          this.state = 'login_required';
          throw new AppError(503, 'ACP_LOGIN_REQUIRED');
        }
        this.state = 'error';
        throw new AppError(503, 'ACP_UNAVAILABLE');
      } finally {
        this.startPromise = null;
      }
    })();

    return this.startPromise;
  }

  private failRunningTurns(errorMessage: string): void {
    for (const [sessionId, memory] of this.sessions) {
      if (memory.harness !== 'agy') continue;
      for (const pending of memory.pendingPermissions.values()) {
        pending.resolve('deny');
      }
      memory.pendingPermissions.clear();
      if (memory.liveTurn) {
        const msg: AcpMessage = {
          ...memory.liveTurn.assistantMessage,
          error: errorMessage,
        };
        memory.messages.push(msg);
        memory.liveTurn = null;
        this.emit(sessionId, { type: 'turn.failed', error: errorMessage });
      }
    }
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    if (method !== 'session/update') return;
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    if (!sessionId) return;
    const update =
      params.update && typeof params.update === 'object' && !Array.isArray(params.update)
        ? (params.update as Record<string, unknown>)
        : undefined;
    if (!update) return;
    const kind = String(update.sessionUpdate ?? '');

    const replayList = this.replaying.get(sessionId);
    if (replayList) {
      if (kind === 'user_message_chunk' || kind === 'agent_message_chunk') {
        const role = kind === 'user_message_chunk' ? 'user' : 'assistant';
        const chunk = extractTextChunk(update);
        if (!chunk) return;
        const last = replayList.at(-1);
        if (last && last.role === role) {
          if (last.text.length < 512_000) last.text += chunk;
        } else if (replayList.length < 5_000) {
          replayList.push({
            id: randomUUID(),
            role,
            text: chunk,
            createdAt: new Date().toISOString(),
          });
        }
        return;
      }
      if (kind === 'config_option_update') {
        const parsed = normalizeConfigOptions(update.configOptions);
        if (parsed.length) {
          const merged = mergeAgyConfigOptions(this.configOptions, parsed);
          this.configOptions = merged;
          this.modelsAt = Date.now();
          this.getMemory(sessionId).configOptions = merged;
        }
      }
      return;
    }

    const memory = this.sessions.get(sessionId);
    if (!memory || memory.harness !== 'agy') return;

    if (kind === 'config_option_update') {
      const parsed = normalizeConfigOptions(update.configOptions);
      if (parsed.length) {
        const merged = mergeAgyConfigOptions(
          memory.configOptions.length ? memory.configOptions : this.configOptions,
          parsed
        );
        this.configOptions = merged;
        this.modelsAt = Date.now();
        memory.configOptions = merged;
        this.emit(sessionId, { type: 'config.updated', configOptions: merged });
      }
      return;
    }

    if (kind === 'usage_update') {
      const used = typeof update.used === 'number' ? update.used : null;
      const size = typeof update.size === 'number' ? update.size : null;
      if (used !== null && size !== null) {
        memory.usage = { used, size };
        this.emit(sessionId, { type: 'usage.updated', usage: memory.usage });
      }
      return;
    }

    if (kind === 'session_info_update') {
      const title = typeof update.title === 'string' ? update.title.trim() : '';
      if (title) {
        const row = this.readSessionRow(sessionId);
        if (row && row.title !== title) {
          const updatedAt = new Date().toISOString();
          this.store.db
            .prepare('UPDATE acp_sessions SET title=?, updated_at=? WHERE id=?')
            .run(title.slice(0, 200), updatedAt, sessionId);
          const session = rowToSession({
            ...row,
            title: title.slice(0, 200),
            updated_at: updatedAt,
          });
          this.emit(sessionId, { type: 'session.updated', session });
        }
      }
      return;
    }

    const live = memory.liveTurn;
    if (!live) return;

    if (kind === 'agent_message_chunk') {
      const chunk = extractTextChunk(update);
      if (!chunk) return;
      live.assistantMessage.text += chunk;
      this.emit(sessionId, { type: 'message.delta', text: chunk });
      return;
    }

    if (kind === 'agent_thought_chunk') {
      const chunk = extractTextChunk(update);
      if (!chunk) return;
      live.assistantMessage.thought = (live.assistantMessage.thought ?? '') + chunk;
      this.emit(sessionId, { type: 'thought.delta', text: chunk });
      return;
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : randomUUID();
      const rawName =
        typeof update.name === 'string'
          ? update.name
          : typeof update.title === 'string'
            ? update.title
            : '';
      const calls = (live.assistantMessage.toolCalls ??= []);
      let existing = calls.find((item) => item.toolCallId === toolCallId);
      const nextStatus = mapToolStatus(update.status);
      if (!existing) {
        existing = {
          toolCallId,
          name: rawName || 'tool',
          title: formatToolCallLabel(rawName || 'tool', update.rawInput),
          status: nextStatus,
        };
        calls.push(existing);
      } else {
        if (rawName && existing.name === 'tool') {
          existing.name = rawName;
          existing.title = formatToolCallLabel(rawName, update.rawInput);
        }
        if (existing.status !== 'rejected') {
          existing.status = nextStatus;
        }
      }
      if (typeof update.error === 'string' && update.error) {
        existing.error = update.error;
      }
      this.emit(sessionId, { type: 'tool.update', toolCall: { ...existing } });
    }
  }

  private async handleIncomingRequest(
    method: string,
    params: Record<string, unknown>
  ): Promise<unknown> {
    if (method !== 'session/request_permission') {
      throw new AcpRpcError(-32601, `Unsupported client method: ${method}`);
    }
    const wire = params as AcpPermissionWireParams;
    const chosen =
      this.sessions.get(wire.sessionId ?? '')?.harness === 'agy'
        ? await this.authorizeTool(wire)
        : 'deny';
    return { outcome: { outcome: 'selected', optionId: resolveOptionId(wire.options, chosen) } };
  }

  private async authorizeTool(
    wire: AcpPermissionWireParams,
    signal?: AbortSignal
  ): Promise<'allow' | 'deny'> {
    const sessionId = typeof wire.sessionId === 'string' ? wire.sessionId : '';
    const toolCallId = wire.toolCall?.toolCallId ?? randomUUID();
    const rawName = wire.toolCall?.name ?? wire.toolCall?.title ?? 'unknown';
    const decision = evaluateAcpPermission(this.store, wire, {
      stagedImagesDir: this.paths.stagedImagesDir,
      brainDir: this.paths.brainDir,
    });

    const recordToolState = (patch: Partial<AcpToolCallState>) => {
      if (!sessionId) return;
      const memory = this.sessions.get(sessionId);
      const live = memory?.liveTurn;
      if (!live) return;
      const calls = (live.assistantMessage.toolCalls ??= []);
      let item = calls.find((entry) => entry.toolCallId === toolCallId);
      if (!item) {
        item = {
          toolCallId,
          name: rawName,
          title: patch.title ?? formatToolCallLabel(rawName, wire.toolCall?.rawInput),
          status: patch.status ?? 'pending',
        };
        calls.push(item);
      }
      Object.assign(item, patch);
      this.emit(sessionId, { type: 'tool.update', toolCall: { ...item } });
    };

    if (decision.outcome === 'allow') {
      recordToolState({ title: decision.title, status: 'in_progress' });
      return 'allow';
    }

    if (decision.outcome === 'deny') {
      recordToolState({
        title: decision.title,
        status: 'rejected',
        error: decision.reason,
      });
      return 'deny';
    }

    const requestId = randomUUID();
    const permission: AcpPermissionRequest = {
      requestId,
      sessionId,
      toolCallId,
      toolName: decision.toolName,
      ...(decision.action ? { action: decision.action } : {}),
      risk: decision.risk,
      title: decision.title,
      summary: decision.summary,
      createdAt: new Date().toISOString(),
    };
    recordToolState({
      title: decision.title,
      summary: decision.summary,
      risk: decision.risk,
      status: 'pending',
    });

    const memory = this.sessions.get(sessionId);
    const turn = memory?.liveTurn;
    if (!memory || !turn || turn.cancelled || signal?.aborted) return 'deny';
    const abort = () => {
      const pending = memory.pendingPermissions.get(requestId);
      if (!pending) return;
      memory.pendingPermissions.delete(requestId);
      pending.resolve('deny');
      this.emit(sessionId, { type: 'permission.resolved', requestId, decision: 'deny' });
    };
    const chosen = await new Promise<'allow' | 'deny'>((resolveDecision) => {
      memory.pendingPermissions.set(requestId, {
        request: permission,
        options: wire.options,
        resolve: resolveDecision,
      });
      signal?.addEventListener('abort', abort, { once: true });
      this.emit(sessionId, { type: 'permission.requested', permission });
    });
    signal?.removeEventListener('abort', abort);
    if (memory.liveTurn !== turn) return 'deny';

    if (chosen === 'deny') {
      recordToolState({
        title: decision.title,
        summary: decision.summary,
        risk: decision.risk,
        status: 'rejected',
        error: '사용자가 요청을 거절했어요.',
      });
    } else {
      recordToolState({
        title: decision.title,
        summary: decision.summary,
        risk: decision.risk,
        status: 'in_progress',
      });
    }

    return chosen;
  }

  private async applySessionConfig(
    proc: AcpProcess,
    sessionId: string,
    modelId: string | null,
    thoughtLevel: string | null
  ): Promise<AcpConfigOption[]> {
    const memory = this.sessions.get(sessionId);
    if (!memory) return [];
    let latest = memory.configOptions;
    const applyOne = async (configId: string, value: string | null) => {
      if (!value || this.sessions.get(sessionId) !== memory) return;
      try {
        const response = (await proc.request('session/set_config_option', {
          sessionId,
          configId,
          value,
        })) as { configOptions?: unknown } | undefined;
        const parsed = normalizeConfigOptions(response?.configOptions);
        if (parsed.length && this.sessions.get(sessionId) === memory) {
          const merged = mergeAgyConfigOptions(latest.length ? latest : this.configOptions, parsed);
          latest = merged;
          this.configOptions = merged;
          this.modelsAt = Date.now();
          memory.configOptions = merged;
          this.emit(sessionId, { type: 'config.updated', configOptions: merged });
        }
      } catch {}
    };
    await applyOne('model', modelId);
    await applyOne('thought_level', thoughtLevel);
    return latest;
  }

  private async ensureSessionActive(row: SessionRow): Promise<AcpProcess> {
    const existingResume = this.resumePromises.get(row.id);
    if (existingResume) return existingResume;
    const task = (async (): Promise<AcpProcess> => {
      const memory = this.getMemory(row.id, row.chat_id, row.harness);
      const pendingReplay = this.replayPromises.get(row.id);
      if (pendingReplay) await pendingReplay;
      const proc = await this.ensureProcess();
      if (this.sessions.get(row.id) !== memory) throw new AppError(404, 'ACP_SESSION_NOT_FOUND');
      if (this.activeSessionIds.has(row.id)) return proc;
      const bridgeId = row.id;
      const mcpServers = this.buildMcpServers(bridgeId);
      this.registerBridgeForSession(bridgeId, row.id);
      try {
        const response = (await proc.request(
          'session/resume',
          {
            sessionId: row.id,
            cwd: this.paths.workDir,
            mcpServers,
            _meta: this.buildSessionMeta(mcpServers),
          },
          30_000
        )) as { configOptions?: unknown; models?: unknown; _meta?: unknown } | undefined;
        this.markSessionActive(proc, row.id, memory);
        const tier = extractAgyAccountTier(response?._meta);
        if (tier) this.accountTier = tier;
        const parsed = normalizeConfigOptions(response?.configOptions);
        const merged = mergeAgyConfigOptions(this.configOptions, parsed, response?.models);
        if (merged.length) {
          this.configOptions = merged;
          this.modelsAt = Date.now();
          memory.configOptions = merged;
        }
        await this.applySessionConfig(proc, row.id, row.model_id, row.thought_level);
        return proc;
      } catch (error) {
        if (!this.activeSessionIds.has(row.id) && this.bridgeSessions.get(bridgeId) === row.id) {
          this.unregisterBridge(bridgeId);
        }
        if (error instanceof AppError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        if (isAcpAuthError(message)) {
          this.state = 'login_required';
          this.lastError = message;
          throw new AppError(503, 'ACP_LOGIN_REQUIRED');
        }
        throw new AppError(409, 'ACP_SESSION_EXPIRED');
      }
    })();
    this.resumePromises.set(row.id, task);
    try {
      return await task;
    } finally {
      if (this.resumePromises.get(row.id) === task) {
        this.resumePromises.delete(row.id);
      }
    }
  }

  listSessions(
    input: { kind: 'library' | 'all' } | { kind: 'chat'; chatId: string }
  ): AcpSessionSummary[] {
    let rows: SessionRow[];
    if (input.kind === 'chat') {
      this.store.chat(input.chatId);
      rows = this.store.db
        .prepare('SELECT * FROM acp_sessions WHERE chat_id=? ORDER BY updated_at DESC, id DESC')
        .all(input.chatId) as SessionRow[];
    } else if (input.kind === 'library') {
      rows = this.store.db
        .prepare(
          'SELECT * FROM acp_sessions WHERE chat_id IS NULL ORDER BY updated_at DESC, id DESC'
        )
        .all() as SessionRow[];
    } else {
      rows = this.store.db
        .prepare('SELECT * FROM acp_sessions ORDER BY updated_at DESC, id DESC')
        .all() as SessionRow[];
    }
    const chatTitles = new Map<string, string>();
    for (const row of rows) {
      if (row.chat_id && !chatTitles.has(row.chat_id)) {
        try {
          chatTitles.set(row.chat_id, this.store.chat(row.chat_id).title);
        } catch {
          // ignore
        }
      }
    }
    return rows.map((row) => {
      const session = rowToSession(row);
      const memory = this.sessions.get(row.id);
      return {
        ...session,
        ...(row.chat_id && chatTitles.has(row.chat_id)
          ? { chatTitle: chatTitles.get(row.chat_id) }
          : {}),
        running: Boolean(memory?.liveTurn),
        pendingPermissions: memory?.pendingPermissions.size ?? 0,
      };
    });
  }

  private async nativeStatus(harness: 'codex' | 'claude'): Promise<AcpHarnessStatus> {
    const runner = this.native[harness];
    if (!runner)
      return {
        harness,
        state: 'missing',
        loginCommand: '',
        version: null,
        configOptions: [],
        error: null,
      };
    return runner.status();
  }

  private async nativeConfig(
    harness: 'codex' | 'claude',
    input: { modelId?: string; thoughtLevel?: string },
    row?: SessionRow
  ) {
    const { state, configOptions } = await this.nativeStatus(harness);
    if (state === 'login_required') throw new AppError(503, 'ACP_LOGIN_REQUIRED');
    if (this.closed || state === 'missing' || state === 'error')
      throw new AppError(503, 'ACP_UNAVAILABLE');
    const models = configOptions.find((option) => option.id === 'model');
    const modelId = input.modelId ?? row?.model_id ?? models?.currentValue;
    if (!modelId || !models?.options.some((item) => item.value === modelId))
      throw new AppError(400, 'INVALID_REQUEST');
    const thoughts = acpThoughtOption(configOptions, modelId);
    const previous = thoughts?.options.find((item) => item.value === row?.thought_level);
    const thoughtLevel = input.thoughtLevel ?? previous?.value ?? thoughts?.currentValue ?? null;
    if (thoughtLevel && !thoughts?.options.some((item) => item.value === thoughtLevel))
      throw new AppError(400, 'INVALID_REQUEST');
    return { configOptions, modelId, thoughtLevel };
  }

  async createSession(input: {
    harness?: AcpHarness;
    scope: AcpScope;
    title?: string;
    modelId?: string;
    thoughtLevel?: string;
  }): Promise<AcpSession> {
    if (input.scope.kind === 'chat') {
      this.store.chat(input.scope.chatId);
    }
    const harness = input.harness ?? 'agy';
    if (harness !== 'agy') {
      const { configOptions, modelId, thoughtLevel } = await this.nativeConfig(harness, input);
      return this.insertSession(input, randomUUID(), configOptions, modelId, thoughtLevel);
    }
    const proc = await this.ensureProcess();
    const bridgeId = randomUUID();
    const mcpServers = this.buildMcpServers(bridgeId);
    let response: {
      sessionId?: string;
      configOptions?: unknown;
      models?: unknown;
      _meta?: unknown;
    };
    try {
      response = (await proc.request(
        'session/new',
        {
          cwd: this.paths.workDir,
          mcpServers,
          _meta: this.buildSessionMeta(mcpServers),
        },
        30_000
      )) as { sessionId?: string; configOptions?: unknown; models?: unknown; _meta?: unknown };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.lastError = message;
      if (isAcpAuthError(message)) {
        this.state = 'login_required';
        throw new AppError(503, 'ACP_LOGIN_REQUIRED');
      }
      throw new AppError(503, 'ACP_UNAVAILABLE');
    }

    const sessionId = typeof response?.sessionId === 'string' ? response.sessionId : randomUUID();
    const chatId = input.scope.kind === 'chat' ? input.scope.chatId : null;
    const tier = extractAgyAccountTier(response?._meta);
    if (tier) this.accountTier = tier;
    const parsedConfig = normalizeConfigOptions(response?.configOptions);
    const mergedConfig = mergeAgyConfigOptions(this.configOptions, parsedConfig, response?.models);
    if (mergedConfig.length) {
      this.configOptions = mergedConfig;
      this.modelsAt = Date.now();
    }
    const memory = this.getMemory(sessionId, chatId);
    memory.configOptions = mergedConfig.length ? mergedConfig : [...this.configOptions];
    memory.loadedFromAcp = true;
    this.activeSessionIds.add(sessionId);
    this.registerBridgeForSession(bridgeId, sessionId);

    if (input.modelId || input.thoughtLevel) {
      await this.applySessionConfig(
        proc,
        sessionId,
        input.modelId ?? null,
        input.thoughtLevel ?? null
      );
    }

    const effectiveModel =
      input.modelId ??
      memory.configOptions.find((opt) => opt.id === 'model' || opt.category === 'model')
        ?.currentValue ??
      null;
    const effectiveThought =
      input.thoughtLevel ??
      acpThoughtOption(memory.configOptions, effectiveModel)?.currentValue ??
      null;

    try {
      return this.insertSession(
        input,
        sessionId,
        memory.configOptions,
        effectiveModel,
        effectiveThought
      );
    } catch (error) {
      if (this.sessions.get(sessionId) === memory) this.sessions.delete(sessionId);
      this.activeSessionIds.delete(sessionId);
      if (this.bridgeSessions.get(bridgeId) === sessionId) this.unregisterBridge(bridgeId);
      throw error;
    }
  }

  private insertSession(
    input: { harness?: AcpHarness; scope: AcpScope; title?: string },
    sessionId: string,
    configOptions: AcpConfigOption[],
    effectiveModel: string | null,
    effectiveThought: string | null
  ): AcpSession {
    const harness = input.harness ?? 'agy';
    const chatId = input.scope.kind === 'chat' ? input.scope.chatId : null;
    if (chatId) this.store.chat(chatId);
    const now = new Date().toISOString();
    const scopeKey = acpScopeKey(input.scope);
    const title = input.title?.trim() || '새 도우미 대화';

    this.store.db
      .prepare(
        `INSERT INTO acp_sessions(id, scope_key, chat_id, scope, title, model_id, thought_level, created_at, updated_at, harness)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        sessionId,
        scopeKey,
        chatId,
        JSON.stringify(input.scope),
        title,
        effectiveModel,
        effectiveThought,
        now,
        now,
        harness
      );

    this.getMemory(sessionId, chatId, harness).configOptions = configOptions;
    this.onSessionsChanged?.();
    if (harness === 'agy') this.scheduleIdleShutdown();
    return {
      harness,
      id: sessionId,
      scopeKey,
      chatId,
      scope: input.scope,
      title,
      modelId: effectiveModel,
      thoughtLevel: effectiveThought,
      createdAt: now,
      updatedAt: now,
    };
  }

  async readSession(id: string): Promise<AcpSessionDetail> {
    const row = this.requireSessionRow(id);
    const memory = this.getMemory(id, row.chat_id, row.harness);

    const existingReplay = this.replayPromises.get(id);
    if (existingReplay) {
      await existingReplay;
      return this.buildSessionDetail(row, memory);
    }

    if (
      !memory.loadedFromAcp &&
      memory.messages.length === 0 &&
      !memory.startingTurn &&
      !memory.liveTurn
    ) {
      const resolved = resolveAcpExecutable(this.currentExecutable());
      if (resolved.found && this.state !== 'login_required' && this.state !== 'missing') {
        let replayTask!: Promise<void>;
        replayTask = (async () => {
          const bridgeId = id;
          try {
            const proc = await this.ensureProcess();
            if (this.sessions.get(id) !== memory) return;
            const replayBuffer: AcpMessage[] = [];
            const mcpServers = this.buildMcpServers(bridgeId);
            this.replaying.set(id, replayBuffer);
            this.registerBridgeForSession(bridgeId, id);
            try {
              const response = (await proc.request(
                'session/load',
                {
                  sessionId: id,
                  cwd: this.paths.workDir,
                  mcpServers,
                  _meta: this.buildSessionMeta(mcpServers),
                },
                30_000
              )) as { configOptions?: unknown; models?: unknown; _meta?: unknown } | undefined;
              this.markSessionActive(proc, id, memory);
              const tier = extractAgyAccountTier(response?._meta);
              if (tier) this.accountTier = tier;
              const parsed = normalizeConfigOptions(response?.configOptions);
              const merged = mergeAgyConfigOptions(this.configOptions, parsed, response?.models);
              if (merged.length) {
                this.configOptions = merged;
                this.modelsAt = Date.now();
                memory.configOptions = merged;
              }
              memory.messages = replayBuffer.map((message) => {
                if (message.role === 'user') {
                  return { ...message, text: stripContextHeader(message.text) };
                }
                const discovered = collectUnattachedSessionBrainImages(
                  this.paths,
                  id,
                  message.text,
                  new Set()
                );
                return discovered.length > 0
                  ? { ...message, generatedImages: discovered }
                  : message;
              });
              memory.loadedFromAcp = true;
              await this.applySessionConfig(proc, id, row.model_id, row.thought_level);
            } finally {
              if (this.replaying.get(id) === replayBuffer) {
                this.replaying.delete(id);
              }
            }
            this.scheduleIdleShutdown();
          } catch {
            if (!this.activeSessionIds.has(id) && this.bridgeSessions.get(bridgeId) === id) {
              this.unregisterBridge(bridgeId);
            }
          } finally {
            if (this.replayPromises.get(id) === replayTask) {
              this.replayPromises.delete(id);
            }
          }
        })();
        this.replayPromises.set(id, replayTask);
        await replayTask;
      }
    }

    return this.buildSessionDetail(row, memory);
  }

  private buildSessionDetail(row: SessionRow, memory: SessionMemory): AcpSessionDetail {
    const messages = memory.liveTurn
      ? [...memory.messages, memory.liveTurn.assistantMessage]
      : [...memory.messages];
    return {
      session: rowToSession(row),
      messages,
      running: Boolean(memory.liveTurn),
      pendingPermissions: [...memory.pendingPermissions.values()].map((entry) => entry.request),
      configOptions:
        memory.configOptions.length || row.harness !== 'agy'
          ? memory.configOptions
          : this.configOptions,
      usage: memory.usage,
      loadedFromAcp: memory.loadedFromAcp,
    };
  }

  async updateSession(input: {
    id: string;
    title?: string;
    modelId?: string;
    thoughtLevel?: string;
  }): Promise<AcpSession> {
    const row = this.requireSessionRow(input.id);
    let nextModel = input.modelId ?? row.model_id;
    let nextThought = input.thoughtLevel ?? row.thought_level;
    if (input.modelId !== undefined || input.thoughtLevel !== undefined) {
      if (row.harness !== 'agy') {
        const config = await this.nativeConfig(row.harness, input, row);
        this.requireSessionRow(row.id);
        const memory = this.getMemory(row.id, row.chat_id, row.harness);
        if (memory.liveTurn || memory.startingTurn) throw new AppError(409, 'ACP_TURN_BUSY');
        nextModel = config.modelId;
        nextThought = config.thoughtLevel;
        memory.configOptions = config.configOptions;
        this.emit(row.id, { type: 'config.updated', configOptions: config.configOptions });
      } else if (this.proc?.alive) {
        const memory = this.getMemory(row.id, row.chat_id, row.harness);
        if (memory.liveTurn || memory.startingTurn) throw new AppError(409, 'ACP_TURN_BUSY');
        const proc = await this.ensureSessionActive(row);
        const latest = await this.applySessionConfig(
          proc,
          row.id,
          input.modelId ?? null,
          input.thoughtLevel ?? null
        );
        if (input.modelId !== undefined && input.thoughtLevel === undefined) {
          const thought = acpThoughtOption(latest, nextModel);
          if (!thought) nextThought = null;
          else if (!nextThought || !thought.options.some((item) => item.value === nextThought)) {
            nextThought = thought.currentValue || null;
          }
        }
      } else if (
        input.modelId !== undefined &&
        input.thoughtLevel === undefined &&
        this.configOptions.length > 0
      ) {
        const thought = acpThoughtOption(this.configOptions, nextModel);
        if (!thought) nextThought = null;
        else if (!nextThought || !thought.options.some((item) => item.value === nextThought)) {
          nextThought = thought.currentValue || null;
        }
      }
    }

    const nextTitle = input.title?.trim() ?? this.requireSessionRow(row.id).title;
    const updatedAt = new Date().toISOString();
    this.store.db
      .prepare(
        'UPDATE acp_sessions SET title=?, model_id=?, thought_level=?, updated_at=? WHERE id=?'
      )
      .run(nextTitle, nextModel, nextThought, updatedAt, row.id);

    const updated = rowToSession({
      ...row,
      title: nextTitle,
      model_id: nextModel,
      thought_level: nextThought,
      updated_at: updatedAt,
    });
    this.emit(row.id, { type: 'session.updated', session: updated });
    this.onSessionsChanged?.();
    return updated;
  }

  private forgetSession(id: string): void {
    const memory = this.sessions.get(id);
    if (memory) {
      for (const pending of memory.pendingPermissions.values()) {
        pending.resolve('deny');
      }
      memory.pendingPermissions.clear();
      memory.liveTurn?.controller?.abort();
      if (memory.harness === 'agy' && memory.liveTurn && this.proc?.alive) {
        this.proc.notify('session/cancel', { sessionId: id });
      }
      memory.liveTurn = null;
      this.unregisterSessionBridges(memory);
      this.sessions.delete(id);
    }
    if (this.activeSessionIds.delete(id)) this.closeRemoteSession(id);
    this.replaying.delete(id);
  }

  async deleteSession(id: string): Promise<{ deleted: true }> {
    this.requireSessionRow(id);
    this.forgetSession(id);
    this.store.db.prepare('DELETE FROM acp_sessions WHERE id=?').run(id);
    cleanupSessionStagedImages(this.paths, id);
    this.onSessionsChanged?.();
    this.maybeFlushPendingExecutableRefresh();
    this.scheduleIdleShutdown();
    return { deleted: true };
  }

  handleChatDeleted(chatId: string): void {
    const affected = new Set<string>();
    for (const [sessionId, memory] of this.sessions) {
      if (memory.chatId === chatId) affected.add(sessionId);
    }
    const dbRows = this.store.db
      .prepare('SELECT id FROM acp_sessions WHERE chat_id=?')
      .all(chatId) as { id: string }[];
    for (const row of dbRows) affected.add(row.id);

    if (affected.size === 0) return;

    for (const sessionId of affected) {
      this.forgetSession(sessionId);
      cleanupSessionStagedImages(this.paths, sessionId);
    }
    this.onSessionsChanged?.();
    this.maybeFlushPendingExecutableRefresh();
    this.scheduleIdleShutdown();
  }

  private buildContextHeader(
    row: SessionRow,
    selection?: AcpSelectionPayload,
    editor?: AcpEditorPayload
  ): string {
    const lines: string[] = [];
    if (row.chat_id) {
      try {
        const chat = this.store.chat(row.chat_id);
        const history = this.store.history(chat.headRevision);
        lines.push(`scope: chat`);
        lines.push(`chatId: ${chat.id}`);
        lines.push(`chatTitle: ${chat.title}`);
        lines.push(`headRevision: ${chat.headRevision ?? 'null'}`);
        lines.push(`settingsRevision: ${chat.settingsRevision}`);
        lines.push(`sceneCount: ${history.length}`);
        const latest = history.at(-1);
        if (latest) {
          lines.push(`latestSourceId: ${latest.revision}`);
          if (latest.contentHash) lines.push(`latestSourceHash: ${latest.contentHash}`);
        }
      } catch {
        lines.push(`scope: chat`, `chatId: ${row.chat_id}`);
      }
    } else {
      lines.push(`scope: library`);
    }
    if (selection) {
      lines.push(`selectedSourceId: ${selection.sourceId}`);
      lines.push(`selectedSourceHash: ${selection.sourceHash}`);
      const end = textPageEnd(selection.text, 0, ACP_SELECTION_PAGE_CHARS);
      const excerpt = JSON.stringify(selection.text.slice(0, end)).replaceAll(
        CONTEXT_HEADER_END,
        '[\\/UIMORI_CONTEXT]'
      );
      lines.push(`selectedText: ${excerpt}`);
      if (end < selection.text.length)
        lines.push(
          `selectionTruncated: ${end}/${selection.text.length} UTF-16 units. More available this turn via resource_read(source="selection", textOffset=${end}). Use nextOffset as textOffset for further pages.`
        );
    }
    if (editor) {
      lines.push(`editorKind: ${editor.kind}`);
      if (editor.kind === 'content') {
        let contentKind: string | undefined;
        if (editor.model && typeof editor.model === 'object' && 'kind' in editor.model) {
          const rawKind = (editor.model as { kind?: unknown }).kind;
          if (typeof rawKind === 'string') contentKind = rawKind;
        }
        if (!contentKind && editor.targetId) {
          try {
            contentKind = this.store.product.stored('content', editor.targetId).kind;
          } catch {
            // ignore missing content
          }
        }
        if (contentKind) lines.push(`editorContentKind: ${contentKind}`);
      }
      lines.push(`editorTitle: ${editor.title}`);
      lines.push(`editorSource: ${editor.source ?? 'saved'}`);
      if (editor.targetId) lines.push(`editorTargetId: ${editor.targetId}`);
      if (editor.revision !== null) lines.push(`editorRevision: ${editor.revision}`);
      if (editor.location?.path) lines.push(`editorPath: ${editor.location.path}`);
      if (editor.focus && typeof editor.focus === 'object' && !Array.isArray(editor.focus)) {
        const focus = editor.focus as Record<string, unknown>;
        if (typeof focus.section === 'string' && focus.section) {
          lines.push(`editorFocusSection: ${focus.section}`);
        }
        const item = focus.item as { label?: unknown } | undefined;
        if (typeof item?.label === 'string' && item.label) {
          lines.push(`editorFocusItem: ${item.label}`);
        }
        const field = focus.field as { label?: unknown; path?: unknown } | undefined;
        if (typeof field?.label === 'string' && field.label) {
          lines.push(`editorFocusField: ${field.label}`);
        }
      }
      if (editor.source === 'unsaved') {
        lines.push(
          'editorDraftNote: 열려 있는 미저장 편집 초안은 resource_read(source="editor")로 읽을 수 있습니다.'
        );
      } else if (editor.targetId) {
        lines.push(
          `editorReadHint: 열려 있는 저장 자료는 resource_read(kind="${editor.kind}", id="${editor.targetId}")로 바로 읽을 수 있습니다.`
        );
      }
    }
    return `${CONTEXT_HEADER_START}\n${lines.join('\n')}\n${CONTEXT_HEADER_END}\n\n`;
  }

  private saveNativeMessage(sessionId: string, message: AcpMessage): void {
    // CLI histories own attachments. The DB keeps only the display transcript.
    const { images, ...display } = message;
    if (images?.length)
      display.text = [display.text, `[첨부 이미지 ${images.length}장]`].filter(Boolean).join('\n');
    this.store.db
      .prepare('INSERT INTO acp_session_messages(session_id,body) VALUES (?,?)')
      .run(sessionId, JSON.stringify(display));
  }

  private async runNative(
    row: SessionRow,
    memory: SessionMemory,
    live: LiveTurnState,
    text: string,
    images: AcpImageAttachment[]
  ): Promise<{ stopReason: string }> {
    const { id } = row;
    const controller = live.controller!;
    const signal = controller.signal;
    const active = () => memory.liveTurn === live && !signal.aborted;
    const turn: HarnessTurn = {
      sessionId: id,
      remoteId: row.remote_id,
      onRemoteId: (remoteId) => {
        signal.throwIfAborted();
        if (!active() || !remoteId || (row.remote_id && row.remote_id !== remoteId))
          throw new HarnessError('도우미 대화 식별자가 달라서 실행을 중단했어요.');
        this.store.db.prepare('UPDATE acp_sessions SET remote_id=? WHERE id=?').run(remoteId, id);
        row.remote_id = remoteId;
      },
      modelId: row.model_id!,
      thoughtLevel: row.thought_level,
      instructions: this.buildSystemPromptAppend(NATIVE_INSTRUCTIONS),
      text,
      images,
      signal,
      onText: (chunk) => {
        if (!active()) return;
        live.assistantMessage.text += chunk;
        this.emit(id, { type: 'message.delta', text: chunk });
      },
      onThought: (chunk) => {
        if (!active()) return;
        live.assistantMessage.thought = (live.assistantMessage.thought ?? '') + chunk;
        this.emit(id, { type: 'thought.delta', text: chunk });
      },
      onUsage: (usage) => {
        if (!active()) return;
        memory.usage = usage;
        this.emit(id, { type: 'usage.updated', usage });
      },
    };
    const tools = harnessTools(
      turn,
      this.toolsForTurn(() => (active() ? this.contextForSession(id, memory, live.selection) : {})),
      (wire, requestSignal) => this.authorizeTool(wire, requestSignal),
      (toolCallId, status) => {
        const item = live.assistantMessage.toolCalls?.find(
          (call) => call.toolCallId === toolCallId
        );
        if (!active() || !item) return;
        item.status = status;
        this.emit(id, { type: 'tool.update', toolCall: { ...item } });
      }
    );
    try {
      if (row.harness === 'codex') {
        await this.native.codex.run(turn, tools);
      } else {
        const claude = this.native.claude;
        if (!claude) throw new HarnessError('Claude Code 실행 파일을 찾지 못했어요.');
        await withClaudeMcp(tools, (mcp) => claude.run(turn, mcp));
      }
      return { stopReason: signal.aborted ? 'cancelled' : 'end_turn' };
    } catch (error) {
      if (signal.aborted) return { stopReason: 'cancelled' };
      throw error;
    } finally {
      controller.abort();
    }
  }

  async sendMessage(input: {
    id: string;
    text: string;
    images?: AcpImageAttachment[];
    editor?: AcpEditorPayload;
    selection?: AcpSelectionPayload;
  }): Promise<{ accepted: true; message: AcpMessage }> {
    const row = this.requireSessionRow(input.id);
    const memory = this.getMemory(row.id, row.chat_id, row.harness);
    if (memory.startingTurn || memory.liveTurn) {
      throw new AppError(409, 'ACP_TURN_BUSY');
    }
    const trimmed = input.text.trim();
    if (!trimmed && (!input.images || input.images.length === 0)) {
      throw new AppError(400, 'INVALID_REQUEST');
    }

    if (this.closed) throw new AppError(503, 'ACP_UNAVAILABLE');
    let proc: AcpProcess | undefined;
    if (row.harness === 'agy') {
      memory.startingTurn = { cancelled: false };
      try {
        proc = await this.ensureSessionActive(row);
        if (this.sessions.get(row.id) !== memory) throw new AppError(404, 'ACP_SESSION_NOT_FOUND');
        if (memory.startingTurn.cancelled) throw new AppError(409, 'ACP_TURN_CANCELLED');
        if (proc !== this.proc || !proc.alive) throw new AppError(503, 'ACP_UNAVAILABLE');
      } catch (error) {
        memory.startingTurn = null;
        this.maybeFlushPendingExecutableRefresh();
        this.scheduleIdleShutdown();
        throw error;
      }
      memory.startingTurn = null;
      this.clearIdleTimer();
    } else if (!row.model_id) {
      throw new AppError(409, 'ACP_SESSION_EXPIRED');
    }

    const now = new Date().toISOString();
    const userMessage: AcpMessage = {
      id: randomUUID(),
      role: 'user',
      text: trimmed,
      ...(input.images?.length ? { images: input.images } : {}),
      createdAt: now,
    };
    const assistantMessage: AcpMessage = {
      id: randomUUID(),
      role: 'assistant',
      text: '',
      createdAt: now,
    };
    const contextHeader = this.buildContextHeader(row, input.selection, input.editor);
    const text = `${contextHeader}${trimmed || '첨부한 이미지를 확인해 주세요.'}`;
    const images = input.images ?? [];
    if (!proc) {
      const title =
        !memory.messages.length && row.title === '새 도우미 대화'
          ? trimmed.slice(0, textPageEnd(trimmed, 0, 48)).replace(/\s+/gu, ' ') || '이미지 확인'
          : row.title;
      this.store.transaction(() => {
        this.saveNativeMessage(row.id, userMessage);
        this.store.db
          .prepare('UPDATE acp_sessions SET title=?,updated_at=? WHERE id=?')
          .run(title, now, row.id);
      });
      if (title !== row.title) {
        row.title = title;
        row.updated_at = now;
        this.emit(row.id, { type: 'session.updated', session: rowToSession(row) });
      }
    }
    memory.messages.push(userMessage);
    const turn: LiveTurnState = {
      controller: proc ? undefined : new AbortController(),
      assistantMessage,
      editor: input.editor?.source === 'unsaved' ? input.editor : undefined,
      selection: input.selection,
    };
    memory.liveTurn = turn;

    this.emit(row.id, { type: 'turn.started', message: userMessage });
    const prompt = proc
      ? proc.request<{ stopReason?: string }>(
          'session/prompt',
          {
            sessionId: row.id,
            prompt: [
              { type: 'text', text },
              ...images.map(({ mimeType, data }) => ({ type: 'image', mimeType, data })),
            ],
          },
          0
        )
      : this.runNative(row, memory, turn, text, images);

    const finished = prompt
      .then((result) => {
        if (memory.liveTurn !== turn) return;
        const stopReason = typeof result?.stopReason === 'string' ? result.stopReason : 'end_turn';
        if (proc) {
          const existing = assistantMessage.generatedImages ?? [];
          const discovered = collectUnattachedSessionBrainImages(
            this.paths,
            row.id,
            assistantMessage.text,
            new Set(existing.map((item) => item.url))
          );
          if (discovered.length) assistantMessage.generatedImages = [...existing, ...discovered];
        }
        this.finishTurn(row, memory, { ...assistantMessage, stopReason });
      })
      .catch((error: unknown) => {
        if (memory.liveTurn !== turn) return;
        let message =
          error instanceof HarnessError
            ? error.message
            : '도우미 요청을 완료하지 못했어요. 연결 상태를 확인해 주세요.';
        if (proc) {
          const rawMessage = error instanceof Error ? error.message : String(error);
          message = rawMessage;
          if (isAcpAuthError(rawMessage)) {
            this.state = 'login_required';
            this.lastError = rawMessage;
            message =
              'Antigravity ACP 로그인이 필요해요. 설정의 에이전트와 구독에서 로그인 안내를 확인해 주세요.';
          }
        }
        this.finishTurn(row, memory, { ...assistantMessage, error: message });
      });
    if (!proc) {
      this.nativeTurns.add(finished);
      void finished.finally(() => this.nativeTurns.delete(finished));
    }
    return { accepted: true, message: userMessage };
  }

  private finishTurn(row: SessionRow, memory: SessionMemory, message: AcpMessage): void {
    for (const pending of memory.pendingPermissions.values()) pending.resolve('deny');
    memory.pendingPermissions.clear();
    if (message.stopReason === 'cancelled' || message.error) {
      for (const call of message.toolCalls ?? []) {
        if (call.status !== 'pending' && call.status !== 'in_progress') continue;
        call.status = call.status === 'pending' ? 'rejected' : 'failed';
        call.error = '응답이 중단됐어요. 다시 요청하기 전에 실행 결과를 확인해 주세요.';
        this.emit(row.id, { type: 'tool.update', toolCall: { ...call } });
      }
    }
    try {
      this.store.transaction(() => {
        if (row.harness !== 'agy') this.saveNativeMessage(row.id, message);
        this.store.db
          .prepare('UPDATE acp_sessions SET updated_at=? WHERE id=?')
          .run(new Date().toISOString(), row.id);
      });
    } catch {
      message.error =
        '도우미 응답 기록을 저장하지 못했어요. 이미 실행된 작업은 작업 현황에서 확인해 주세요.';
    }
    memory.messages.push(message);
    memory.liveTurn = null;
    if (message.error) this.emit(row.id, { type: 'turn.failed', error: message.error });
    else
      this.emit(row.id, { type: 'turn.finished', message, stopReason: message.stopReason ?? null });
    this.onSessionsChanged?.();
    if (row.harness === 'agy') {
      this.maybeFlushPendingExecutableRefresh();
      this.scheduleIdleShutdown();
    }
  }

  cancelTurn(id: string): { cancelled: boolean } {
    this.requireSessionRow(id);
    const memory = this.sessions.get(id);
    if (memory?.startingTurn) {
      memory.startingTurn.cancelled = true;
      return { cancelled: true };
    }
    if (!memory?.liveTurn) return { cancelled: false };
    memory.liveTurn.cancelled = true;
    for (const [requestId, pending] of memory.pendingPermissions) {
      pending.resolve('deny');
      this.emit(id, { type: 'permission.resolved', requestId, decision: 'deny' });
    }
    memory.pendingPermissions.clear();
    if (memory.liveTurn.controller) memory.liveTurn.controller.abort();
    else if (this.proc?.alive) this.proc.notify('session/cancel', { sessionId: id });
    return { cancelled: true };
  }

  respondPermission(input: { id: string; requestId: string; decision: 'allow' | 'deny' }): {
    resolved: true;
  } {
    this.requireSessionRow(input.id);
    const memory = this.sessions.get(input.id);
    const entry = memory?.pendingPermissions.get(input.requestId);
    if (!entry) throw new AppError(404, 'ACP_PERMISSION_NOT_FOUND');
    memory!.pendingPermissions.delete(input.requestId);
    this.emit(input.id, {
      type: 'permission.resolved',
      requestId: input.requestId,
      decision: input.decision,
    });
    entry.resolve(input.decision);
    return { resolved: true };
  }

  subscribe(sessionId: string, listener: (event: AcpStreamEvent) => void): () => void {
    const row = this.requireSessionRow(sessionId);
    const memory = this.getMemory(sessionId, row.chat_id, row.harness);
    memory.subscribers.add(listener);
    listener({ type: 'snapshot', detail: this.buildSessionDetail(row, memory) });
    return () => {
      memory.subscribers.delete(listener);
    };
  }

  close(): Promise<void> {
    return (this.closePromise ??= this.finishClose());
  }

  private async finishClose(): Promise<void> {
    this.closeController.abort();
    this.failRunningTurns('서버가 종료되어 도우미 요청이 중단됐어요.');
    for (const memory of this.sessions.values()) memory.liveTurn?.controller?.abort();
    await Promise.allSettled([
      this.quotaPromise,
      this.modelsPromise,
      this.startPromise,
      this.shutdownProcess('idle'),
      ...this.nativeTurns,
    ]);
  }
}
