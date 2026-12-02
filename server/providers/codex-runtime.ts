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
  CODEX_HELPER_CONFIG,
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
  private limitsAt = 0;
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

  private async launch(): Promise<{ command: string; args: string[] }> {
    if (this.closed) contractError('CODEX_CLOSED');
    if (!this.options.enabled) contractError('CODEX_DISABLED');
    if (!this.installation)
      this.installation = (async () => {
        const command = this.options.launch?.command ?? codexExecutable(this.options.executable);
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
          contractError('CODEX_VERSION_UNSUPPORTED');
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
    if (this.managerStart) return this.managerStart;
    if (this.manager) return this.manager;
    return (this.managerStart ??= (async () => {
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
      error: null,
      login: null,
      planType: null,
      limits: [],
      credits: null,
    };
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
        error: account.type === 'apikey' ? 'CODEX_SUBSCRIPTION_REQUIRED' : this.loginError,
        login: this.loginValue ? { ...this.loginValue } : null,
        planType: account.plan,
        limits: account.type === 'chatgpt' ? structuredClone(this.limitValue) : [],
        credits: account.type === 'chatgpt' ? structuredClone(this.creditValue) : null,
      };
    } catch (caught) {
      return { ...base, error: safeCodexError(caught) };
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

  async catalog(): Promise<Connection['catalog']> {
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
        const row = raw as { model: string; displayName: string; hidden?: boolean };
        if (row.hidden || ids.has(row.model)) continue;
        ids.add(row.model);
        models.push({
          id: row.model,
          name: row.displayName,
          capabilities: { tools: null, structuredOutput: null },
          priceRevision: null,
        });
      }
      if (response.nextCursor === null || response.nextCursor === undefined) return models;
      if (!boundedString(response.nextCursor, 2000) || response.nextCursor === cursor)
        contractError('CODEX_INVALID_CATALOG');
      cursor = response.nextCursor as string;
    }
    return contractError('CODEX_INVALID_CATALOG');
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
      const { descriptor, dynamicTools, toolNames } = prepareCodexNative(request);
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
        config:
          (request.role ?? 'helper') === 'helper' ? CODEX_HELPER_CONFIG : CODEX_RUNTIME_CONFIG,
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
    this.sessionPruneTimer = setInterval(
      () => {
        void this.pruneStaleSessions();
      },
      24 * 60 * 60 * 1000
    );
    this.sessionPruneTimer.unref?.();
  }

  async pruneStaleSessions(
    maxAgeMs = 7 * 24 * 60 * 60 * 1000,
    artifactMaxAgeMs = 24 * 60 * 60 * 1000,
    options: { allowWhileOccupied?: boolean } = {}
  ): Promise<void> {
    if (!options.allowWhileOccupied && this.occupied > 0) return;
    const now = Date.now();
    const visit = async (dir: string, cutoff: number, removeIfEmpty: boolean): Promise<void> => {
      let entries: Dirent[];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const target = join(dir, entry.name);
        if (entry.isDirectory()) {
          await visit(target, cutoff, true);
        } else if (entry.isFile()) {
          try {
            const info = await stat(target);
            if (info.mtimeMs < cutoff) await rm(target, { force: true });
          } catch {}
        }
      }
      if (removeIfEmpty) {
        try {
          await rmdir(dir);
        } catch {}
      }
    };
    const sessionCutoff = now - maxAgeMs;
    for (const subdir of ['sessions', 'log']) {
      await visit(join(this.home, subdir), sessionCutoff, false);
    }
    const artifactCutoff = now - artifactMaxAgeMs;
    for (const subdir of ['generated_images', '.tmp']) {
      await visit(join(this.home, subdir), artifactCutoff, false);
    }
    if (this.work) {
      await visit(this.work, artifactCutoff, false);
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
    await Promise.allSettled([this.installation, this.managerStart]);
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
