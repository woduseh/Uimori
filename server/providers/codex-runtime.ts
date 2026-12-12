import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { type Dirent, existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { readdir, rm, rmdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { CodexRuntimeStatus } from '#contracts';
import {
  buildCodexDescriptor,
  buildCodexTurn,
  decodeCodexOutput,
  prepareCodexNative,
} from '../../core/codex-protocol.js';
import { assertContextBudget } from '../../core/context-budget.js';
import { PROTOCOL_OPTION_VALUES } from '../../core/model-capabilities.js';
import {
  type ProviderWebSearch,
  webSearchAllowed,
  webSearchSources,
} from '../../core/helper-web-search.js';
import type { Connection } from '../../core/product.js';
import { PROVIDER_REQUEST_MAX_BYTES, requestImages } from '../../core/provider-images.js';
import { requestFiles } from '../../core/provider-file-reference.js';
import {
  type ProviderConnection,
  ProviderContractError,
  type ProviderRequest,
  type ProviderResult,
  type ProviderUsage,
} from '../../core/transport.js';
import { buildImageTurnPlan, collectGeneratedImages } from './codex-image.js';
import { CodexProcess } from './codex-process.js';
import {
  assertCodexConnection,
  boundedString,
  CODEX_ARTIFACT_DIR_MAX_BYTES,
  CODEX_ARTIFACT_MAX_AGE_MS,
  CODEX_CACHE_MAX_BYTES,
  CODEX_HELPER_CONFIG,
  CODEX_ILLUSTRATION_CONFIG,
  CODEX_ILLUSTRATION_TEXT_CONFIG,
  CODEX_LOG_SQLITE_MAX_BYTES,
  CODEX_PRUNE_INTERVAL_MS,
  CODEX_RUNTIME_CONFIG,
  CODEX_SESSION_DIR_MAX_BYTES,
  CODEX_SESSION_MAX_AGE_MS,
  type CodexAgentExecutionOptions,
  type CodexAgentRequest,
  type CodexExecutionOptions,
  type CodexImageRequest,
  type CodexImageResult,
  type CodexRuntimeOptions,
  type CodexRuntimeService,
  type CodexSession,
  type CodexToolOutcome,
  codexEnvironment,
  codexExecutable,
  codexFailure,
  contractError,
  emptyCodexUsage,
  isRecord,
  parseCredits,
  parseRateLimits,
  type SessionState,
  Slots,
  safeCodexError,
  TEXT_ITEMS,
  type TurnPlan,
} from './codex-runtime-primitives.js';
import { type CodexTurnHost, executeCodexTurn } from './codex-turn.js';

export {
  CODEX_ILLUSTRATION_CONFIG,
  CODEX_ILLUSTRATION_TEXT_CONFIG,
  CODEX_RUNTIME_CONFIG,
  type CodexAgentExecutionOptions,
  type CodexAgentRequest,
  type CodexExecutionOptions,
  type CodexImageRequest,
  type CodexImageResult,
  type CodexRuntimeOptions,
  type CodexRuntimeService,
  type CodexSession,
  type CodexToolOutcome,
  codexEnvironment,
  codexExecutable,
};

const runFile = promisify(execFile);

export class CodexRuntime implements CodexRuntimeService {
  private readonly home: string;
  private work?: string;
  private manager?: CodexProcess;
  private managerStart?: Promise<CodexProcess>;
  private managerStarting = false;
  private installation?: Promise<{ command: string; args: string[] }>;
  private active = new Set<CodexProcess>();
  private readonly textSlots: Slots;
  private readonly childTextSlots = new Slots(1, 32);
  private readonly hostToolContext = new AsyncLocalStorage<{ active: boolean }>();
  private readonly imageSlots = new Slots(1, 8);
  private closed = false;
  private closing?: Promise<void>;
  private revision = 0;
  private loginValue: CodexRuntimeStatus['login'] = null;
  private loginError: string | null = null;
  private authAction?: Promise<CodexRuntimeStatus>;
  private limitValue: CodexRuntimeStatus['limits'] = [];
  private creditValue: CodexRuntimeStatus['credits'] = null;
  private versionValue: string | null = null;
  private pendingExecutableRefresh = false;
  private limitsAt = 0;
  private controlBusy = 0;
  private pruneInFlight?: Promise<void>;
  private sessionPruneTimer?: ReturnType<typeof setInterval>;
  private readonly options: CodexRuntimeOptions;
  private readonly turnHost: CodexTurnHost;

  constructor(dbPath: string, options: CodexRuntimeOptions = {}) {
    this.options = options;
    this.home = `${resolve(dbPath)}.codex`;
    if (
      options.maxConcurrent !== undefined &&
      (!Number.isSafeInteger(options.maxConcurrent) ||
        options.maxConcurrent < 1 ||
        options.maxConcurrent > 8)
    )
      contractError('CODEX_INVALID_CONCURRENCY');
    this.textSlots = new Slots(options.maxConcurrent ?? 2, 32);
    this.turnHost = {
      getRevision: () => this.revision,
      isClosed: () => this.closed,
      hasAuthAction: () => Boolean(this.authAction),
      getWorkDir: () => this.work,
      hostToolContext: this.hostToolContext,
      activeProcesses: this.active,
      spawnProcess: (config, maxLineBytes, maxWriteBytes) =>
        this.process(config, maxLineBytes, maxWriteBytes),
      readAccount: (process, signal) => this.account(process, signal),
      closeSession: (session) => this.closeSession(session),
    };
    if (this.options.enabled !== false && existsSync(this.home)) {
      this.scheduleSessionPrune();
    }
  }

  createSession(connection: ProviderConnection): CodexSession {
    assertCodexConnection(connection);
    const pinned = { ...connection };
    const session: SessionState = { busy: false, closed: false, history: [] };
    return {
      execute: (request, options) => this.execute(pinned, request, options, session),
      executeAgent: (request, options) => this.executeAgent(pinned, request, options, session),
      generateImage: (request, options) => this.generateImage(pinned, request, options, session),
      close: () => this.closeSession(session),
    };
  }

  private async closeSession(session: SessionState): Promise<void> {
    session.closed = true;
    if (session.process) {
      await session.process.close();
      this.active.delete(session.process);
      session.process = undefined;
    }
    if (session.slots) {
      session.slots.release();
      session.slots = undefined;
    }
  }

  private get occupied(): number {
    return this.textSlots.occupied + this.childTextSlots.occupied + this.imageSlots.occupied;
  }

  private rejectWaiting(code: string): void {
    this.textSlots.rejectWaiting(code);
    this.childTextSlots.rejectWaiting(code);
    this.imageSlots.rejectWaiting(code);
  }

  async applyUpdatedExecutable(): Promise<'applied' | 'pending-restart'> {
    if (this.isIdleForLogSqliteReset) {
      await this.flushPendingExecutableRefresh();
      return 'applied';
    }
    this.pendingExecutableRefresh = true;
    return 'pending-restart';
  }

  private async flushPendingExecutableRefresh(): Promise<void> {
    this.pendingExecutableRefresh = false;
    this.installation = undefined;
    this.versionValue = null;
    this.limitsAt = 0;
    const idleManager = this.manager;
    this.manager = undefined;
    this.managerStart = undefined;
    if (idleManager) {
      await idleManager.close();
    }
  }

  private async launch(): Promise<{ command: string; args: string[] }> {
    if (this.closed) contractError('CODEX_CLOSED');
    if (!this.options.enabled) contractError('CODEX_DISABLED');
    if (this.pendingExecutableRefresh && this.isIdleForLogSqliteReset) {
      await this.flushPendingExecutableRefresh();
    }
    if (!this.installation)
      this.installation = (async () => {
        const command =
          this.options.launch?.command ??
          this.options.resolveExecutable?.() ??
          codexExecutable(this.options.executable);
        if (!command) contractError('CODEX_NOT_INSTALLED');
        const args = this.options.launch?.args ?? [];
        mkdirSync(this.home, { recursive: true, mode: 0o700 });
        this.work ??= mkdtempSync(join(tmpdir(), 'uimori-codex-'));
        const env = { ...codexEnvironment(this.home, this.work), ...this.options.launch?.env };
        let version: string;
        try {
          version = (
            await runFile(command!, [...args, '--version'], {
              env,
              cwd: this.work,
              windowsHide: true,
              timeout: 5000,
              maxBuffer: 4096,
            })
          ).stdout.trim();
        } catch {
          return contractError('CODEX_NOT_INSTALLED');
        }
        const match = /^codex-cli (\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version);
        if (!match || (Number(match[1]) === 0 && Number(match[2]) < 153))
          return contractError('CODEX_VERSION_UNSUPPORTED');
        this.versionValue = `${match[1]}.${match[2]}.${match[3]}`;
        this.scheduleSessionPrune();
        return { command: command!, args };
      })().catch((caught) => {
        this.installation = undefined;
        throw caught;
      });
    return this.installation;
  }

  private async process(
    config: Record<string, unknown> = CODEX_RUNTIME_CONFIG,
    maxLineBytes?: number,
    maxWriteBytes?: number
  ): Promise<CodexProcess> {
    const launch = await this.launch();
    if (this.closed) contractError('CODEX_CLOSED');
    const args = [
      ...launch.args,
      'app-server',
      '--listen',
      'stdio://',
      ...Object.entries(config).flatMap(([key, value]) => [
        '-c',
        `${key}=${JSON.stringify(value)}`,
      ]),
    ];
    return new CodexProcess({
      command: launch.command,
      args,
      cwd: this.work!,
      env: { ...codexEnvironment(this.home, this.work!), ...this.options.launch?.env },
      timeoutMs: 15_000,
      experimentalApi: true,
      ...(maxLineBytes ? { maxLineBytes } : {}),
      ...(maxWriteBytes ? { maxWriteBytes } : {}),
    });
  }

  private async control(): Promise<CodexProcess> {
    if (this.pendingExecutableRefresh && this.isIdleForLogSqliteReset) {
      await this.flushPendingExecutableRefresh();
    }
    if (this.managerStart) return this.managerStart;
    if (this.manager) return this.manager;
    this.managerStarting = true;
    return (this.managerStart ??= (async () => {
      try {
        const process = await this.process();
        if (this.closed) {
          await process.close();
          return contractError('CODEX_CLOSED');
        }
        process.onExit(() => {
          if (this.manager === process) {
            this.manager = undefined;
            this.managerStart = undefined;
            this.loginValue = null;
            this.revision++;
          }
        });
        process.onNotification((method, value) => {
          if (
            method === 'account/login/completed' &&
            isRecord(value) &&
            value.loginId === this.loginValue?.id
          ) {
            this.loginValue = null;
            this.loginError = value.success === true ? null : 'CODEX_LOGIN_FAILED';
            this.revision++;
            this.limitsAt = 0;
          }
        });
        this.manager = process;
        try {
          await process.start();
        } catch (caught) {
          await process.close();
          if (this.manager === process) this.manager = undefined;
          throw caught;
        }
        return process;
      } finally {
        this.managerStarting = false;
      }
    })().catch((caught) => {
      this.managerStart = undefined;
      throw caught;
    }));
  }

  private async account(
    process: CodexProcess,
    signal?: AbortSignal
  ): Promise<{ type: 'chatgpt' | 'apikey' | null; plan: string | null }> {
    const response = await process.request<unknown>(
      'account/read',
      { refreshToken: false },
      { signal }
    );
    if (!isRecord(response)) contractError('CODEX_INVALID_ACCOUNT');
    const account = (response as Record<string, unknown>).account;
    if (account === null) return { type: null, plan: null };
    if (!isRecord(account)) contractError('CODEX_INVALID_ACCOUNT');
    const row = account as Record<string, unknown>;
    return {
      type: row.type === 'chatgpt' ? 'chatgpt' : row.type === 'apiKey' ? 'apikey' : null,
      plan: boundedString(row.planType, 80) ? row.planType : null,
    };
  }

  async status(): Promise<CodexRuntimeStatus> {
    const base: CodexRuntimeStatus = {
      available: false,
      authenticated: false,
      authMode: null,
      version: this.versionValue,
      error: null,
      login: null,
      planType: null,
      limits: [],
      credits: null,
    };
    if (this.pendingExecutableRefresh && this.isIdleForLogSqliteReset) {
      await this.flushPendingExecutableRefresh();
    }
    this.controlBusy++;
    try {
      const process = await this.control();
      const account = await this.account(process);
      if (account.type === 'chatgpt' && Date.now() - this.limitsAt > 30_000) {
        try {
          const usage = await process.request('account/rateLimits/read', {});
          this.limitValue = parseRateLimits(usage);
          this.creditValue = parseCredits(usage);
          this.limitsAt = Date.now();
        } catch {
          this.limitValue = [];
          this.creditValue = null;
        }
      }
      return {
        available: true,
        authenticated: account.type === 'chatgpt',
        authMode: account.type,
        version: this.versionValue,
        error: account.type === 'apikey' ? 'CODEX_SUBSCRIPTION_REQUIRED' : this.loginError,
        login: this.loginValue ? { ...this.loginValue } : null,
        planType: account.plan,
        limits: account.type === 'chatgpt' ? structuredClone(this.limitValue) : [],
        credits: account.type === 'chatgpt' ? structuredClone(this.creditValue) : null,
      };
    } catch (caught) {
      return { ...base, version: this.versionValue, error: safeCodexError(caught) };
    } finally {
      this.controlBusy--;
    }
  }

  private auth(work: () => Promise<CodexRuntimeStatus>): Promise<CodexRuntimeStatus> {
    if (this.authAction) return Promise.reject(new ProviderContractError('CODEX_AUTH_BUSY'));
    const pending = work().finally(() => {
      if (this.authAction === pending) this.authAction = undefined;
    });
    this.authAction = pending;
    return pending;
  }

  login(): Promise<CodexRuntimeStatus> {
    return this.auth(async () => {
      if (this.occupied) contractError('CODEX_BUSY');
      const process = await this.control();
      if (this.loginValue) return this.status();
      const current = await this.account(process);
      if (current.type === 'chatgpt') return this.status();
      if (current.type === 'apikey') contractError('CODEX_SUBSCRIPTION_REQUIRED');
      this.revision++;
      this.loginError = null;
      const value = await process.request<unknown>('account/login/start', {
        type: 'chatgptDeviceCode',
      });
      if (
        !isRecord(value) ||
        value.type !== 'chatgptDeviceCode' ||
        !boundedString(value.loginId) ||
        !boundedString(value.userCode, 100) ||
        typeof value.verificationUrl !== 'string'
      )
        contractError('CODEX_INVALID_LOGIN');
      const item = value as { loginId: string; userCode: string; verificationUrl: string };
      const url = new URL(item.verificationUrl);
      if (
        url.origin !== 'https://auth.openai.com' ||
        url.pathname !== '/codex/device' ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        contractError('CODEX_INVALID_LOGIN');
      this.loginValue = { id: item.loginId, verificationUrl: url.href, userCode: item.userCode };
      return this.status();
    });
  }

  cancelLogin(): Promise<CodexRuntimeStatus> {
    return this.auth(async () => {
      const process = await this.control();
      if (this.loginValue)
        await process.request('account/login/cancel', { loginId: this.loginValue.id });
      this.loginValue = null;
      this.loginError = null;
      this.revision++;
      return this.status();
    });
  }

  logout(): Promise<CodexRuntimeStatus> {
    return this.auth(async () => {
      this.revision++;
      this.loginValue = null;
      this.limitValue = [];
      this.creditValue = null;
      this.limitsAt = 0;
      this.rejectWaiting('CODEX_AUTH_CHANGED');
      await Promise.allSettled([...this.active].map((process) => process.close()));
      const process = await this.control();
      await process.request('account/logout', {});
      this.loginError = null;
      return this.status();
    });
  }

  async catalog(options?: { forHelper?: boolean }): Promise<Connection['catalog']> {
    this.controlBusy++;
    try {
      const process = await this.control();
      const revision = this.revision;
      if ((await this.account(process)).type !== 'chatgpt') contractError('CODEX_LOGIN_REQUIRED');
      const models: Connection['catalog'] = [];
      const ids = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const value = await process.request<unknown>('model/list', {
          limit: 100,
          includeHidden: false,
          ...(cursor ? { cursor } : {}),
        });
        if (revision !== this.revision) contractError('CODEX_AUTH_CHANGED');
        if (!isRecord(value) || !Array.isArray(value.data) || value.data.length > 100)
          contractError('CODEX_INVALID_CATALOG');
        const response = value as { data: unknown[]; nextCursor?: unknown };
        for (const raw of response.data) {
          if (!isRecord(raw) || !boundedString(raw.model) || !boundedString(raw.displayName, 400))
            contractError('CODEX_INVALID_CATALOG');
          const row = raw as Record<string, unknown> & { model: string; displayName: string };
          if (row.hidden || ids.has(row.model)) continue;
          ids.add(row.model);
          const model: Connection['catalog'][number] = {
            id: row.model,
            name: row.displayName,
            capabilities: { tools: null, structuredOutput: null },
            priceRevision: null,
          };
          if (options?.forHelper && Array.isArray(row.supportedReasoningEfforts)) {
            const supported = row.supportedReasoningEfforts;
            const thinking = PROTOCOL_OPTION_VALUES.reasoningEffort.filter((effort) =>
              supported.some((item) => isRecord(item) && item.reasoningEffort === effort)
            );
            const preferred = thinking.findIndex((effort) => effort === row.defaultReasoningEffort);
            if (preferred > 0) thinking.unshift(...thinking.splice(preferred, 1));
            if (thinking.length) model.options = { thinking };
          }
          if (options?.forHelper && row.isDefault === true) models.unshift(model);
          else models.push(model);
        }
        if (response.nextCursor === null || response.nextCursor === undefined) return models;
        if (!boundedString(response.nextCursor, 2000) || response.nextCursor === cursor)
          contractError('CODEX_INVALID_CATALOG');
        cursor = response.nextCursor as string;
      }
      return contractError('CODEX_INVALID_CATALOG');
    } finally {
      this.controlBusy--;
    }
  }

  async execute(
    connection: ProviderConnection,
    request: ProviderRequest,
    options: CodexExecutionOptions,
    session?: SessionState
  ): Promise<ProviderResult> {
    if (options.signal.aborted) return codexFailure('CANCELLED');
    if (this.authAction || this.loginValue) return codexFailure('CODEX_BUSY');
    const searched: ProviderWebSearch = { performed: false, sources: [], queries: [] };
    let plan: TurnPlan;
    try {
      assertCodexConnection(connection);
      const built = buildCodexTurn(request);
      const descriptor = buildCodexDescriptor(request, built);
      assertContextBudget(descriptor, request.contextBudget);
      plan = {
        role: request.role,
        contextBudget: request.contextBudget,
        modelId: request.modelId,
        effort: request.generation?.reasoningEffort,
        baseInstructions: built.baseInstructions,
        developerInstructions: built.developerInstructions,
        input: built.input.map((part) =>
          isRecord(part) && part.type === 'text' ? { ...part, text_elements: [] } : part
        ),
        ...(requestImages(request).length || requestFiles(request).length
          ? { imagePrompt: request.prompt, maxWriteBytes: PROVIDER_REQUEST_MAX_BYTES + 1024 * 1024 }
          : {}),
        outputSchema: built.outputSchema,
        descriptor,
        stablePrefix: built.baseInstructions
          ? JSON.stringify([built.baseInstructions, built.developerInstructions])
          : built.developerInstructions,
        config:
          request.role === 'illustration'
            ? CODEX_ILLUSTRATION_TEXT_CONFIG
            : request.role === 'helper' || (request.webSearch === true && webSearchAllowed(request))
              ? CODEX_HELPER_CONFIG
              : CODEX_RUNTIME_CONFIG,
        allowedItems: TEXT_ITEMS,
        ...(request.webSearch
          ? {
              onItem: (item: Record<string, unknown>, method: string) => {
                if (method !== 'item/completed' || item.type !== 'webSearch') return;
                searched.performed = true;
                if (typeof item.query === 'string') searched.queries!.push(item.query);
                if (!isRecord(item.action)) return;
                const action = item.action;
                if (typeof action.query === 'string') searched.queries!.push(action.query);
                if (Array.isArray(action.queries))
                  searched.queries!.push(
                    ...action.queries.filter((query): query is string => typeof query === 'string')
                  );
                if (
                  ['openPage', 'findInPage'].includes(String(action.type)) &&
                  typeof action.url === 'string'
                )
                  searched.sources.push(...webSearchSources([{ url: action.url }]));
              },
            }
          : {}),
      };
    } catch (caught) {
      return codexFailure(options.signal.aborted ? 'CANCELLED' : safeCodexError(caught));
    }
    const slots = this.hostToolContext.getStore()?.active ? this.childTextSlots : this.textSlots;
    const outcome = await executeCodexTurn(
      this.turnHost,
      connection,
      plan,
      options,
      slots,
      session
    );
    if (!outcome.ok) return codexFailure(outcome.code, outcome.usage);
    const decoded = decodeCodexOutput(outcome.output, request);
    if (session && decoded.status === 'error') await this.closeSession(session);
    return {
      ...decoded,
      usage: outcome.usage,
      ...(request.webSearch ? { webSearch: searched } : {}),
    };
  }

  async executeAgent(
    connection: ProviderConnection,
    request: CodexAgentRequest,
    options: CodexAgentExecutionOptions,
    session?: SessionState
  ): Promise<ProviderResult> {
    if (options.signal.aborted) return codexFailure('CANCELLED');
    if (this.authAction || this.loginValue) return codexFailure('CODEX_BUSY');
    let plan: TurnPlan;
    try {
      assertCodexConnection(connection);
      if (!boundedString(request.modelId)) contractError('CODEX_INVALID_MODEL');
      const helperThread = options.helperThread;
      if (helperThread && (session || request.role !== 'helper'))
        contractError('CODEX_INVALID_THREAD');
      const { descriptor, dynamicTools, toolNames } = prepareCodexNative(request, !!helperThread);
      assertContextBudget(descriptor, request.contextBudget);
      plan = {
        role: request.role ?? 'helper',
        contextBudget: request.contextBudget,
        modelId: request.modelId,
        effort: request.reasoningEffort,
        baseInstructions: request.baseInstructions,
        developerInstructions: request.developerInstructions,
        input: request.input ?? [{ type: 'text', text: request.text, text_elements: [] }],
        ...(requestImages({ prompt: request.prompt }).length ||
        requestFiles({ prompt: request.prompt }).length
          ? { imagePrompt: request.prompt }
          : {}),
        ...(dynamicTools.length ||
        requestImages({ prompt: request.prompt }).length ||
        requestFiles({ prompt: request.prompt }).length
          ? { maxWriteBytes: PROVIDER_REQUEST_MAX_BYTES + 1024 * 1024 }
          : {}),
        descriptor,
        stablePrefix: JSON.stringify([
          request.baseInstructions ?? '',
          request.developerInstructions,
          dynamicTools,
        ]),
        config: helperThread
          ? { ...CODEX_HELPER_CONFIG, 'features.code_mode': false }
          : (request.role ?? 'helper') === 'helper'
            ? CODEX_HELPER_CONFIG
            : CODEX_RUNTIME_CONFIG,
        ...(helperThread
          ? { helperThread, maxLineBytes: PROVIDER_REQUEST_MAX_BYTES + 1024 * 1024 }
          : {}),
        allowedItems: [...TEXT_ITEMS, 'dynamicToolCall'],
        dynamicTools,
        toolNames,
        onToolCall: options.onToolCall,
        onCommentary: options.onCommentary,
        onSteerReady: options.onSteerReady,
      };
    } catch (caught) {
      return codexFailure(options.signal.aborted ? 'CANCELLED' : safeCodexError(caught));
    }
    const slots = this.hostToolContext.getStore()?.active ? this.childTextSlots : this.textSlots;
    const outcome = await executeCodexTurn(
      this.turnHost,
      connection,
      plan,
      options,
      slots,
      session
    );
    if (!outcome.ok) return codexFailure(outcome.code, outcome.usage);
    if (!outcome.output.trim()) {
      if (session) await this.closeSession(session);
      return codexFailure('CODEX_INVALID_OUTPUT', outcome.usage);
    }
    return {
      status: 'completed',
      text: outcome.output,
      toolCalls: [],
      refusal: null,
      error: null,
      usage: outcome.usage,
      opaqueState: null,
    };
  }

  async generateImage(
    connection: ProviderConnection,
    request: CodexImageRequest,
    options: CodexExecutionOptions,
    session?: SessionState
  ): Promise<CodexImageResult> {
    const result = (
      status: CodexImageResult['status'],
      usage: ProviderUsage,
      error: CodexImageResult['error'],
      partial: Partial<CodexImageResult> = {}
    ): CodexImageResult => ({
      status,
      images: [],
      revisedPrompt: null,
      text: '',
      ...partial,
      usage,
      error,
    });
    if (options.signal.aborted)
      return result('cancelled', emptyCodexUsage(), { code: 'CANCELLED' });
    if (this.authAction || this.loginValue)
      return result('error', emptyCodexUsage(), { code: 'CODEX_BUSY' });
    const generated: Record<string, unknown>[] = [];
    let plan: TurnPlan;
    try {
      plan = buildImageTurnPlan(connection, request, (item) => generated.push(item));
    } catch (caught) {
      return result('error', emptyCodexUsage(), {
        code: options.signal.aborted ? 'CANCELLED' : safeCodexError(caught),
      });
    }
    const outcome = await executeCodexTurn(
      this.turnHost,
      connection,
      plan,
      options,
      this.imageSlots,
      session
    );
    if (!outcome.ok)
      return result(outcome.code === 'CANCELLED' ? 'cancelled' : 'error', outcome.usage, {
        code: outcome.code,
      });
    const { images, revisedPrompt, usageLimit } = collectGeneratedImages(this.home, generated);
    if (!images.length) {
      if (session) await this.closeSession(session);
      return result(
        'error',
        outcome.usage,
        {
          code: usageLimit ? 'CODEX_IMAGE_USAGE_LIMIT' : 'CODEX_IMAGE_NOT_GENERATED',
          ...(usageLimit ? { usageLimit } : {}),
        },
        { revisedPrompt, text: outcome.output }
      );
    }
    return result('completed', outcome.usage, null, {
      images,
      revisedPrompt,
      text: outcome.output,
    });
  }

  private scheduleSessionPrune(): void {
    if (this.closed || this.sessionPruneTimer) return;
    void this.pruneStaleSessions();
    this.sessionPruneTimer = setInterval(() => {
      void this.pruneStaleSessions();
    }, CODEX_PRUNE_INTERVAL_MS);
    this.sessionPruneTimer.unref?.();
  }

  private get isIdleForPrune(): boolean {
    return (
      !this.closed &&
      this.occupied === 0 &&
      this.active.size === 0 &&
      !this.authAction &&
      !this.loginValue
    );
  }

  private get isIdleForLogSqliteReset(): boolean {
    return this.isIdleForPrune && this.controlBusy === 0 && !this.managerStarting;
  }

  async pruneStaleSessions(
    maxAgeMs = CODEX_SESSION_MAX_AGE_MS,
    artifactMaxAgeMs = CODEX_ARTIFACT_MAX_AGE_MS,
    options: {
      allowWhileOccupied?: boolean;
      maxCacheBytes?: number;
      maxLogSqliteBytes?: number;
      maxSessionBytes?: number;
      maxArtifactBytes?: number;
    } = {}
  ): Promise<void> {
    const previous = this.pruneInFlight;
    const run = (async () => {
      if (previous) await previous.catch(() => {});
      await this.runPruneStaleSessions(maxAgeMs, artifactMaxAgeMs, options);
    })();
    this.pruneInFlight = run;
    try {
      await run;
    } finally {
      if (this.pruneInFlight === run) this.pruneInFlight = undefined;
    }
  }

  private async runPruneStaleSessions(
    maxAgeMs: number,
    artifactMaxAgeMs: number,
    options: {
      allowWhileOccupied?: boolean;
      maxCacheBytes?: number;
      maxLogSqliteBytes?: number;
      maxSessionBytes?: number;
      maxArtifactBytes?: number;
    }
  ): Promise<void> {
    if (this.closed) return;
    if (!options.allowWhileOccupied && !this.isIdleForPrune) return;
    const now = Date.now();
    const pruneDirectories = async (
      dirs: string[],
      cutoff: number,
      maxBytes: number
    ): Promise<void> => {
      const retained: { target: string; size: number; mtimeMs: number }[] = [];
      const subdirs: string[] = [];
      const visit = async (dir: string, isRoot: boolean): Promise<void> => {
        let entries: Dirent[];
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          const target = join(dir, entry.name);
          if (entry.isDirectory()) {
            await visit(target, false);
          } else if (entry.isFile()) {
            const threadId =
              /^rollout-.*-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl$/u.exec(
                entry.name
              )?.[1];
            if (threadId && this.options.keepSession?.(threadId)) continue;
            try {
              const info = await stat(target);
              if (info.mtimeMs < cutoff) {
                await rm(target, { force: true });
              } else {
                retained.push({ target, size: info.size, mtimeMs: info.mtimeMs });
              }
            } catch {}
          }
        }
        if (!isRoot) subdirs.push(dir);
      };
      for (const dir of dirs) {
        await visit(dir, true);
      }
      if (maxBytes >= 0) {
        let total = retained.reduce((sum, item) => sum + item.size, 0);
        if (total > maxBytes) {
          retained.sort((a, b) => a.mtimeMs - b.mtimeMs || b.size - a.size);
          for (const item of retained) {
            if (total <= maxBytes) break;
            try {
              await rm(item.target, { force: true });
              total -= item.size;
            } catch {}
          }
        }
      }
      for (const subdir of subdirs) {
        try {
          await rmdir(subdir);
        } catch {}
      }
    };

    const sessionCutoff = now - maxAgeMs;
    const maxSessionBytes = options.maxSessionBytes ?? CODEX_SESSION_DIR_MAX_BYTES;
    await pruneDirectories(
      ['sessions', 'log'].map((subdir) => join(this.home, subdir)),
      sessionCutoff,
      maxSessionBytes
    );

    const artifactCutoff = now - artifactMaxAgeMs;
    const maxCacheBytes = options.maxCacheBytes ?? CODEX_CACHE_MAX_BYTES;
    await pruneDirectories([join(this.home, 'cache')], artifactCutoff, maxCacheBytes);

    const maxArtifactBytes = options.maxArtifactBytes ?? CODEX_ARTIFACT_DIR_MAX_BYTES;
    const artifactDirs = ['generated_images', '.tmp', 'tmp'].map((subdir) =>
      join(this.home, subdir)
    );
    if (this.work) artifactDirs.push(this.work);
    await pruneDirectories(artifactDirs, artifactCutoff, maxArtifactBytes);

    const maxLogSqliteBytes = options.maxLogSqliteBytes ?? CODEX_LOG_SQLITE_MAX_BYTES;
    await this.pruneOversizedLogSqlite(sessionCutoff, maxLogSqliteBytes);
  }

  private async pruneOversizedLogSqlite(
    sessionCutoff: number,
    maxLogSqliteBytes: number
  ): Promise<void> {
    if (!this.isIdleForLogSqliteReset) return;
    let entries: Dirent[];
    try {
      entries = await readdir(this.home, { withFileTypes: true });
    } catch {
      return;
    }
    const candidates: string[][] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !/^logs_\d+\.sqlite$/u.test(entry.name)) continue;
      const base = join(this.home, entry.name);
      const group = [base, `${base}-wal`, `${base}-shm`];
      let totalBytes = 0;
      let newestMtimeMs = 0;
      for (const filePath of group) {
        try {
          const info = await stat(filePath);
          if (!info.isFile()) continue;
          totalBytes += info.size;
          if (info.mtimeMs > newestMtimeMs) newestMtimeMs = info.mtimeMs;
        } catch {}
      }
      if (
        totalBytes > 0 &&
        ((maxLogSqliteBytes >= 0 && totalBytes > maxLogSqliteBytes) ||
          (newestMtimeMs > 0 && newestMtimeMs < sessionCutoff))
      ) {
        candidates.push(group);
      }
    }
    if (!candidates.length) return;
    if (this.manager) {
      if (!this.isIdleForLogSqliteReset) return;
      const idleManager = this.manager;
      this.manager = undefined;
      this.managerStart = undefined;
      await idleManager.close();
    }
    if (this.manager || !this.isIdleForLogSqliteReset) return;
    for (const group of candidates) {
      for (const filePath of group) {
        try {
          await rm(filePath, { force: true });
        } catch {}
      }
    }
  }

  close(): Promise<void> {
    return (this.closing ??= this.shutdown());
  }

  private async shutdown(): Promise<void> {
    this.closed = true;
    if (this.sessionPruneTimer) {
      clearInterval(this.sessionPruneTimer);
      this.sessionPruneTimer = undefined;
    }
    this.revision++;
    this.rejectWaiting('CODEX_CLOSED');
    await Promise.allSettled(
      [...this.active, ...(this.manager ? [this.manager] : [])].map((process) => process.close())
    );
    await Promise.allSettled([this.installation, this.managerStart, this.pruneInFlight]);
    this.manager = undefined;
    this.active.clear();
    if (
      this.work &&
      dirname(this.work) === resolve(tmpdir()) &&
      this.work.startsWith(join(resolve(tmpdir()), 'uimori-codex-'))
    )
      await rm(this.work, { recursive: true, force: true });
  }
}
