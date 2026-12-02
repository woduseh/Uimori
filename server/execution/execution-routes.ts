import type { FastifyInstance } from 'fastify';
import { z } from 'zod/v4';
import { chatEndpoints, personalWorkspaceEndpoints, readerEndpoints } from '#contracts';
import {
  chatOperations,
  nonBlank,
  personalWorkspaceOperations,
  readerOperations,
} from '#contracts/operations';
import { registerEndpoint, registerRawRoute } from '../endpoint.js';
import { normalizeChatSettings } from '../../core/chat-settings.js';
import { REQUEST_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import type { ProviderExecutionOptions } from '../../core/transport.js';
import type { RunSnapshot } from '../../core/types.js';
import { acknowledgedActivities, acknowledgeActivities, activityFeed } from '../activity-feed.js';
import { AppError } from '../app-errors.js';
import { createChat } from '../chat/chat-creation.js';
import type { ChatTitleService } from '../chat/chat-title.js';
import { composerRunSnapshot } from '../chat/composer-run.js';
import { createPackageStart } from '../library/package-start.js';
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
import { dismissReaderRun } from './run-reader-state.js';
import { updateSceneContext } from '../chat/scene-context.js';
import { setSceneTitle, suggestSceneTitle } from '../chat/scene-titles.js';
import { setSceneMemo } from '../chat/scene-memos.js';
import { rejudgeTranslation, sourceVersions, translationVersions } from '../chat/source-editing.js';
import type { Store } from '../store.js';
import { compileStoryUiBlocks } from '../story/story-ui.js';
import { compileEditedSourceText, storyUiAssetResolver } from '../story/story-ui-assets.js';
import type { TaskQueuePort } from './task-runtime.js';

const idParam = z.strictObject({ id: nonBlank(100) });
const renameChatInput = z.strictObject({
  id: nonBlank(100),
  title: nonBlank(Number.MAX_SAFE_INTEGER),
  expectedTitleRevision: z.int().min(0),
});
const storyUiPreviewInput = z.strictObject({
  text: z.string().max(1_000_000),
  runId: nonBlank(200).optional(),
});
const chatSettingsPatchInput = z.strictObject({
  id: nonBlank(100),
  expectedSettingsRevision: z.int().min(1).max(1e9),
  maxCalls: z.unknown().optional(),
  autoTranslate: z.unknown().optional(),
  storyUi: z.unknown().optional(),
  storyUiStyle: z.unknown().optional(),
  autoRefusalRetryEnabled: z.unknown().optional(),
  autoRefusalMaxRetries: z.unknown().optional(),
});
const createRunInput = z.strictObject({
  id: nonBlank(100),
  request: z.string().max(REQUEST_TEXT_MAX_CHARS),
  expectedRevision: nonBlank(100).nullable(),
  expectedSettingsRevision: z.int().min(1).max(1e9),
  idempotencyKey: nonBlank(120),
  expectedProfileRevision: z.int().min(1).max(1e9).optional(),
  loreContextReset: z.boolean().optional(),
  requestImages: z.unknown().optional(),
});
const retryRunInput = z.strictObject({
  id: nonBlank(100),
  idempotencyKey: nonBlank(120),
  request: z.string().max(REQUEST_TEXT_MAX_CHARS).optional(),
  mode: z.enum(['replace', 'copy']).optional(),
});
const rejudgeRunInput = z.strictObject({
  id: nonBlank(100),
  idempotencyKey: nonBlank(120),
});
const editSourceInput = z.strictObject({
  id: nonBlank(100),
  text: nonBlank(2_000_000),
  expectedRevision: z.int().min(0),
});
const editTranslationInput = z.strictObject({
  id: nonBlank(100),
  text: nonBlank(2_000_000),
  expectedRevision: z.int().min(0),
  expectedSourceHash: nonBlank(64),
  expectedTextHash: nonBlank(64).optional(),
});

export type ExecutionRoutesOptions = {
  queue: TaskQueuePort & {
    attachRunController: (runId: string, controller: AbortController) => () => void;
  };
  titles: Pick<ChatTitleService, 'enroll' | 'cancel'>;
  publish: (chatId: string) => void;
  requireRequestModel: (snapshot: RunSnapshot) => void;
  requireJobModel: (id: string) => void;
  resolveCredential: ProviderExecutionOptions['resolveCredential'];
  executeCodex: ProviderExecutionOptions['executeCodex'];
  vertexRequestTier?: ProviderExecutionOptions['vertexRequestTier'];
};

export function executionRoutes(
  app: FastifyInstance,
  store: Store,
  options: ExecutionRoutesOptions
) {
  const { queue, titles, publish, requireRequestModel, requireJobModel } = options;

  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/chats/:id/sources/:sourceId/risu-action',
      cache: 'no-store-refusals',
    },
    async (_input, request) => {
      const { id, sourceId } = request.params as { id: string; sourceId: string };
      const controller = new AbortController();
      let detach: (() => void) | undefined;
      try {
        const result = await withRisuFailureCode(
          () =>
            applyNativeRisuAction(store, id, sourceId, request.body, {
              signal: controller.signal,
              createHost: (runId, snapshot, usage) => {
                detach = queue.attachRunController(runId, controller);
                publish(id);
                return createNativeRisuHost(
                  store,
                  runId,
                  snapshot,
                  usage,
                  {
                    resolveCredential: options.resolveCredential,
                    executeCodex: options.executeCodex,
                    vertexRequestTier: options.vertexRequestTier,
                  },
                  'user-action'
                );
              },
            }),
          'action'
        );
        publish(id);
        return result;
      } finally {
        detach?.();
      }
    }
  );

  registerRawRoute(
    app,
    { method: 'POST', url: '/api/chats/:id/package-start', cache: 'no-store-refusals' },
    (_input, request) => {
      const id = (request.params as { id: string }).id;
      const result = createPackageStart(store, id, request.body, queue);
      if (result.created) {
        publish(id);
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
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/chats/:id/activity-acknowledgements',
      cache: 'no-store-refusals',
      input: idParam,
    },
    ({ id }) => ({ keys: acknowledgedActivities(store, id) })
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
  registerRawRoute(
    app,
    { method: 'POST', url: '/api/chats', cache: 'no-store-refusals' },
    (_input, request) => {
      const { chat, autoTitle } = createChat(store, request.body);
      if (autoTitle) titles.enroll(chat.id);
      return chat;
    }
  );
  registerRawRoute(
    app,
    {
      method: 'PATCH',
      url: '/api/chats/:id/title',
      cache: 'no-store-refusals',
      input: renameChatInput,
    },
    ({ id, title, expectedTitleRevision }) => {
      const chat = store.renameChat(id, title, expectedTitleRevision);
      titles.cancel(chat.id);
      publish(chat.id);
      return chat;
    }
  );
  registerRawRoute(
    app,
    { method: 'GET', url: '/api/chats/:id', cache: 'no-store-refusals', input: idParam },
    ({ id }) => store.detail(id)
  );
  registerRawRoute(
    app,
    { method: 'GET', url: '/api/chats/:id/reader', cache: 'revalidate' },
    (_input, request) =>
      readerDetail(
        store,
        (request.params as { id: string }).id,
        request.query as Record<string, string | undefined>
      )
  );
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/chats/:id/reader-runs',
      cache: 'no-store-refusals',
      input: idParam,
    },
    ({ id }) => readerRuns(store, id)
  );
  registerRawRoute(
    app,
    { method: 'GET', url: '/api/chats/:id/activities', cache: 'no-store-refusals' },
    (_input, request) =>
      readerActivities(
        store,
        (request.params as { id: string }).id,
        request.query as Record<string, string | undefined>
      )
  );
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/story-ui/preview',
      cache: 'no-store-refusals',
      bodyLimit: 2 * 1024 * 1024,
      input: storyUiPreviewInput,
    },
    ({ text: block, runId }) =>
      compileStoryUiBlocks(block, {
        resolveImage: runId
          ? storyUiAssetResolver(() => readStoredRunSnapshot(store, runId))
          : undefined,
      })
  );
  registerRawRoute(
    app,
    {
      method: 'PATCH',
      url: '/api/chats/:id/settings',
      cache: 'no-store-refusals',
      input: chatSettingsPatchInput,
    },
    ({ id, expectedSettingsRevision, ...settingsBody }) => {
      const chat = store.settings(
        id,
        expectedSettingsRevision,
        normalizeChatSettings(settingsBody)
      );
      publish(chat.id);
      return chat;
    }
  );
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/chats/:id/runs',
      cache: 'no-store-refusals',
      bodyLimit: 16 * 1024 * 1024,
      input: createRunInput,
    },
    async (
      {
        id,
        request: requestText,
        expectedRevision,
        expectedSettingsRevision,
        idempotencyKey,
        expectedProfileRevision,
        loreContextReset,
        requestImages,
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
  registerRawRoute(
    app,
    { method: 'GET', url: '/api/runs/:id', cache: 'no-store-refusals', input: idParam },
    ({ id }) => {
      const run = store.run(id);
      const rejection = /^HTTP_4\d\d$/u.test(String(run.error ?? ''))
        ? attemptRejection(store, 'run_id', run.id)
        : undefined;
      return rejection ? { ...run, rejection } : run;
    }
  );
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/runs/:id/retry',
      cache: 'no-store-refusals',
      bodyLimit: 16 * 1024 * 1024,
      input: retryRunInput,
    },
    ({ id, idempotencyKey, request: requestText, mode }, request) => {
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
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/runs/:id/rejudge',
      cache: 'no-store-refusals',
      input: rejudgeRunInput,
    },
    ({ id, idempotencyKey }, request) => {
      const result = store.candidate(id, idempotencyKey);
      if (result.created) {
        publish(result.run.chatId);
        queue.startRun(result.run.id);
      }
      return runResponse(request.headers.prefer, result.run);
    }
  );
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/runs/:id/cancel',
      cache: 'no-store-refusals',
      admission: 'always',
      input: idParam,
    },
    ({ id }, request) => {
      const run = store.finishRun(id, 'cancelled', 'Run cancelled');
      queue.abortRun(run.id, 'Run cancelled');
      publish(run.chatId);
      return runResponse(request.headers.prefer, run);
    }
  );
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/runs/:id/dismiss-reader',
      cache: 'no-store-refusals',
      input: idParam,
    },
    ({ id }) => {
      const result = dismissReaderRun(store, id);
      publish(result.chatId);
      return result;
    }
  );
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/jobs/:id/rejudge',
      cache: 'no-store-refusals',
      input: idParam,
    },
    ({ id }) => {
      const job = rejudgeTranslation(store, id);
      publish(job.chatId);
      queue.pumpJobs();
      return job;
    }
  );
  registerRawRoute(
    app,
    { method: 'POST', url: '/api/jobs/:id/retry', cache: 'no-store-refusals', input: idParam },
    ({ id }) => {
      const job = store.retryJob(id, requireJobModel);
      publish(job.chatId);
      queue.pumpJobs();
      return job;
    }
  );
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/jobs/:id/cancel',
      cache: 'no-store-refusals',
      admission: 'always',
      input: idParam,
    },
    ({ id }) => {
      const job = store.cancelJob(id);
      queue.abortJob(job.id, 'Job cancelled');
      publish(job.chatId);
      return job;
    }
  );
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/sources/:id/translation',
      cache: 'no-store-refusals',
      input: idParam,
    },
    ({ id }) => {
      const job = store.requestTranslation(id, requireJobModel);
      publish(job.chatId);
      queue.pumpJobs();
      return job;
    }
  );
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/sources/:id/retranslate',
      cache: 'no-store-refusals',
      input: idParam,
    },
    ({ id }) => {
      const job = store.retranslate(id, requireJobModel);
      publish(job.chatId);
      queue.pumpJobs();
      return job;
    }
  );
  registerRawRoute(
    app,
    { method: 'PATCH', url: '/api/sources/:id/scene-context', cache: 'no-store-refusals' },
    (_input, request) => {
      const id = (request.params as { id: string }).id;
      const result = updateSceneContext(store, id, request.body);
      queue.onSceneUpdated(id);
      return result;
    }
  );
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/sources/:id/versions',
      cache: 'no-store-refusals',
      input: idParam,
    },
    ({ id }) => sourceVersions(store, id)
  );
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/sources/:id/translation/versions',
      cache: 'no-store-refusals',
      input: idParam,
    },
    ({ id }) => translationVersions(store, id)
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
          vertexRequestTier: options.vertexRequestTier,
          signal: disconnected.signal,
        });
      } finally {
        reply.raw.off('close', onClose);
      }
    }
  );
  registerEndpoint(
    app,
    readerEndpoints.saveSourceMemo,
    readerOperations.saveSourceMemo,
    ({ sourceId, memo }) => {
      const result = setSceneMemo(store, sourceId, { memo });
      publish(result.chatId);
      return result;
    }
  );
  registerRawRoute(
    app,
    {
      method: 'PUT',
      url: '/api/sources/:id/text',
      cache: 'no-store-refusals',
      bodyLimit: 8 * 1024 * 1024,
      input: editSourceInput,
    },
    ({ id, text, expectedRevision }) => {
      const source = store.editSource(id, {
        text: compileEditedSourceText(store, id, text).text,
        expectedRevision,
      });
      queue.onSceneUpdated(source.id);
      return source;
    }
  );
  registerRawRoute(
    app,
    {
      method: 'PUT',
      url: '/api/sources/:id/translation',
      cache: 'no-store-refusals',
      bodyLimit: 8 * 1024 * 1024,
      input: editTranslationInput,
    },
    ({ id, text, expectedRevision, expectedSourceHash, expectedTextHash }) => {
      const job = store.editTranslation(id, {
        text: compileEditedSourceText(store, id, text).text,
        expectedRevision,
        expectedSourceHash,
        ...(expectedTextHash === undefined ? {} : { expectedTextHash }),
      });
      queue.onSceneUpdated(job.sourceRevision);
      return job;
    }
  );
}
