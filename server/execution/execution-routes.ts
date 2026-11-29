import type { FastifyInstance } from 'fastify';
import { chatEndpoints, personalWorkspaceEndpoints, readerEndpoints } from '#contracts';
import {
  chatOperations,
  personalWorkspaceOperations,
  readerOperations,
} from '#contracts/operations';
import { registerEndpoint } from '../endpoint.js';
import { normalizeChatSettings } from '../../core/chat-settings.js';
import { REQUEST_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import type { ProviderExecutionOptions } from '../../core/transport.js';
import type { RunSnapshot } from '../../core/types.js';
import { acknowledgedActivities, acknowledgeActivities, activityFeed } from '../activity-feed.js';
import { createChat } from '../chat/chat-creation.js';
import type { ChatTitleService } from '../chat/chat-title.js';
import { composerRunSnapshot } from '../chat/composer-run.js';
import { createPackageStart } from '../library/package-start.js';
import { readerActivities, readerDetail, readerRuns } from '../chat/reader.js';
import {
  prepareRequestImages,
  releaseRequestImageUploads,
  requestImageUploads,
  storeRequestImages,
} from './request-images.js';
import { chatTitle, fields, HttpError, number, record, text } from '../request-validation.js';
import { withRisuFailureCode } from '../risu/risu-failure-code.js';
import { applyNativeRisuAction } from '../risu/risu-native-actions.js';
import { createNativeRisuHost } from '../risu/risu-native-host.js';
import { readStoredRunSnapshot, runResponse } from './run-projections.js';
import { dismissReaderRun } from './run-reader-state.js';
import { updateSceneContext } from '../chat/scene-context.js';
import { setSceneTitle } from '../chat/scene-titles.js';
import { setSceneMemo } from '../chat/scene-memos.js';
import { rejudgeTranslation, sourceVersions } from '../chat/source-editing.js';
import type { Store } from '../store.js';
import { compileStoryUiBlocks } from '../story/story-ui.js';
import { compileEditedSourceText, storyUiAssetResolver } from '../story/story-ui-assets.js';
import type { TaskQueuePort } from './task-runtime.js';

type RecordBody = Record<string, unknown>;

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

  app.post<{ Params: { id: string; sourceId: string } }>(
    '/api/chats/:id/sources/:sourceId/risu-action',
    async (request) => {
      const controller = new AbortController();
      let detach: (() => void) | undefined;
      try {
        const result = await withRisuFailureCode(
          () =>
            applyNativeRisuAction(store, request.params.id, request.params.sourceId, request.body, {
              signal: controller.signal,
              createHost: (runId, snapshot, usage) => {
                detach = queue.attachRunController(runId, controller);
                publish(request.params.id);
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
        publish(request.params.id);
        return result;
      } finally {
        detach?.();
      }
    }
  );

  app.post<{ Params: { id: string } }>('/api/chats/:id/package-start', async (request) => {
    const result = createPackageStart(store, request.params.id, request.body, queue);
    if (result.created) {
      publish(request.params.id);
      if (result.run?.status === 'queued') queue.startRun(result.run.id);
    }
    return result;
  });

  registerEndpoint(app, chatEndpoints.listChats, chatOperations.listChats, () => store.chats());
  registerEndpoint(
    app,
    personalWorkspaceEndpoints.readActivityFeed,
    personalWorkspaceOperations.readActivityFeed,
    () => activityFeed(store)
  );
  app.get<{ Params: { id: string } }>(
    '/api/chats/:id/activity-acknowledgements',
    async (request) => ({ keys: acknowledgedActivities(store, request.params.id) })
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
  app.post('/api/chats', async (request) => {
    const { chat, autoTitle } = createChat(store, request.body);
    if (autoTitle) titles.enroll(chat.id);
    return chat;
  });
  app.patch<{ Params: { id: string } }>('/api/chats/:id/title', async (request) => {
    const body = record(request.body);
    fields(body, ['title', 'expectedTitleRevision']);
    const chat = store.renameChat(
      request.params.id,
      chatTitle(body.title),
      number(body.expectedTitleRevision, 'title revision', 0)
    );
    titles.cancel(chat.id);
    publish(chat.id);
    return chat;
  });
  app.get<{ Params: { id: string } }>('/api/chats/:id', async (request) =>
    store.detail(request.params.id)
  );
  app.get<{ Params: { id: string }; Querystring: Record<string, string | undefined> }>(
    '/api/chats/:id/reader',
    async (request) => readerDetail(store, request.params.id, request.query)
  );
  app.get<{ Params: { id: string } }>('/api/chats/:id/reader-runs', async (request) =>
    readerRuns(store, request.params.id)
  );
  app.get<{ Params: { id: string }; Querystring: Record<string, string | undefined> }>(
    '/api/chats/:id/activities',
    async (request) => readerActivities(store, request.params.id, request.query)
  );
  app.post('/api/story-ui/preview', { bodyLimit: 2 * 1024 * 1024 }, async (request) => {
    const body = record(request.body);
    fields(body, ['text', 'runId']);
    const block = text(body.text, 'UI preview', 1_000_000, true);
    const runId = body.runId === undefined ? undefined : text(body.runId, 'run ID', 200);
    return compileStoryUiBlocks(block, {
      resolveImage: runId
        ? storyUiAssetResolver(() => readStoredRunSnapshot(store, runId))
        : undefined,
    });
  });
  app.patch<{ Params: { id: string } }>('/api/chats/:id/settings', async (request) => {
    const body: RecordBody = record(request.body);
    fields(body, [
      'expectedSettingsRevision',
      'maxCalls',
      'autoTranslate',
      'storyUi',
      'storyUiStyle',
      'autoRefusalRetryEnabled',
      'autoRefusalMaxRetries',
    ]);
    const chat = store.settings(
      request.params.id,
      number(body.expectedSettingsRevision, 'settings revision', 1, 1e9),
      normalizeChatSettings(body)
    );
    publish(chat.id);
    return chat;
  });
  app.post<{ Params: { id: string } }>(
    '/api/chats/:id/runs',
    { bodyLimit: 16 * 1024 * 1024 },
    async (request) => {
      const body: RecordBody = record(request.body);
      fields(body, [
        'request',
        'expectedRevision',
        'expectedSettingsRevision',
        'idempotencyKey',
        'expectedProfileRevision',
        'loreContextReset',
        'requestImages',
      ]);
      const uploads = requestImageUploads(body.requestImages);
      if (body.loreContextReset !== undefined && typeof body.loreContextReset !== 'boolean')
        throw new HttpError(400, 'Invalid lore context reset');
      const command = {
        ...(body.loreContextReset !== undefined
          ? { loreContextReset: body.loreContextReset as boolean }
          : {}),
        request: text(body.request, 'request', REQUEST_TEXT_MAX_CHARS, uploads.length > 0),
        ...(uploads.length
          ? { requestImages: uploads.map(({ sha256, name }) => ({ sha256, name })) }
          : {}),
        expectedRevision:
          body.expectedRevision === null
            ? null
            : text(body.expectedRevision, 'source revision', 100),
        expectedSettingsRevision: number(
          body.expectedSettingsRevision,
          'settings revision',
          1,
          1e9
        ),
        idempotencyKey: text(body.idempotencyKey, 'idempotency key', 120),
        ...(body.expectedProfileRevision !== undefined
          ? {
              expectedProfileRevision: number(
                body.expectedProfileRevision,
                'profile revision',
                1,
                1e9
              ),
            }
          : {}),
      };
      const previous = store.findRunByCommand(request.params.id, command);
      if (previous) {
        releaseRequestImageUploads(store, uploads);
        return runResponse(request.headers.prefer, previous);
      }
      store.assertRunAdmission(request.params.id, command);
      const prepared = await prepareRequestImages(store, uploads);
      const result = store.transaction(() => {
        const prior = store.findRunByCommand(request.params.id, command);
        if (prior) return { run: prior, created: false };
        storeRequestImages(store, prepared);
        return store.createRunInTransaction(request.params.id, command, (chat) => {
          const snapshot = composerRunSnapshot(store, chat, command.request, prepared.images);
          requireRequestModel(snapshot);
          return snapshot;
        });
      });
      releaseRequestImageUploads(store, uploads);
      if (result.created) {
        publish(request.params.id);
        if (result.run.status === 'queued') queue.startRun(result.run.id);
      }
      return runResponse(request.headers.prefer, result.run);
    }
  );
  app.get<{ Params: { id: string } }>('/api/runs/:id', async (request) =>
    store.run(request.params.id)
  );
  app.post<{ Params: { id: string } }>(
    '/api/runs/:id/retry',
    { bodyLimit: 16 * 1024 * 1024 },
    async (request) => {
      const body = record(request.body);
      fields(body, ['idempotencyKey', 'request', 'mode']);
      if (body.mode !== undefined && body.mode !== 'replace' && body.mode !== 'copy')
        throw new HttpError(400, 'Invalid retry mode');
      const result = store.retryRun(
        request.params.id,
        text(body.idempotencyKey, 'idempotency key', 120),
        requireRequestModel,
        body.request === undefined
          ? undefined
          : text(
              body.request,
              'request',
              REQUEST_TEXT_MAX_CHARS,
              !!readStoredRunSnapshot(store, request.params.id).requestImages?.length
            ),
        body.mode as 'replace' | 'copy' | undefined
      );
      if (result.created) {
        publish(result.run.chatId);
        queue.startRun(result.run.id);
      }
      return runResponse(request.headers.prefer, result.run);
    }
  );
  app.post<{ Params: { id: string } }>('/api/runs/:id/rejudge', async (request) => {
    const body = record(request.body);
    fields(body, ['idempotencyKey']);
    const result = store.candidate(
      request.params.id,
      text(body.idempotencyKey, 'idempotency key', 120)
    );
    if (result.created) {
      publish(result.run.chatId);
      queue.startRun(result.run.id);
    }
    return runResponse(request.headers.prefer, result.run);
  });
  app.post<{ Params: { id: string } }>('/api/runs/:id/cancel', async (request) => {
    const run = store.finishRun(request.params.id, 'cancelled', 'Run cancelled');
    queue.abortRun(run.id, 'Run cancelled');
    publish(run.chatId);
    return runResponse(request.headers.prefer, run);
  });
  app.post<{ Params: { id: string } }>('/api/runs/:id/dismiss-reader', async (request) => {
    fields(record(request.body ?? {}), []);
    const result = dismissReaderRun(store, request.params.id);
    publish(result.chatId);
    return result;
  });
  app.post<{ Params: { id: string } }>('/api/jobs/:id/rejudge', async (request) => {
    fields(record(request.body ?? {}), []);
    const job = rejudgeTranslation(store, request.params.id);
    publish(job.chatId);
    queue.pumpJobs();
    return job;
  });
  app.post<{ Params: { id: string } }>('/api/jobs/:id/retry', async (request) => {
    const body: RecordBody = record(request.body ?? {});
    fields(body, []);
    const job = store.retryJob(request.params.id, requireJobModel);
    publish(job.chatId);
    queue.pumpJobs();
    return job;
  });
  app.post<{ Params: { id: string } }>('/api/jobs/:id/cancel', async (request) => {
    const job = store.cancelJob(request.params.id);
    queue.abortJob(job.id, 'Job cancelled');
    publish(job.chatId);
    return job;
  });
  app.post<{ Params: { id: string } }>('/api/sources/:id/translation', async (request) => {
    const body: RecordBody = record(request.body ?? {});
    fields(body, []);
    const job = store.requestTranslation(request.params.id, requireJobModel);
    publish(job.chatId);
    queue.pumpJobs();
    return job;
  });
  app.post<{ Params: { id: string } }>('/api/sources/:id/retranslate', async (request) => {
    const body: RecordBody = record(request.body ?? {});
    fields(body, []);
    const job = store.retranslate(request.params.id, requireJobModel);
    publish(job.chatId);
    queue.pumpJobs();
    return job;
  });
  app.patch<{ Params: { id: string } }>('/api/sources/:id/scene-context', async (request) => {
    const result = updateSceneContext(store, request.params.id, request.body);
    queue.onSceneUpdated(request.params.id);
    return result;
  });
  app.get<{ Params: { id: string } }>('/api/sources/:id/versions', async (request) =>
    sourceVersions(store, request.params.id)
  );
  app.patch<{ Params: { id: string } }>('/api/sources/:id/title', async (request) => {
    const result = setSceneTitle(store, request.params.id, request.body);
    publish(result.chatId);
    return result;
  });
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
  app.put<{ Params: { id: string } }>(
    '/api/sources/:id/text',
    { bodyLimit: 8 * 1024 * 1024 },
    async (request) => {
      const body: RecordBody = record(request.body);
      fields(body, ['text', 'expectedRevision']);
      const source = store.editSource(request.params.id, {
        text: compileEditedSourceText(
          store,
          request.params.id,
          text(body.text, 'source text', 2_000_000)
        ).text,
        expectedRevision: number(
          body.expectedRevision,
          'source edit revision',
          0,
          Number.MAX_SAFE_INTEGER
        ),
      });
      queue.onSceneUpdated(source.id);
      return source;
    }
  );
  app.put<{ Params: { id: string } }>(
    '/api/sources/:id/translation',
    { bodyLimit: 8 * 1024 * 1024 },
    async (request) => {
      const body: RecordBody = record(request.body);
      fields(body, ['text', 'expectedRevision', 'expectedSourceHash', 'expectedTextHash']);
      const job = store.editTranslation(request.params.id, {
        text: text(body.text, 'translation text', 2_000_000),
        expectedRevision: number(
          body.expectedRevision,
          'translation revision',
          0,
          Number.MAX_SAFE_INTEGER
        ),
        expectedSourceHash: text(body.expectedSourceHash, 'source hash', 64),
        ...(body.expectedTextHash === undefined
          ? {}
          : { expectedTextHash: text(body.expectedTextHash, 'translation hash', 64) }),
      });
      queue.onSceneUpdated(job.sourceRevision);
      return job;
    }
  );
}
