import type { FastifyInstance } from 'fastify';
import { chatEndpoints, personalWorkspaceEndpoints, readerEndpoints } from '#contracts';
import {
  chatOperations,
  personalWorkspaceOperations,
  readerOperations,
} from '#contracts/operations';
import { registerEndpoint } from '../endpoint.js';
import { normalizeChatSettings } from '../../core/chat-settings.js';
import { detectBotAssetGuidanceTargets } from '../../core/bot-assets.js';
import type { ProviderExecutionOptions } from '../../core/transport.js';
import type { RunSnapshot } from '../../core/types.js';
import { acknowledgedActivities, acknowledgeActivities, activityFeed } from '../activity-feed.js';
import { AppError, assertRevision } from '../app-errors.js';
import { createChatAsync } from '../chat/chat-creation.js';
import type { ChatTitleService } from '../chat/chat-title.js';
import { composerRunSnapshot } from '../chat/composer-run.js';
import { createPackageStart } from '../library/package-start.js';
import { runPostCommitWorkScript } from '../work-scripts/work-script-turn-runner.js';
import { attemptRejection, readerActivities, readerDetail, readerRuns } from '../chat/reader.js';
import {
  prepareRequestImages,
  releaseRequestImageUploads,
  requestImageUploads,
  storeRequestImages,
} from './request-images.js';
import { withRisuFailureCode } from '../risu/risu-failure-code.js';
import { applyNativeRisuAction } from '../risu/risu-native-actions.js';
import { createNativeRisuHost } from '../risu/risu-native-host.js';
import { readStoredRunSnapshot, runResponse } from './run-projections.js';
import { acceptPartialRun } from './partial-run-accept.js';
import { cancelRun } from './cancel-run.js';
import { dismissReaderRun } from './run-reader-state.js';
import { updateSceneContext } from '../chat/scene-context.js';
import { setSceneTitle, suggestSceneTitle } from '../chat/scene-titles.js';
import {
  acceptTranslationCandidate,
  continueTranslation,
  rejudgeTranslation,
  sourceVersions,
  translationVersions,
} from '../chat/source-editing.js';
import type { Store } from '../store.js';
import { compileEditedSourceText } from '../story/story-ui-assets.js';
import type { TaskQueuePort } from './task-runtime.js';

export type ExecutionRoutesOptions = {
  queue: TaskQueuePort & {
    attachRunController: (runId: string, controller: AbortController) => () => void;
  };
  titles: Pick<ChatTitleService, 'enroll' | 'cancel'>;
  publish: (chatId: string) => void;
  afterSource: (
    runId: string,
    sourceId: string,
    replacedSourceId?: string,
    options?: { allowModelCalls: boolean }
  ) => void;
  requireRequestModel: (snapshot: RunSnapshot) => void;
  requireJobModel: (id: string) => void;
  resolveCredential: ProviderExecutionOptions['resolveCredential'];
  executeCodex: ProviderExecutionOptions['executeCodex'];
};

export function executionRoutes(
  app: FastifyInstance,
  store: Store,
  options: ExecutionRoutesOptions
) {
  const { queue, titles, publish, afterSource, requireRequestModel, requireJobModel } = options;

  registerEndpoint(
    app,
    readerEndpoints.applyRisuAction,
    readerOperations.applyRisuAction,
    async ({ chatId, sourceId, ...body }) => {
      const controller = new AbortController();
      let detach: (() => void) | undefined;
      try {
        const result = await withRisuFailureCode(
          () =>
            applyNativeRisuAction(store, chatId, sourceId, body, {
              signal: controller.signal,
              createHost: (runId, snapshot, usage) => {
                detach = queue.attachRunController(runId, controller);
                publish(chatId);
                return createNativeRisuHost(
                  store,
                  runId,
                  snapshot,
                  usage,
                  {
                    resolveCredential: options.resolveCredential,
                    executeCodex: options.executeCodex,
                  },
                  'user-action'
                );
              },
            }),
          'action'
        );
        publish(chatId);
        return result;
      } finally {
        detach?.();
      }
    }
  );

  registerEndpoint(
    app,
    readerEndpoints.applyPackageStart,
    readerOperations.applyPackageStart,
    async ({ chatId, ...body }) => {
      const result = await createPackageStart(store, chatId, body, queue);
      if (result.created) {
        publish(chatId);
        if (result.run?.status === 'queued') queue.startRun(result.run.id);
      }
      return result;
    }
  );

  registerEndpoint(app, chatEndpoints.listChats, chatOperations.listChats, () => store.chats());
  registerEndpoint(
    app,
    personalWorkspaceEndpoints.readActivityFeed,
    personalWorkspaceOperations.readActivityFeed,
    () => activityFeed(store)
  );
  registerEndpoint(
    app,
    personalWorkspaceEndpoints.readChatActivityAcknowledgements,
    personalWorkspaceOperations.readChatActivityAcknowledgements,
    ({ chatId }) => ({ keys: acknowledgedActivities(store, chatId) })
  );
  registerEndpoint(
    app,
    personalWorkspaceEndpoints.acknowledgeChatActivity,
    personalWorkspaceOperations.acknowledgeChatActivity,
    ({ chatId, keys }) => {
      acknowledgeActivities(store, chatId, keys);
      return { ok: true as const };
    }
  );
  registerEndpoint(app, chatEndpoints.createChat, chatOperations.createChat, async (input) => {
    const { chat, autoTitle, created } = await createChatAsync(store, input);
    if (created && autoTitle) titles.enroll(chat.id);
    return chat;
  });
  registerEndpoint(
    app,
    chatEndpoints.renameChat,
    chatOperations.renameChat,
    ({ chatId, title, expectedTitleRevision }) => {
      const chat = store.renameChat(chatId, title, expectedTitleRevision);
      titles.cancel(chat.id);
      publish(chat.id);
      return chat;
    }
  );
  registerEndpoint(app, chatEndpoints.readChat, chatOperations.readChat, ({ chatId }) =>
    store.detail(chatId)
  );
  registerEndpoint(
    app,
    readerEndpoints.readReader,
    readerOperations.readReader,
    ({ chatId, since, limit, ...query }) =>
      readerDetail(store, chatId, {
        ...query,
        ...(since === undefined ? {} : { since: String(since) }),
        ...(limit === undefined ? {} : { limit: String(limit) }),
      })
  );
  registerEndpoint(
    app,
    readerEndpoints.listReaderRuns,
    readerOperations.listReaderRuns,
    ({ chatId, runId }) => readerRuns(store, chatId, runId ? [runId] : undefined)
  );
  registerEndpoint(
    app,
    readerEndpoints.listChatActivities,
    readerOperations.listChatActivities,
    ({ chatId, limit, before, illustrationFilter }) =>
      readerActivities(store, chatId, {
        ...(limit === undefined ? {} : { limit: String(limit) }),
        ...(before === undefined ? {} : { before }),
        ...(illustrationFilter === undefined ? {} : { illustrationFilter }),
      })
  );
  registerEndpoint(
    app,
    chatEndpoints.updateSettings,
    chatOperations.updateSettings,
    ({ chatId, expectedSettingsRevision, expectedRevision, ...settingsBody }) => {
      const existing = store.chat(chatId);
      assertRevision(existing.settingsRevision, expectedRevision);
      const mergedSettings =
        settingsBody.risuOnboardingDone === undefined &&
        existing.settings.risuOnboardingDone !== undefined
          ? { ...settingsBody, risuOnboardingDone: existing.settings.risuOnboardingDone }
          : settingsBody;
      const chat = store.settings(
        chatId,
        expectedSettingsRevision,
        normalizeChatSettings(mergedSettings)
      );
      publish(chat.id);
      return chat;
    }
  );
  registerEndpoint(
    app,
    chatEndpoints.listAssetGuidanceTargets,
    chatOperations.listAssetGuidanceTargets,
    ({ chatId }) => {
      const snapshot = store.profiles.snapshotReadOnly(chatId, 'inspect');
      return { targets: detectBotAssetGuidanceTargets(snapshot.packages ?? []) };
    }
  );
  registerEndpoint(
    app,
    readerEndpoints.createChatRun,
    readerOperations.createChatRun,
    async (
      {
        chatId: id,
        request: requestText,
        expectedRevision,
        expectedSettingsRevision,
        idempotencyKey,
        expectedProfileRevision,
        expectedQueueOptions,
        loreContextReset,
        requestImages,
        expectedNarrativeFrameRevision,
        turnDirection,
      },
      request
    ) => {
      const uploads = requestImageUploads(requestImages);
      if (!uploads.length && !requestText.trim()) throw new AppError(400, 'INVALID_REQUEST');
      const command = {
        ...(loreContextReset !== undefined ? { loreContextReset } : {}),
        request: requestText,
        ...(uploads.length
          ? { requestImages: uploads.map(({ sha256, name }) => ({ sha256, name })) }
          : {}),
        expectedRevision,
        expectedSettingsRevision,
        idempotencyKey,
        ...(expectedProfileRevision !== undefined ? { expectedProfileRevision } : {}),
        ...(expectedQueueOptions ? { expectedQueueOptions } : {}),
        ...(expectedNarrativeFrameRevision !== undefined ? { expectedNarrativeFrameRevision } : {}),
        ...(turnDirection !== undefined ? { turnDirection } : {}),
      };
      const previous = store.findRunByCommand(id, command);
      if (previous) {
        releaseRequestImageUploads(store, uploads);
        return runResponse(request.headers.prefer, previous);
      }
      store.assertRunAdmission(id, command);
      const prepared = await prepareRequestImages(store, uploads);
      const result = store.transaction(() => {
        const prior = store.findRunByCommand(id, command);
        if (prior) return { run: prior, created: false };
        storeRequestImages(store, prepared);
        return store.createRunInTransaction(id, command, (chat) => {
          const snapshot = composerRunSnapshot(store, chat, command.request, prepared.images);
          requireRequestModel(snapshot);
          return snapshot;
        });
      });
      releaseRequestImageUploads(store, uploads);
      if (result.created) {
        publish(id);
        if (result.run.status === 'queued') queue.startRun(result.run.id);
      }
      return runResponse(request.headers.prefer, result.run);
    }
  );
  registerEndpoint(app, readerEndpoints.readRun, readerOperations.readRun, ({ runId }) => {
    const run = store.run(runId);
    const rejection = attemptRejection(store, 'run_id', run.id, run.error);
    return rejection ? { ...run, rejection } : run;
  });
  registerEndpoint(
    app,
    readerEndpoints.retryRun,
    readerOperations.retryRun,
    ({ runId: id, idempotencyKey, request: requestText, mode }, request) => {
      if (
        requestText !== undefined &&
        !requestText.trim() &&
        !readStoredRunSnapshot(store, id).requestImages?.length
      )
        throw new AppError(400, 'INVALID_REQUEST');
      const result = store.retryRun(id, idempotencyKey, requireRequestModel, requestText, mode);
      if (result.created) {
        publish(result.run.chatId);
        queue.startRun(result.run.id);
      }
      return runResponse(request.headers.prefer, result.run);
    }
  );
  registerEndpoint(
    app,
    readerEndpoints.rejudgeRun,
    readerOperations.rejudgeRun,
    ({ runId: id, idempotencyKey }, request) => {
      const result = store.candidate(id, idempotencyKey);
      if (result.created) {
        publish(result.run.chatId);
        queue.startRun(result.run.id);
      }
      return runResponse(request.headers.prefer, result.run);
    }
  );
  registerEndpoint(
    app,
    readerEndpoints.acceptPartialRun,
    readerOperations.acceptPartialRun,
    async ({ runId: id }, request, reply) => {
      const disconnected = new AbortController();
      const onClose = () => {
        if (!reply.raw.writableEnded) disconnected.abort();
      };
      reply.raw.on('close', onClose);
      try {
        const accepted = await acceptPartialRun(
          store,
          id,
          AbortSignal.any([disconnected.signal, AbortSignal.timeout(30_000)])
        );
        if (accepted.acceptedJudgmentCandidate) {
          await runPostCommitWorkScript(store, {
            chatId: accepted.run.chatId,
            sourceId: accepted.source.id,
            runId: accepted.run.id,
            trigger: 'commit',
            allowAux: false,
            publish,
          });
        }
        publish(accepted.run.chatId);
        afterSource(accepted.run.id, accepted.source.id, accepted.replacedSourceId, {
          allowModelCalls: !accepted.acceptedJudgmentCandidate,
        });
        return runResponse(request.headers.prefer, accepted.run);
      } finally {
        reply.raw.off('close', onClose);
      }
    }
  );
  registerEndpoint(
    app,
    readerEndpoints.cancelRun,
    readerOperations.cancelRun,
    ({ runId: id }, request) => {
      const run = cancelRun(store, id, (runId, reason) => queue.abortRun(runId, reason));
      publish(run.chatId);
      return runResponse(request.headers.prefer, run);
    }
  );
  registerEndpoint(
    app,
    readerEndpoints.dismissReaderRun,
    readerOperations.dismissReaderRun,
    ({ runId: id }) => {
      const result = dismissReaderRun(store, id);
      publish(result.chatId);
      return result;
    }
  );
  registerEndpoint(
    app,
    readerEndpoints.rejudgeJob,
    readerOperations.rejudgeJob,
    ({ jobId: id }) => {
      const job = rejudgeTranslation(store, id);
      publish(job.chatId);
      queue.pumpJobs();
      return job;
    }
  );
  registerEndpoint(
    app,
    readerEndpoints.acceptTranslationCandidate,
    readerOperations.acceptTranslationCandidate,
    ({ jobId }) => {
      const accepted = acceptTranslationCandidate(store, jobId);
      publish(accepted.chatId);
      return accepted;
    }
  );
  registerEndpoint(
    app,
    readerEndpoints.continueJob,
    readerOperations.continueJob,
    ({ jobId: id }) => {
      const job = continueTranslation(store, id, requireJobModel);
      publish(job.chatId);
      queue.pumpJobs();
      return job;
    }
  );
  registerEndpoint(app, readerEndpoints.retryJob, readerOperations.retryJob, ({ jobId: id }) => {
    const job = store.retryJob(id, requireJobModel);
    publish(job.chatId);
    queue.pumpJobs();
    return job;
  });
  registerEndpoint(app, readerEndpoints.cancelJob, readerOperations.cancelJob, ({ jobId: id }) => {
    const job = store.cancelJob(id);
    queue.abortJob(job.id, 'Job cancelled');
    publish(job.chatId);
    return job;
  });
  registerEndpoint(
    app,
    readerEndpoints.requestSourceTranslation,
    readerOperations.requestSourceTranslation,
    ({ sourceId: id }) => {
      const job = store.requestTranslation(id, requireJobModel);
      publish(job.chatId);
      queue.pumpJobs();
      return job;
    }
  );
  registerEndpoint(
    app,
    readerEndpoints.retranslateSource,
    readerOperations.retranslateSource,
    ({ sourceId: id }) => {
      const job = store.retranslate(id, requireJobModel);
      publish(job.chatId);
      queue.pumpJobs();
      return job;
    }
  );
  registerEndpoint(
    app,
    readerEndpoints.updateSceneContext,
    readerOperations.updateSceneContext,
    ({ sourceId, ...body }) => {
      const result = updateSceneContext(store, sourceId, body);
      if (result.revision !== body.expectedRevision) queue.onSceneUpdated(sourceId);
      return result;
    }
  );
  registerEndpoint(
    app,
    readerEndpoints.readSourceVersions,
    readerOperations.readSourceVersions,
    ({ sourceId }) => sourceVersions(store, sourceId)
  );
  registerEndpoint(
    app,
    readerEndpoints.readTranslationVersions,
    readerOperations.readTranslationVersions,
    ({ sourceId }) => translationVersions(store, sourceId)
  );
  registerEndpoint(
    app,
    readerEndpoints.updateSceneTitle,
    readerOperations.updateSceneTitle,
    ({ sourceId, title, expectedTitle }) => {
      const result = setSceneTitle(store, sourceId, { title, expectedTitle });
      publish(result.chatId);
      return result;
    }
  );
  /** @deprecated POST /api/sources/:sourceId/title-suggestion is retained for 1.x only. */
  registerEndpoint(
    app,
    readerEndpoints.suggestSceneTitle,
    readerOperations.suggestSceneTitle,
    async ({ sourceId }, _request, reply) => {
      const disconnected = new AbortController();
      const onClose = () => {
        if (!reply.raw.writableEnded) disconnected.abort();
      };
      reply.raw.on('close', onClose);
      try {
        return await suggestSceneTitle(store, sourceId, {
          resolveCredential: options.resolveCredential,
          executeCodex: options.executeCodex,
          signal: disconnected.signal,
        });
      } finally {
        reply.raw.off('close', onClose);
      }
    }
  );
  registerEndpoint(
    app,
    readerEndpoints.editSourceText,
    readerOperations.editSourceText,
    async ({ sourceId, text, expectedRevision }) => {
      const previousHash = store.sourceMetadata(sourceId).hash;
      const source = store.editSource(sourceId, {
        text: compileEditedSourceText(store, sourceId, text).text,
        expectedRevision,
      });
      // Keep revision checks even on a no-op. A hook can make a paid auxiliary call.
      if (source.hash === previousHash) return source;
      queue.onSceneUpdated(source.id);
      await runPostCommitWorkScript(store, {
        chatId: source.chatId,
        sourceId: source.id,
        trigger: 'edit',
        providerHooks: {
          resolveCredential: options.resolveCredential,
          executeCodex: options.executeCodex,
        },
        publish,
      });
      return source;
    }
  );
  registerEndpoint(
    app,
    readerEndpoints.editSourceTranslation,
    readerOperations.editSourceTranslation,
    ({ sourceId, text, expectedRevision, expectedSourceHash, expectedTextHash }) => {
      const job = store.editTranslation(sourceId, {
        text: compileEditedSourceText(store, sourceId, text).text,
        expectedRevision,
        expectedSourceHash,
        ...(expectedTextHash === undefined ? {} : { expectedTextHash }),
      });
      queue.onSceneUpdated(job.sourceRevision);
      return job;
    }
  );
}
