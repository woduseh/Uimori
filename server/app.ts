import { personalWorkspaceEndpoints } from '#contracts';
import { nonBlank, personalWorkspaceOperations } from '#contracts/operations';
import fastifyStatic from '@fastify/static';
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type RouteOptions,
} from 'fastify';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, relative, sep } from 'node:path';
import { z } from 'zod/v4';
import { PROVIDER_PROTOCOLS } from '../core/product.js';
import { agentPermissionRoutes } from './helper/agent-permissions.js';
import { agentRuntimeRoutes } from './helper/agent-runtime-routes.js';
import { asAppError, errorWire } from './app-errors.js';
import { APP_VERSION } from './app-version.js';
import { autoTranslationDefaultRoutes } from './execution/auto-translation-defaults.js';
import { BackupService, backupRoutes } from './db/backup-service.js';
import { pruneOrphanBackupTempFiles } from './db/database-backup.js';
import { chatEventResume, createChatEventStreams } from './chat/chat-event-stream.js';
import { chatGenerationDefaultRoutes } from './chat/chat-generation-defaults.js';
import { chatOptionRoutes } from './chat/chat-options.js';
import { ChatTitleService } from './chat/chat-title.js';
import { chatVariableRoutes } from './chat/chat-variable-routes.js';
import { codexContentWarningRoutes } from './providers/codex-content-warning.js';
import type { CodexRuntimeOptions, CodexRuntimeService } from './providers/codex-runtime.js';
import { contextRoutes } from './story/context-routes.js';
import { type Barrier, Controls, FAILURE_POINTS, type FailurePoint } from './controls.js';
import { checkEndpointOutputs, registerEndpoint, registerRawRoute } from './endpoint.js';
import { executionRoutes } from './execution/execution-routes.js';
import { pruneExpiredExecutionInputs } from './execution/execution-retention.js';
import { failureLabel } from '../core/failure-label.js';
import { reportUnexpectedFailure } from './unexpected-failure.js';
import { acpRoutes } from './acp/acp-routes.js';
import { AcpRuntime, type AcpRuntimeOptions } from './acp/acp-runtime.js';
import { internalMcpRoutes } from './acp/internal-mcp.js';
import { AgentCliUpdateService } from './agent-cli-updater.js';
import { fontRoutes } from './library/fonts.js';
import { helperWritingSnapshot } from './helper/helper-writing-snapshot.js';
import { cancelHelperTask } from './helper/helper-task-tools.js';
import { illustrationPresetRoutes } from './illustration/illustration-presets.js';
import { reconcileIllustrationJob } from './illustration/illustration-runner.js';
import { illustrationRoutes } from './illustration/illustration-routes.js';
import { cancelIllustration, illustrationJob } from './illustration/illustrations.js';
import { illustrationProfileExtractorRoutes } from './illustration/illustration-profile-extractor.js';
import { startImportStagingCleanup } from './library/import-staging-cleanup.js';
import { inputTranslationRoutes } from './execution/input-translation.js';
import { translationGuideGeneratorRoutes } from './execution/translation-guide-generator.js';
import { bulkReplaceRoutes } from './chat/bulk-replace.js';
import { episodeHandoverRoutes } from './chat/episode-handover.js';
import { jevProviderRoutes } from './execution/jev-provider.js';
import { createLiveHub, LIVE_FRAME_EVENTS, type LiveFrameEvent } from './live-events.js';
import { loreContextDefaultRoutes } from './story/lore-context-defaults.js';
import { maintenanceRoutes, maintenanceStatus } from './db/maintenance.js';
import { ManuscriptSearch, manuscriptSearchRoutes } from './chat/manuscript-search.js';
import { mcpRoutes } from './helper/mcp-routes.js';
import {
  ACP_INTERNAL_MCP_ROUTE,
  deniedBrowserRequest,
  mcpToken,
  networkPolicy,
} from './network-policy.js';
import { packageFeatureRoutes } from './library/package-features.js';
import { packageImageRoutes } from './illustration/package-images.js';
import { packageMediaRoutes } from './library/package-media.js';
import { createPackagePresentationRuntime } from './library/package-presentation-routes.js';
import { revalidatePrivateJson } from './private-etag.js';
import { productRoutes } from './library/product-routes.js';
import { promptWorkspaceRoutes } from './library/prompt-workspace.js';
import {
  connectionTestRoutes,
  createConnectionTestRunner,
} from './providers/provider-connection-test.js';
import { createProviderRuntime } from './providers/provider-runtime.js';
import { PushService, pushRoutes } from './push-service.js';
import type { PushSender } from './push-transport.js';
import { readerRoutes } from './chat/reader-routes.js';
import { readingStateRoutes } from './chat/reading-state.js';
import { requestFileRoutes } from './execution/request-files.js';
import { requestMetricsRoutes } from './request-metrics.js';
import { HttpError } from './request-validation.js';
import { resourceRoutes } from './library/resource-routes.js';
import { narrativeGraphRoutes } from './library/narrative-graph-routes.js';
import { NarrativeLedgerExtractorRunner } from './story/narrative-ledger-extractor-runner.js';
import { narrativeLedgerRoutes } from './story/narrative-ledger-routes.js';
import { registerResponseCompression } from './response-compression.js';
import {
  pruneUnreachableResponseChunks,
  ResponseStreamStore,
  responseStreamRoutes,
} from './execution/response-stream.js';
import { risuExportRoutes } from './risu/risu-export.js';
import { risuImportRoutes } from './risu/risu-import.js';
import { nativeInteractionRoutes } from './risu/risu-native-interactions.js';
import { prepareNativeRisuReadOnly } from './risu/risu-native-readonly.js';
import { disposeAllNativeRisuSessions } from './risu/risu-native-runtime.js';
import { disposeIdleNativeRisuWorkers } from './risu/risu-native-worker.js';
import { risuPresetImportRoutes } from './risu/risu-preset-import.js';
import { createRunExecutor } from './execution/run-executor.js';
import { sceneDeletionRoutes } from './chat/scene-deletion.js';
import { selectionRevisionRoutes } from './selection-revision.js';
import { Store } from './store.js';
import { storyGuideRoutes } from './story/story-guide-routes.js';
import { storyRoutes } from './story/story-routes.js';
import { storyUiRoutes } from './story/story-ui-routes.js';
import { workStateActionRoutes } from './story/work-state-action-routes.js';
import {
  defaultIllustrationBucketPacingMs,
  defaultIllustrationRequeueBackoffMs,
  TaskRuntime,
} from './execution/task-runtime.js';
import { pruneThemeAssets, themeAssetRoutes } from './library/theme-assets.js';
import { themeRoutes } from './library/themes.js';
import { flushPendingImageCleanup, PendingImageCleanup } from './db/unused-data.js';
import { pruneUploads, uploadRoutes } from './library/uploads.js';
import { createUpdateCheckService, type UpdateCheckService } from './update-check.js';
import { usageRoutes } from './providers/usage-report.js';

export type AppOptions = {
  dbPath: string;
  backupDirectory?: string;
  pushSender?: PushSender;
  buildId: string;
  instanceId?: string;
  testMode?: boolean;
  narrativeExtractIdleDebounceMs?: number;
  webRoot?: string;
  accessToken?: string;
  mcpToken?: string;
  publicOrigin?: string;
  codex?: CodexRuntimeOptions;
  codexRuntime?: CodexRuntimeService;
  acp?: Pick<
    AcpRuntimeOptions,
    | 'executable'
    | 'args'
    | 'homeDir'
    | 'workDir'
    | 'idleShutdownMs'
    | 'quotaProbe'
    | 'modelsProbe'
    | 'claude'
  >;
  cliAutoUpdate?: boolean;
  createCliUpdater?: (store: Store) => AgentCliUpdateService;
  maintenance?: boolean;
  updateCheck?: boolean;
  updateCheckService?: UpdateCheckService;
  onRoute?: (route: RouteOptions) => void;
};
export type App = FastifyInstance & { store: Store; controls: Controls };
const DOCUMENT_CONTENT_SECURITY_POLICY =
  "script-src 'self' 'wasm-unsafe-eval'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

export async function createApp(options: AppOptions): Promise<App> {
  const network = networkPolicy(options);
  const mcp = mcpToken(options.mcpToken, options.accessToken);
  const app = Fastify({ logger: false, bodyLimit: 4 * 1024 * 1024 }) as unknown as App;
  app.addHook('onSend', async (_request, reply, payload) => {
    if (!reply.hasHeader('x-content-type-options')) {
      reply.header('X-Content-Type-Options', 'nosniff');
    }
    if (!reply.hasHeader('referrer-policy')) {
      reply.header('Referrer-Policy', 'no-referrer');
    }
    return payload;
  });
  if (options.onRoute) app.addHook('onRoute', options.onRoute);
  if (options.testMode) checkEndpointOutputs(app);
  await registerResponseCompression(app);
  revalidatePrivateJson(app);
  const requestMetrics = requestMetricsRoutes(app);
  const store = new Store(options.dbPath, { testMode: options.testMode });
  const forcedClosed = options.maintenance === true;
  let canRunCliUpdater = () => !forcedClosed;
  const cliUpdater =
    options.createCliUpdater?.(store) ??
    new AgentCliUpdateService({
      store,
      dbPath: options.dbPath,
      envAutoUpdateEnabled: options.cliAutoUpdate !== false,
      testMode: options.testMode === true,
      agyExecutable: options.acp?.executable,
      claudeExecutable: options.acp?.claude?.executable,
      acpHomeDir: options.acp?.homeDir,
      codexEnabled: options.codex?.enabled === true,
      codexExecutable: options.codex?.executable,
      canRun: () => canRunCliUpdater(),
    });
  await cliUpdater.init();
  const providers = createProviderRuntime(store, {
    ...options,
    codex: options.codex
      ? {
          ...options.codex,
          keepSession: (threadId) =>
            Boolean(
              store.db
                .prepare("SELECT 1 FROM acp_sessions WHERE harness='codex' AND remote_id=?")
                .get(threadId)
            ),
          resolveExecutable:
            options.codex.resolveExecutable ?? (() => cliUpdater.resolveExecutable('codex')),
        }
      : undefined,
  });
  const {
    credentials,
    jevCredentials,
    codex,
    requireModel,
    requireRequestModel,
    requireJobModel,
    executeCodex,
    executeCodexAgent,
    resolveCredential,
    currentIllustrationSessionKey,
    closeIllustrationSession,
  } = providers;
  const controls = new Controls();
  const instanceId = options.instanceId ?? randomUUID();
  app.decorate('store', store);
  app.decorate('controls', controls);
  const streams = new ResponseStreamStore(store);
  const chatEvents = createChatEventStreams({
    events: (chatId, after) => store.events(chatId, after),
    latestEventSequence: (chatId) => store.latestEventSequence(chatId),
    streams,
  });
  const imageCleanup = new PendingImageCleanup(store);
  const live = createLiveHub(store, {
    instanceId,
    buildId: options.buildId,
    version: APP_VERSION,
    publishChat: chatEvents.publish,
  });
  store.observeChanges((chatId) => live.notify(chatId));
  store.observeInvalidations((name) => live.invalidate(name));
  store.observeImageCleanup(() => {
    void imageCleanup.flush();
  });
  const publish = (chatId: string) => {
    chatEvents.publish(chatId);
    live.notify();
  };
  const publishAll = () => {
    chatEvents.publishAll();
    live.notify();
  };

  let acp!: AcpRuntime;
  let titles!: ChatTitleService;
  let narrativeExtractor!: NarrativeLedgerExtractorRunner;
  let connectionTests!: ReturnType<typeof createConnectionTestRunner>;
  let pushService: PushService | undefined;
  let backups!: BackupService;
  let manuscriptSearch!: ManuscriptSearch;
  let stopImportStagingCleanup: (() => void) | undefined;
  let stopRetentionCleanup: (() => void) | undefined;
  let pruneExpiredSessions: (() => void) | undefined;
  let initialRetentionDone = false;
  const runRetentionSweep = () => {
    if (forcedClosed || !runtime.admitted()) return;
    try {
      store.transaction(() => {
        pruneExpiredExecutionInputs(store.db);
        store.scheduleBlobUnlink(pruneThemeAssets(store.db, 'abandoned'));
        pruneUnreachableResponseChunks(store.db);
        pruneExpiredSessions?.();
      });
      initialRetentionDone = true;
    } catch (error) {
      reportUnexpectedFailure('retention-sweep', error);
    }
  };

  const presentationRuntime = createPackagePresentationRuntime(store, {
    canStart: () => !runtime.signal.aborted && runtime.admitted(),
    track: (work) => runtime.track(work),
  });

  const afterSource = (id: string, sourceId: string, replacedSourceId?: string) => {
    if (replacedSourceId) runtime.abortStaleSceneJobs(replacedSourceId);
    runtime.pumpJobs();
    runtime.pumpIllustrations();
    titles.afterSource(id, !runtime.admitted());
    narrativeExtractor.afterSource(id, sourceId, replacedSourceId);
    presentationRuntime.precompute(sourceId);
  };

  const runMain = createRunExecutor({
    store,
    controls,
    streams,
    admitted: () => runtime.admitted(),
    requireModel,
    resolveCredential,
    executeCodex,
    executeCodexAgent,
    batchPollIntervalMs: options.testMode ? 5 : 10_000,
    jevCredential: jevCredentials.resolve,
    publish,
    afterSource,
  });

  const runtime = new TaskRuntime(store, {
    instanceId,
    forcedClosed,
    requeueBackoffMs: options.testMode ? undefined : defaultIllustrationRequeueBackoffMs,
    illustrationBucketPacingMs: options.testMode ? undefined : defaultIllustrationBucketPacingMs,
    publish,
    runMain,
    ...providers.createTaskAdapters({
      controls,
      streams,
      publish,
      stoppingSignal: () => runtime.signal,
    }),
    titles: {
      afterSource: (runId, defer) => titles.afterSource(runId, defer),
      resumeDeferred: () => titles.resumeDeferred(),
      cancel: (chatId) => titles.cancel(chatId),
    },
    connectionTests: {
      recover: () => connectionTests.recover(),
    },
    onPrecomputePresentation: (sourceId) => presentationRuntime.precompute(sourceId),
    currentIllustrationSessionKey,
    closeIllustrationSession,
    imageCleanup,
    onBeforeRecover: () => {
      if (runtime.admitted()) {
        pruneUploads(store.path);
        void pruneOrphanBackupTempFiles(store.path, backups?.directory ?? options.backupDirectory);
      }
    },
    onAfterRecover: () => {
      streams.recover();
      pruneUnreachableResponseChunks(store.db);
      flushPendingImageCleanup(store.db);
      runRetentionSweep();
    },
    beforeExternalClose: async () => {
      narrativeExtractor.close();
      cliUpdater.close();
      stopImportStagingCleanup?.();
      stopRetentionCleanup?.();
      await pushService?.close();
      await backups.close();
      await manuscriptSearch.close();
    },
    closeExternal: async () => {
      await acp.close();
      await codex.close();
      chatEvents.closeAll();
      live.closeAll();
    },
  });

  connectionTests = createConnectionTestRunner(store, {
    resolveCredential,
    executeCodex,
    signal: runtime.signal,
    track: (work) => runtime.track(work),
  });
  titles = new ChatTitleService(store, {
    resolveCredential,
    executeCodex,
    signal: runtime.signal,
    track: (work) => runtime.track(work),
    publish,
  });
  narrativeExtractor = new NarrativeLedgerExtractorRunner(store, {
    resolveCredential,
    executeCodex,
    signal: runtime.signal,
    track: (work) => runtime.track(work),
    publish,
    admitted: () => runtime.admitted(),
    ...(options.narrativeExtractIdleDebounceMs !== undefined
      ? { idleDebounceMs: options.narrativeExtractIdleDebounceMs }
      : {}),
  });
  const chatDeleted = (chatId: string) => {
    titles.cancel(chatId);
    narrativeExtractor.cancelChat(chatId);
    chatEvents.closeChat(chatId, { kind: 'chat.deleted', chatId });
    acp?.handleChatDeleted(chatId);
  };
  const internalMcpToken = randomBytes(32).toString('hex');
  const getInternalMcpUrl = () => {
    const address = app.server.address();
    if (!address || typeof address === 'string') return null;
    const host = address.address === '::1' ? '[::1]' : '127.0.0.1';
    return `http://${host}:${address.port}${ACP_INTERNAL_MCP_ROUTE}`;
  };
  acp = new AcpRuntime(store, {
    ...options.acp,
    claude: {
      ...options.acp?.claude,
      resolveExecutable: () => cliUpdater.resolveExecutable('claude'),
    },
    codex,
    toolsForTurn: (resolve) => {
      const call = toolsForTurn(resolve);
      return (name, args, signal) => {
        if (forcedClosed || !runtime.admitted()) throw new HttpError(503, 'Workspace unavailable');
        return call(name, args, signal);
      };
    },
    testMode: options.testMode === true,
    resolveExecutable: () =>
      cliUpdater.resolveExecutable('agy') ?? options.acp?.executable?.trim() ?? 'agy',
    getInternalMcpUrl,
    internalMcpToken,
    onSessionsChanged: () => {
      cliUpdater.applyPendingClaudeUpdate();
      live.invalidate('acp-sessions');
    },
    signal: runtime.signal,
  });
  canRunCliUpdater = () => !forcedClosed && runtime.admitted();
  cliUpdater.attachRuntime('agy', {
    applyUpdatedExecutable: () => acp.applyUpdatedExecutable(),
  });
  cliUpdater.attachRuntime('codex', {
    applyUpdatedExecutable: () => codex.applyUpdatedExecutable?.() ?? Promise.resolve('applied'),
  });
  cliUpdater.attachRuntime('claude', { isBusy: () => acp.hasActiveClaudeTurn() });
  cliUpdater.startScheduler();

  const headerString = (value: string | string[] | undefined): string | undefined =>
    typeof value === 'string' ? value : undefined;
  app.addHook('onRequest', async (request) => {
    const denied = deniedBrowserRequest(network, {
      method: request.method,
      url: request.url,
      route: request.routeOptions.url,
      remoteAddress: request.socket.remoteAddress,
      headers: {
        host: request.headers.host,
        origin: request.headers.origin,
        cookie: request.headers.cookie,
        'sec-fetch-site': headerString(request.headers['sec-fetch-site']),
        'sec-fetch-mode': headerString(request.headers['sec-fetch-mode']),
        'sec-fetch-dest': headerString(request.headers['sec-fetch-dest']),
      },
    });
    if (denied) throw new HttpError(403, denied);
  });
  app.setErrorHandler((error, request, reply) => {
    const appError = asAppError(error);
    const statusCode =
      appError && typeof appError === 'object' && 'statusCode' in appError
        ? appError.statusCode
        : undefined;
    const code =
      appError instanceof HttpError
        ? appError.statusCode
        : typeof statusCode === 'number' && statusCode < 500
          ? statusCode
          : 500;
    if (code >= 500)
      process.stderr.write(
        `REQUEST_FAILED ${request.method} ${request.routeOptions.url ?? 'unknown'} ${failureLabel(error)}\n`
      );
    void reply
      .code(code)
      .send(
        errorWire(
          appError,
          error instanceof HttpError
            ? error.message
            : code === 400
              ? 'Invalid request'
              : 'Request failed'
        )
      );
  });

  const session = productRoutes(app, store, {
    maintenance: () => maintenanceStatus(store, forcedClosed),
    credentials,
    codex,
    accessToken: options.accessToken,
    mcpToken: mcp,
    internalMcpToken,
    publicOrigin: network.publicOrigin,
    publish,
    onChatDeleted: chatDeleted,
    presentationRuntime,
    onAuthChanged: () => {
      pushService?.revokeInactive();
      publishAll();
    },
  });
  pruneExpiredSessions = session.pruneExpired;
  requestMetrics.addAuthenticationMark();
  pushService = new PushService(store, {
    origin: network.publicOrigin,
    sessionHash: session.sessionHash,
    canSend: () => runtime.admitted(),
    sender: options.pushSender,
  });
  pushRoutes(app, pushService);
  backups = new BackupService(store, options.buildId, options.backupDirectory, () =>
    runtime.admitted()
  );
  backupRoutes(app, backups);
  manuscriptSearch = new ManuscriptSearch(store, () => runtime.admitted());
  manuscriptSearchRoutes(app, manuscriptSearch);
  readingStateRoutes(app, store);
  usageRoutes(app, store);
  readerRoutes(app, store);
  acpRoutes(app, acp, session.authenticated);
  const toolsForTurn = internalMcpRoutes(app, {
    store,
    queue: runtime,
    token: internalMcpToken,
    testMode: options.testMode === true,
    connectionTests,
    titles,
    publish,
    onChatDeleted: chatDeleted,
    requireModel,
    requireRequestModel,
    requireJobModel,
    getTurnContext: (bridgeId) => acp.getActiveTurnContext(bridgeId),
    acpPaths: acp.paths,
    attachGeneratedImage: (sessionId, image) => acp.attachGeneratedImage(sessionId, image),
  });
  if (mcp)
    mcpRoutes(app, store, {
      chatChanged: publish,
      chatDeleted,
      sceneChanged: (sourceId) => {
        narrativeExtractor.onSceneUpdated(sourceId);
        runtime.abortStaleSceneJobs(sourceId);
      },
      cancelTask: (args) => {
        const afterCommit: (() => void)[] = [];
        const result = store.transaction(() =>
          cancelHelperTask(store, args, {
            cancelRun: (id) => {
              runtime.abortRun(id, 'Run cancelled');
              const run = store.finishRun(id, 'cancelled', 'Run cancelled');
              afterCommit.push(() => {
                publish(run.chatId);
              });
            },
            cancelJob: (id) => {
              const job = store.cancelJob(id);
              afterCommit.push(() => {
                runtime.abortJob(id, 'Job cancelled');
                publish(job.chatId);
              });
            },
            cancelIllustration: (id) => {
              const job = cancelIllustration(store, id);
              afterCommit.push(() => {
                runtime.abortIllustration(id, 'Illustration cancelled');
                publish(job.chatId);
              });
            },
          })
        );
        for (const run of afterCommit) run();
        return result;
      },
    });
  chatOptionRoutes(app, store);
  chatVariableRoutes(app, store, publish);
  contextRoutes(app, store, {
    queue: runtime,
    snapshot: (chatId) =>
      prepareNativeRisuReadOnly(helperWritingSnapshot(store, chatId), 'context'),
  });
  resourceRoutes(app, store, publishAll);
  narrativeGraphRoutes(app, store, publishAll);
  themeRoutes(app, store);
  themeAssetRoutes(app, store);
  fontRoutes(app, store);
  illustrationPresetRoutes(app, store);
  inputTranslationRoutes(app, store, {
    signal: runtime.signal,
    resolveCredential,
    executeCodex,
    track: (work) => runtime.track(work),
  });
  translationGuideGeneratorRoutes(app, store, {
    signal: runtime.signal,
    resolveCredential,
    executeCodex,
    track: (work) => runtime.track(work),
  });
  bulkReplaceRoutes(app, store, {
    publish,
    onSceneUpdated: (sourceId) => {
      narrativeExtractor.onSceneUpdated(sourceId);
      runtime.onSceneUpdated(sourceId);
    },
  });
  episodeHandoverRoutes(app, store, {
    signal: runtime.signal,
    resolveCredential,
    executeCodex,
    track: (work) => runtime.track(work),
    publish,
  });
  storyGuideRoutes(app, store, {
    signal: runtime.signal,
    resolveCredential,
    executeCodex,
    track: (work) => runtime.track(work),
    publish,
  });
  selectionRevisionRoutes(app, store, {
    signal: runtime.signal,
    resolveCredential,
    executeCodex,
    track: (work) => runtime.track(work),
  });
  responseStreamRoutes(app, streams);
  connectionTestRoutes(app, connectionTests, session.authenticated);
  agentRuntimeRoutes(app, codex, cliUpdater);
  codexContentWarningRoutes(app, store, jevCredentials, runtime.signal);
  jevProviderRoutes(app, store, jevCredentials, {
    signal: runtime.signal,
    track: (work) => runtime.track(work),
    authenticated: session.authenticated,
  });
  storyRoutes(app, store);
  workStateActionRoutes(app, store, publish, {
    queue: runtime,
    resolveCredential,
    executeCodex,
  });
  narrativeLedgerRoutes(app, store, publish, narrativeExtractor);
  sceneDeletionRoutes(app, store, (chatId) => {
    titles.cancel(chatId);
    narrativeExtractor.cancelChat(chatId);
    publish(chatId);
  });
  packageImageRoutes(app, store);
  packageMediaRoutes(app, store);
  illustrationRoutes(app, store, {
    publish,
    pump: () => runtime.pumpIllustrations(),
    abort: (id) => runtime.abortIllustration(id, 'Illustration cancelled'),
    testMode: options.testMode === true,
    reconcile: (id) =>
      reconcileIllustrationJob(store, id, instanceId, {
        signal: AbortSignal.any([AbortSignal.timeout(20_000), runtime.signal]),
        resolveCredential: (name) => process.env[name],
        onProgress: () => publish(illustrationJob(store, id).chatId),
      }),
    resolveCredential: (name) => process.env[name],
  });
  illustrationProfileExtractorRoutes(app, store, {
    signal: runtime.signal,
    resolveCredential,
    executeCodex,
    track: (work) => runtime.track(work),
  });
  packageFeatureRoutes(app, store);
  uploadRoutes(app, store.path);
  requestFileRoutes(app, store);
  risuImportRoutes(app, store);
  nativeInteractionRoutes(app, store);
  risuPresetImportRoutes(app, store);
  risuExportRoutes(app, store);
  agentPermissionRoutes(app, store, Boolean(mcp));
  autoTranslationDefaultRoutes(app, store);
  chatGenerationDefaultRoutes(app, store);
  storyUiRoutes(app, store, {
    publish,
    execute: (runId) => runtime.startRun(runId),
    requireRequestModel,
    narrativeExtractor,
  });
  promptWorkspaceRoutes(app, store, publishAll);
  loreContextDefaultRoutes(app, store);
  executionRoutes(app, store, {
    queue: runtime,
    titles,
    narrativeExtractor,
    publish,
    afterSource,
    requireRequestModel,
    requireJobModel,
    resolveCredential,
    executeCodex,
  });

  const updateCheck =
    options.updateCheckService ??
    createUpdateCheckService({
      enabled: options.testMode !== true && options.updateCheck !== false,
      currentVersion: APP_VERSION,
    });
  registerEndpoint(
    app,
    personalWorkspaceEndpoints.readHealth,
    personalWorkspaceOperations.readHealth,
    () => ({
      ready: true as const,
      version: APP_VERSION,
      testMode: options.testMode === true,
      buildId: options.buildId,
      instanceId,
      dbPath: options.dbPath,
      mode: network.publicOrigin ? ('self-host' as const) : ('local-provider-runtime' as const),
      supportedProtocols: [...PROVIDER_PROTOCOLS],
      vertexRequestTier: null,
    })
  );
  registerEndpoint(
    app,
    personalWorkspaceEndpoints.readUpdateStatus,
    personalWorkspaceOperations.readUpdateStatus,
    () => updateCheck.read()
  );
  registerEndpoint(
    app,
    personalWorkspaceEndpoints.checkUpdateStatus,
    personalWorkspaceOperations.checkUpdateStatus,
    () => updateCheck.checkNow()
  );

  const openEventStream = (request: FastifyRequest, reply: FastifyReply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'X-Content-Type-Options': 'nosniff',
      'X-Accel-Buffering': 'no',
    });
    return () => session.authenticated(request.headers.cookie);
  };
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/events',
      cache: 'no-store-refusals',
      input: z.strictObject({
        chat: nonBlank(120).optional(),
        acp: nonBlank(120).optional(),
        streamAfter: z.string().optional(),
      }),
    },
    ({ chat: chatId, acp: acpSessionId, streamAfter }, request, reply) => {
      if (chatId !== undefined) store.chat(chatId);
      const resume = chatEventResume(request.headers['last-event-id'], streamAfter);
      const authorized = openEventStream(request, reply);
      live.connect(reply.raw, authorized);
      chatEvents.connect(chatId ?? null, resume, reply.raw, authorized);
      if (acpSessionId !== undefined) {
        const writeAcp = (event: unknown) => {
          if (reply.raw.destroyed || reply.raw.writableEnded) return;
          if (!authorized()) {
            reply.raw.end();
            return;
          }
          reply.raw.write(`event: acp\ndata: ${JSON.stringify(event)}\n\n`);
        };
        try {
          const unsubscribeAcp = acp.subscribe(acpSessionId, writeAcp);
          reply.raw.on('close', unsubscribeAcp);
        } catch (error) {
          const message = error instanceof Error ? error.message : 'ACP_SESSION_NOT_FOUND';
          writeAcp({ type: 'turn.failed', error: message });
        }
      }
    }
  );
  if (options.testMode) {
    const testLiveFrameInput = z.strictObject({
      event: z.enum(LIVE_FRAME_EVENTS as readonly [LiveFrameEvent, ...LiveFrameEvent[]]),
      data: z.record(z.string(), z.unknown()),
    });
    const testBarrier = z.enum(['run', 'translation', 'image', 'state', 'context', 'illustration']);
    const testControlInput = z.discriminatedUnion('action', [
      z.strictObject({
        action: z.literal('fixture'),
        preset: z.enum(['calm', 'vivid']).optional(),
        mode: z.enum(['direct', 'research']).optional(),
      }),
      z.strictObject({
        action: z.enum(['hold', 'release']),
        barrier: testBarrier,
      }),
      z.strictObject({
        action: z.literal('fail-next'),
        point: z.enum(FAILURE_POINTS as readonly [FailurePoint, ...FailurePoint[]]),
        chatId: z.string(),
      }),
      z.strictObject({
        action: z.literal('crash-after-source-commit'),
      }),
    ]);
    registerRawRoute(
      app,
      {
        method: 'POST',
        url: '/api/test/live-frame',
        cache: 'no-store-refusals',
        input: testLiveFrameInput,
      },
      ({ event, data }) => {
        live.inject(event, data);
        return { ok: true };
      }
    );
    registerRawRoute(
      app,
      { method: 'GET', url: '/api/test/control', cache: 'no-store-refusals' },
      () => controls.snapshot()
    );
    registerRawRoute(
      app,
      {
        method: 'POST',
        url: '/api/test/control',
        cache: 'no-store-refusals',
        admission: 'always',
        input: testControlInput,
      },
      (body) => {
        if (body.action === 'fixture') {
          controls.fixture = { preset: body.preset, mode: body.mode };
        } else if (body.action === 'hold' || body.action === 'release') {
          controls[body.action](body.barrier as Barrier);
        } else if (body.action === 'fail-next') {
          store.chat(body.chatId);
          controls.armFailure(body.point, body.chatId);
        } else {
          controls.crashAfterSourceCommit = true;
        }
        return controls.snapshot();
      }
    );
  }
  if (options.webRoot && existsSync(options.webRoot)) {
    await app.register(fastifyStatic, {
      root: options.webRoot,
      preCompressed: true,
      setHeaders(response, path) {
        const name = basename(path);
        if (relative(options.webRoot!, path).split(sep)[0] === 'assets')
          response.header('Cache-Control', 'public, max-age=31536000, immutable');
        if (name === 'index.html') {
          response.header('Cache-Control', 'no-cache');
          response.header('Content-Security-Policy', DOCUMENT_CONTENT_SECURITY_POLICY);
          response.header('Referrer-Policy', 'no-referrer');
        }
        if (name === 'sw.js' || name === 'manifest.webmanifest') {
          response.header('Cache-Control', 'no-cache');
          response.header('X-Content-Type-Options', 'nosniff');
          if (name === 'sw.js') response.header('Service-Worker-Allowed', '/');
        }
      },
    });
    app.setNotFoundHandler((request, reply) =>
      request.url.startsWith('/api/')
        ? reply.code(404).send({ error: 'Not found' })
        : reply.sendFile('index.html')
    );
  }
  app.addHook('preClose', async () => {
    await runtime.close();
  });
  app.addHook('onClose', async () => {
    disposeAllNativeRisuSessions();
    await disposeIdleNativeRisuWorkers();
    store.close();
  });
  maintenanceRoutes(app, store, {
    forcedClosed,
    activeWork: () => runtime.activeWorkCount() + acp.activeTurnCount() + Number(backups.isActive),
    onOpen: () =>
      queueMicrotask(() => {
        try {
          if (!initialRetentionDone) runRetentionSweep();
          runtime.resume();
        } catch (error) {
          reportUnexpectedFailure('background-resume', error);
        }
      }),
  });
  if (!forcedClosed) runtime.recoverOnStartup();
  app.addHook('onListen', async () => {
    if (!forcedClosed)
      stopImportStagingCleanup = startImportStagingCleanup(store, () => runtime.admitted());
    if (!forcedClosed && !options.testMode) {
      const timer = setInterval(
        () => {
          if (!runtime.activeWorkCount()) runRetentionSweep();
        },
        6 * 60 * 60 * 1000
      );
      timer.unref();
      stopRetentionCleanup = () => clearInterval(timer);
    }
    if (!forcedClosed && !options.testMode) backups.listen();
    if (!forcedClosed) pushService?.listen();
    if (!forcedClosed) manuscriptSearch.listen();
    runtime.resume();
  });
  return app;
}
