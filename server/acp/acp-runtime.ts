import { randomUUID } from 'node:crypto';
import type {
  AcpConnectionState,
  AcpEditorPayload,
  AcpGeneratedImage,
  AcpImageAttachment,
  AcpMessage,
  AcpScope,
  AcpSelectionPayload,
  AcpSession,
  AcpSessionDetail,
  AcpSessionSummary,
  AcpStatus,
  AcpStreamEvent,
  AcpTurnContext,
} from '../../core/acp.js';
import { AppError } from '../app-errors.js';
import type { Store } from '../store.js';
import {
  buildAcpEnvironment,
  buildAcpSpawnArgs,
  cleanupSessionBrainDir,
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
import { AcpLoginCoordinator } from './acp-login.js';
import { AcpProbeManager } from './acp-probes.js';
import {
  AcpProcess,
  AcpRpcError,
  isAcpAuthError,
  resolveAcpExecutable,
  type AcpInitializeResult,
} from './acp-process.js';
import {
  buildAcpContextHeader,
  buildAcpMcpServers,
  buildAcpSessionDetail,
  buildAcpSessionMeta,
  buildAcpSystemPromptAppend,
  listAcpSessionSummaries,
  readAcpCustomInstructions,
  readAcpSessionRow,
  requireAcpSessionRow,
  saveAcpCustomInstructions,
  type AcpRuntimeOptions,
  type LiveTurnState,
  type SessionMemory,
  type SessionRow,
} from './acp-runtime-helpers.js';
import {
  applyAcpSessionConfig,
  createAcpSession,
  ensureAcpSessionActive,
  readAcpSessionDetail,
  updateAcpSession,
  type AcpSessionLifecycleHost,
} from './acp-session-lifecycle.js';
import {
  authorizeAcpToolCall,
  failAcpRunningTurns,
  handleAcpSessionUpdate,
  type AcpTurnEventHost,
} from './acp-turn-handler.js';
import { extractAgyAccountTier } from './agy-models.js';
import { resolveOptionId, type AcpPermissionWireParams } from './permission-gate.js';

export { UIMORI_ACP_SYSTEM_PROMPT, type AcpRuntimeOptions } from './acp-runtime-helpers.js';

const DEFAULT_MAX_IDLE_REMOTE_SESSIONS = 4;

export class AcpRuntime {
  readonly store: Store;
  readonly paths: AcpPaths;
  private readonly defaultExecutable: string;
  private readonly resolveExecutableFn?: () => string;
  private readonly customArgs?: string[];
  private readonly idleShutdownMs: number;
  private readonly maxIdleRemoteSessions: number;
  private readonly getInternalMcpUrl: () => string | null;
  private readonly internalMcpToken: string;
  private readonly onSessionsChanged?: () => void;
  private readonly closeController = new AbortController();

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
  private accountTier: string | null = null;
  private supportsSessionClose = false;
  private lastError: string | null = null;
  private pendingExecutableRefresh = false;
  private closePromise: Promise<void> | null = null;
  private readonly loginCoordinator = new AcpLoginCoordinator();
  private readonly probes: AcpProbeManager;
  private readonly turnEventHost: AcpTurnEventHost;
  private readonly sessionHost: AcpSessionLifecycleHost;

  private get closed() {
    return this.closeController.signal.aborted;
  }

  constructor(store: Store, options: AcpRuntimeOptions) {
    this.store = store;
    this.defaultExecutable = options.executable?.trim() || 'agy';
    this.resolveExecutableFn = options.resolveExecutable;
    this.customArgs = options.args;
    this.idleShutdownMs = options.idleShutdownMs ?? DEFAULT_ACP_IDLE_SHUTDOWN_MS;
    this.maxIdleRemoteSessions = options.maxIdleRemoteSessions ?? DEFAULT_MAX_IDLE_REMOTE_SESSIONS;
    this.getInternalMcpUrl = options.getInternalMcpUrl;
    this.internalMcpToken = options.internalMcpToken;
    this.onSessionsChanged = options.onSessionsChanged;
    this.paths = resolveAcpPaths(store.path, {
      homeDir: options.homeDir,
      workDir: options.workDir,
    });
    this.probes = new AcpProbeManager({
      store,
      paths: this.paths,
      signal: this.closeController.signal,
      customArgs: options.args,
      testMode: options.testMode === true,
      quotaProbeFn: options.quotaProbe,
      modelsProbeFn: options.modelsProbe,
      processPerSessionProbeFn: options.processPerSessionProbe,
      currentExecutable: () => this.currentExecutable(),
      isProcAlive: () => Boolean(this.proc?.alive),
      getState: () => this.connectionState,
      setState: (next) => {
        this.state = next;
      },
    });
    this.turnEventHost = {
      store,
      paths: this.paths,
      sessions: this.sessions,
      replaying: this.replaying,
      getMemory: (sessionId) => this.getMemory(sessionId),
      getConfigOptions: () => this.probes.configOptions,
      updateConfigOptions: (merged) => this.probes.setConfigOptions(merged),
      emit: (sessionId, event) => this.emit(sessionId, event),
    };
    this.sessionHost = {
      store,
      paths: this.paths,
      sessions: this.sessions,
      activeSessionIds: this.activeSessionIds,
      bridgeSessions: this.bridgeSessions,
      replaying: this.replaying,
      replayPromises: this.replayPromises,
      resumePromises: this.resumePromises,
      currentExecutable: () => this.currentExecutable(),
      getProc: () => this.proc,
      getState: () => this.state,
      setState: (next) => {
        this.state = next;
      },
      setLastError: (message) => {
        this.lastError = message;
      },
      setAccountTier: (tier) => {
        this.accountTier = tier;
      },
      getConfigOptions: () => this.probes.configOptions,
      updateConfigOptions: (merged) => this.probes.setConfigOptions(merged),
      getMemory: (sessionId, chatId) => this.getMemory(sessionId, chatId),
      buildMcpServers: (bridgeId) =>
        buildAcpMcpServers(this.getInternalMcpUrl(), this.internalMcpToken, bridgeId),
      buildSessionMeta: (mcpServers) =>
        buildAcpSessionMeta(mcpServers, buildAcpSystemPromptAppend(this.store)),
      registerBridgeForSession: (bridgeId, sessionId) =>
        this.registerBridgeForSession(bridgeId, sessionId),
      unregisterBridge: (bridgeId) => this.unregisterBridge(bridgeId),
      ensureProcess: () => this.ensureProcess(),
      markSessionActive: (proc, id, memory) => this.markSessionActive(proc, id, memory),
      touchActiveSession: (id) => this.touchActiveSession(id),
      forgetSession: (id) => this.forgetSession(id),
      emit: (sessionId, event) => this.emit(sessionId, event),
      notifySessionsChanged: () => this.onSessionsChanged?.(),
      maybeFlushPendingExecutableRefresh: () => this.maybeFlushPendingExecutableRefresh(),
      scheduleIdleShutdown: () => this.scheduleIdleShutdown(),
    };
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
    this.probes.reset();
    if (this.hasActiveAgyTurns()) {
      this.pendingExecutableRefresh = true;
      return 'pending-restart';
    }
    this.pendingExecutableRefresh = false;
    await this.shutdownProcess('idle');
    this.warmUp();
    return 'applied';
  }

  warmUp(): void {
    if (this.closed) return;
    const resolved = resolveAcpExecutable(this.currentExecutable());
    if (!resolved.found && !this.proc?.alive) {
      this.state = 'missing';
      return;
    }
    if (this.state === 'missing' && resolved.found) {
      this.state = 'idle';
    }
    if (this.state === 'idle') {
      void this.probes.probeVersionIfNeeded({ notify: true });
    }
    void this.probes.probeModelsIfNeeded({ notify: true });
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
    const row = readAcpSessionRow(this.store, sessionId);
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
      if (!entry[1].liveTurn) continue;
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

  private getMemory(sessionId: string, chatId?: string | null): SessionMemory {
    let memory = this.sessions.get(sessionId);
    if (!memory) {
      memory = {
        chatId: chatId ?? null,
        messages: [],
        historyState: 'unloaded',
        needsConfig: false,
        configuring: false,
        usage: null,
        configOptions: [...this.probes.configOptions],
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
    // Only the selected conversation receives its ACP events. Other tabs need a
    // list refresh only when the first approval opens or the last one closes.
    if (
      (event.type === 'permission.requested' && memory.pendingPermissions.size === 1) ||
      (event.type === 'permission.resolved' && memory.pendingPermissions.size === 0)
    ) {
      this.onSessionsChanged?.();
    }
    for (const listener of memory.subscribers) {
      try {
        listener(event);
      } catch {
        // ignore subscriber errors
      }
    }
  }

  private closeRemoteSession(sessionId: string): void {
    if (!this.proc?.alive || !this.supportsSessionClose) return;
    void this.proc.request('session/close', { sessionId }, 5_000).catch(() => {});
  }

  private touchActiveSession(id: string): void {
    this.activeSessionIds.delete(id);
    this.activeSessionIds.add(id);
    this.evictIdleRemoteSessions(id);
  }

  private evictIdleRemoteSessions(keepId: string): void {
    if (!this.supportsSessionClose || this.maxIdleRemoteSessions <= 0) return;
    if (this.activeSessionIds.size <= this.maxIdleRemoteSessions) return;
    for (const candidateId of [...this.activeSessionIds]) {
      if (this.activeSessionIds.size <= this.maxIdleRemoteSessions) break;
      if (candidateId === keepId) continue;
      if (this.replaying.has(candidateId) || this.resumePromises.has(candidateId)) continue;
      const memory = this.sessions.get(candidateId);
      if (
        memory &&
        (memory.liveTurn ||
          memory.startingTurn ||
          memory.configuring ||
          memory.pendingPermissions.size > 0)
      ) {
        continue;
      }
      this.activeSessionIds.delete(candidateId);
      if (memory) this.unregisterSessionBridges(memory);
      this.closeRemoteSession(candidateId);
    }
  }

  private markSessionActive(proc: AcpProcess, id: string, memory: SessionMemory): void {
    if (proc !== this.proc || !proc.alive) throw new AppError(503, 'ACP_UNAVAILABLE');
    if (this.sessions.get(id) !== memory) {
      if (!this.sessions.has(id)) this.closeRemoteSession(id);
      throw new AppError(404, 'ACP_SESSION_NOT_FOUND');
    }
    this.touchActiveSession(id);
    // Loading or resuming a session can reset its model. Verify the saved choice
    // before the next prompt, without preventing the user from picking a new one.
    memory.needsConfig = true;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  activeTurnCount(): number {
    let count = 0;
    for (const memory of this.sessions.values()) {
      if (memory.liveTurn) count++;
    }
    return count;
  }

  private hasActiveAgyTurns({ ignoreCancelled = false } = {}): boolean {
    for (const memory of this.sessions.values()) {
      const turn = memory.startingTurn ?? memory.liveTurn;
      if (
        (turn && (!ignoreCancelled || !turn.cancelled)) ||
        memory.configuring ||
        memory.pendingPermissions.size > 0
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

  private get connectionState(): AcpConnectionState {
    // The CLI can keep serving RPCs after a session reports that login is required.
    return this.proc?.alive && this.state !== 'login_required' ? 'running' : this.state;
  }

  async status(options?: {
    includeQuota?: boolean;
    wait?: boolean;
    forceQuota?: boolean;
  }): Promise<AcpStatus> {
    const executable = this.currentExecutable();
    const resolved = resolveAcpExecutable(executable);
    if (!resolved.found && !this.proc?.alive) {
      this.state = 'missing';
    } else if (this.state === 'missing' && resolved.found) {
      this.state = 'idle';
    }
    const force = options?.forceQuota === true;
    const wait = options?.wait === true || force;
    const includeQuota = options?.includeQuota === true || force;
    if (wait) {
      if (this.state === 'idle') {
        await this.probes.probeVersionIfNeeded();
      }
      await Promise.all([
        includeQuota ? this.probes.probeQuotaIfNeeded({ force }) : Promise.resolve(),
        this.probes.probeModelsIfNeeded({ force }),
      ]);
    } else {
      if (this.state === 'idle') {
        void this.probes.probeVersionIfNeeded({ notify: true });
      }
      void this.probes.probeModelsIfNeeded({ notify: true });
      if (includeQuota) {
        void this.probes.probeQuotaIfNeeded({ notify: true });
      }
    }
    const effectiveState = this.connectionState;
    const agyReady = effectiveState === 'idle' || effectiveState === 'running';
    if (!agyReady && !this.proc?.alive) {
      this.probes.clearConfigOptions();
    }
    return {
      state: effectiveState,
      executable,
      version: this.probes.version,
      accountTier: this.accountTier,
      idleShutdownMs: this.idleShutdownMs,
      activeSessions: this.activeSessionIds.size,
      configOptions: agyReady ? this.probes.configOptions : [],
      loginCommand: formatAcpLoginCommand(this.paths, executable),
      customInstructions: this.readCustomInstructions(),
      quota: agyReady ? this.probes.quota : null,
      ...(agyReady && this.probes.hasPendingModels ? { modelsPending: true } : {}),
      ...(agyReady && includeQuota && this.probes.hasPendingQuota ? { quotaPending: true } : {}),
      error: this.lastError,
    };
  }

  async refreshQuota(): Promise<AcpStatus> {
    this.probes.invalidateQuota();
    return this.status({ forceQuota: true, includeQuota: true, wait: true });
  }

  readCustomInstructions(): string {
    return readAcpCustomInstructions(this.store);
  }

  saveCustomInstructions(instructions: string): { instructions: string } {
    return saveAcpCustomInstructions(this.store, instructions);
  }

  async reconnect(): Promise<AcpStatus> {
    // If the executable stopped responding to cancel, reconnect is the recovery path.
    if (this.hasActiveAgyTurns({ ignoreCancelled: true })) {
      throw new AppError(409, 'ACP_RECONNECT_BUSY');
    }
    this.lastError = null;
    this.probes.reset();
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
    return this.status({ forceQuota: true, includeQuota: true, wait: true });
  }

  startLogin(): Promise<{ authUrl: string }> {
    if (this.closed) throw new AppError(503, 'ACP_UNAVAILABLE');
    return this.loginCoordinator.start(this.currentExecutable(), this.paths);
  }

  completeLogin(code: string): Promise<{ ok: boolean; error: string | null; status: AcpStatus }> {
    if (this.closed) throw new AppError(503, 'ACP_UNAVAILABLE');
    return this.loginCoordinator.complete(code, {
      reconnect: () => this.reconnect(),
      status: () => this.status({ includeQuota: true }),
    });
  }

  cancelLogin(): { cancelled: boolean } {
    return this.loginCoordinator.cancel();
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
      const processPerSession = this.customArgs
        ? false
        : await this.probes.probeProcessPerSessionIfNeeded();
      if (this.closed) throw new AppError(503, 'ACP_UNAVAILABLE');
      const args = this.customArgs ?? buildAcpSpawnArgs(this.paths, { processPerSession });
      const proc = new AcpProcess({
        executable,
        args,
        cwd: this.paths.workDir,
        env,
        onNotification: (method, params) => {
          if (method === 'session/update') handleAcpSessionUpdate(this.turnEventHost, params);
        },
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
        if (init.agentInfo?.version) this.probes.version = init.agentInfo.version;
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
    const changed = failAcpRunningTurns(
      this.sessions,
      (sessionId, event) => this.emit(sessionId, event),
      errorMessage
    );
    if (changed && !this.closed) this.onSessionsChanged?.();
  }

  private async handleIncomingRequest(
    method: string,
    params: Record<string, unknown>
  ): Promise<unknown> {
    if (method !== 'session/request_permission') {
      throw new AcpRpcError(-32601, `Unsupported client method: ${method}`);
    }
    const wire = params as AcpPermissionWireParams;
    const chosen = this.sessions.has(wire.sessionId ?? '')
      ? await authorizeAcpToolCall(this.turnEventHost, wire)
      : 'deny';
    return { outcome: { outcome: 'selected', optionId: resolveOptionId(wire.options, chosen) } };
  }

  listSessions(
    input: { kind: 'library' | 'all' } | { kind: 'chat'; chatId: string }
  ): AcpSessionSummary[] {
    return listAcpSessionSummaries(this.store, this.sessions, input);
  }

  createSession(input: {
    scope: AcpScope;
    title?: string;
    modelId?: string;
    thoughtLevel?: string;
  }): Promise<AcpSession> {
    return createAcpSession(this.sessionHost, input);
  }

  readSession(id: string): Promise<AcpSessionDetail> {
    return readAcpSessionDetail(this.sessionHost, id);
  }

  updateSession(input: {
    id: string;
    title?: string;
    modelId?: string;
    thoughtLevel?: string;
  }): Promise<AcpSession> {
    return updateAcpSession(this.sessionHost, input);
  }

  private forgetSession(id: string): void {
    const memory = this.sessions.get(id);
    if (memory) {
      for (const pending of memory.pendingPermissions.values()) {
        pending.resolve('deny');
      }
      memory.pendingPermissions.clear();
      if (memory.liveTurn && this.proc?.alive) {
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
    requireAcpSessionRow(this.store, id);
    this.forgetSession(id);
    this.store.db.prepare('DELETE FROM acp_sessions WHERE id=?').run(id);
    cleanupSessionStagedImages(this.paths, id);
    cleanupSessionBrainDir(this.paths, id);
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
      cleanupSessionBrainDir(this.paths, sessionId);
    }
    this.onSessionsChanged?.();
    this.maybeFlushPendingExecutableRefresh();
    this.scheduleIdleShutdown();
  }

  async sendMessage(input: {
    id: string;
    text: string;
    images?: AcpImageAttachment[];
    editor?: AcpEditorPayload;
    selection?: AcpSelectionPayload;
  }): Promise<{ accepted: true; message: AcpMessage }> {
    const row = requireAcpSessionRow(this.store, input.id);
    const memory = this.getMemory(row.id, row.chat_id);
    if (memory.startingTurn || memory.liveTurn || memory.configuring) {
      throw new AppError(409, 'ACP_TURN_BUSY');
    }
    const trimmed = input.text.trim();
    if (!trimmed && (!input.images || input.images.length === 0)) {
      throw new AppError(400, 'INVALID_REQUEST');
    }

    if (this.closed) throw new AppError(503, 'ACP_UNAVAILABLE');
    let proc: AcpProcess;
    memory.startingTurn = { cancelled: false };
    try {
      proc = await ensureAcpSessionActive(this.sessionHost, row);
      if (memory.needsConfig && !memory.startingTurn.cancelled) {
        await applyAcpSessionConfig(
          this.sessionHost,
          proc,
          row.id,
          row.model_id,
          row.thought_level
        );
      }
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
    this.touchActiveSession(row.id);
    this.clearIdleTimer();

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
    const contextHeader = buildAcpContextHeader(this.store, row, input.selection, input.editor);
    const text = `${contextHeader}${trimmed || '첨부한 이미지를 확인해 주세요.'}`;
    const images = input.images ?? [];
    memory.messages.push(userMessage);
    const turn: LiveTurnState = {
      assistantMessage,
      editor: input.editor?.source === 'unsaved' ? input.editor : undefined,
      selection: input.selection,
    };
    memory.liveTurn = turn;

    this.emit(row.id, { type: 'turn.started', message: userMessage });
    const prompt = proc.request<{ stopReason?: string }>(
      'session/prompt',
      {
        sessionId: row.id,
        prompt: [
          { type: 'text', text },
          ...images.map(({ mimeType, data }) => ({ type: 'image', mimeType, data })),
        ],
      },
      0
    );

    void prompt
      .then((result) => {
        if (memory.liveTurn !== turn) return;
        const stopReason = typeof result?.stopReason === 'string' ? result.stopReason : 'end_turn';
        const existing = assistantMessage.generatedImages ?? [];
        const discovered = collectUnattachedSessionBrainImages(
          this.paths,
          row.id,
          assistantMessage.text,
          new Set(existing.map((item) => item.url))
        );
        if (discovered.length) assistantMessage.generatedImages = [...existing, ...discovered];
        this.finishTurn(row, memory, { ...assistantMessage, stopReason });
      })
      .catch((error: unknown) => {
        if (memory.liveTurn !== turn) return;
        const rawMessage = error instanceof Error ? error.message : String(error);
        let message = rawMessage;
        if (isAcpAuthError(rawMessage)) {
          this.state = 'login_required';
          this.lastError = rawMessage;
          message =
            'Antigravity ACP 로그인이 필요해요. 설정의 에이전트와 구독에서 로그인 안내를 확인해 주세요.';
        }
        this.finishTurn(row, memory, { ...assistantMessage, error: message });
      });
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
      this.store.db
        .prepare('UPDATE acp_sessions SET updated_at=? WHERE id=?')
        .run(new Date().toISOString(), row.id);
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
    this.maybeFlushPendingExecutableRefresh();
    this.scheduleIdleShutdown();
  }

  cancelTurn(id: string): { cancelled: boolean } {
    requireAcpSessionRow(this.store, id);
    const memory = this.sessions.get(id);
    if (memory?.startingTurn) {
      memory.startingTurn.cancelled = true;
      return { cancelled: true };
    }
    if (!memory?.liveTurn) return { cancelled: false };
    memory.liveTurn.cancelled = true;
    for (const [requestId, pending] of memory.pendingPermissions) {
      memory.pendingPermissions.delete(requestId);
      pending.resolve('deny');
      this.emit(id, { type: 'permission.resolved', requestId, decision: 'deny' });
    }
    if (this.proc?.alive) this.proc.notify('session/cancel', { sessionId: id });
    return { cancelled: true };
  }

  respondPermission(input: { id: string; requestId: string; decision: 'allow' | 'deny' }): {
    resolved: true;
  } {
    requireAcpSessionRow(this.store, input.id);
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
    const row = requireAcpSessionRow(this.store, sessionId);
    const memory = this.getMemory(sessionId, row.chat_id);
    memory.subscribers.add(listener);
    listener({
      type: 'snapshot',
      detail: buildAcpSessionDetail(row, memory, this.probes.configOptions),
    });
    return () => {
      memory.subscribers.delete(listener);
    };
  }

  close(): Promise<void> {
    return (this.closePromise ??= this.finishClose());
  }

  private async finishClose(): Promise<void> {
    this.closeController.abort();
    this.loginCoordinator.close();
    this.failRunningTurns('서버가 종료되어 도우미 요청이 중단됐어요.');
    await Promise.allSettled([
      ...this.probes.pendingPromises(),
      this.startPromise,
      this.shutdownProcess('idle'),
    ]);
  }
}
