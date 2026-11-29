import type { OutlineTarget } from '../../core/outline.js';
import type { FastifyInstance } from 'fastify';
import {
  HELPER_DECLINED_CALLS_LIMIT,
  type HelperScope,
  type HelperEditor,
} from '../../core/helper.js';
import type { HelperRuntime } from './helper-runtime.js';
import { readHelperActivity } from './helper-activity.js';
import { readHelperContextState } from './helper-context.js';
import { parseHelperReferencePointers, searchHelperReferences } from './helper-references.js';
import { readHelperTaskResults } from './helper-task-results.js';
import { markHelperConversationRead } from './helper-read-state.js';
import { fields, HttpError, number, record, text } from '../request-validation.js';
import { helperEndpoints } from '#contracts';
import { helperOperations, nonBlank, queryInt } from '#contracts/operations';
import { z } from 'zod/v4';
import { registerEndpoint, registerRawRoute } from '../endpoint.js';
import { REQUEST_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import { requestImageUploads } from '../execution/request-images.js';
import { requestFileUploads } from '../execution/request-files.js';
import { parseEditorFocus } from '../../core/editor-focus.js';

function editorFocus(value: unknown) {
  try {
    return parseEditorFocus(value);
  } catch (cause) {
    throw new HttpError(400, (cause as Error).message);
  }
}

export function helperRoutes(app: FastifyInstance, runtime: HelperRuntime) {
  const store = runtime.workspace;
  const publicTask = (task: ReturnType<typeof store.task>) => {
    const { snapshot, ...view } = task;
    return { ...view, modelTitle: snapshot.model.title };
  };
  const publicArtifact = (artifact: ReturnType<typeof store.artifact>) => artifact;
  registerEndpoint(
    app,
    helperEndpoints.listConversations,
    helperOperations.listConversations,
    (input) =>
      store.list(
        input.kind === 'chat' ? { kind: 'chat', chatId: input.chatId } : { kind: input.kind }
      )
  );
  const readScope = (scope: HelperScope): HelperScope => {
    if (scope.kind === 'chat') runtime.store.chat(scope.chatId);
    return scope;
  };
  registerEndpoint(
    app,
    helperEndpoints.openConversation,
    helperOperations.openConversation,
    ({ scope }) => store.open(readScope(scope))
  );
  registerEndpoint(
    app,
    helperEndpoints.createConversation,
    helperOperations.createConversation,
    ({ scope, requestKey, title }) => store.create(readScope(scope), `request:${requestKey}`, title)
  );
  registerEndpoint(
    app,
    helperEndpoints.readConversation,
    helperOperations.readConversation,
    ({ id }) => store.conversation(id)
  );
  const idParam = z.strictObject({ id: nonBlank(100) });
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/helper/conversations/:id/view',
      cache: 'no-store-refusals',
      input: idParam,
    },
    ({ id }) => {
      const eventCursor = store.latestEventSequence(id);
      return {
        eventCursor,
        conversation: store.conversation(id),
        messages: store.messages(id),
        tasks: store.taskSummaries(id),
        context: readHelperContextState(runtime.store, id, null),
      };
    }
  );
  registerEndpoint(
    app,
    helperEndpoints.updateConversation,
    helperOperations.updateConversation,
    ({ id, title, persona }) =>
      store.update(id, {
        ...(title === undefined ? {} : { title }),
        ...(persona === undefined ? {} : { persona }),
      })
  );
  registerEndpoint(
    app,
    helperEndpoints.markConversationRead,
    helperOperations.markConversationRead,
    ({ id, activityEventSeq }) => markHelperConversationRead(runtime.store, id, activityEventSeq)
  );
  registerEndpoint(
    app,
    helperEndpoints.deleteConversation,
    helperOperations.deleteConversation,
    ({ id }) => runtime.deleteConversation(id)
  );
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/helper/conversations/:id/references',
      cache: 'no-store-refusals',
      input: z.strictObject({ id: nonBlank(100), q: z.string().optional() }),
    },
    ({ id, q }) => {
      const conversation = store.conversation(id);
      const query = q ? q.slice(0, 120) : '';
      return searchHelperReferences(runtime.store, conversation.scope, query);
    }
  );
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/helper/conversations/:id/messages',
      cache: 'no-store-refusals',
      input: z.strictObject({ id: nonBlank(100), before: z.string().optional() }),
    },
    ({ id, before }) => store.messages(id, before)
  );
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/helper/conversations/:id/tasks',
      cache: 'no-store-refusals',
      input: z.strictObject({ id: nonBlank(100), before: z.string().optional() }),
    },
    ({ id, before }) => store.taskSummaries(id, before)
  );
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/helper/conversations/:id/messages',
      cache: 'no-store-refusals',
      bodyLimit: 48 * 1024 * 1024,
    },
    async (_input, request) => {
      const conversationId = (request.params as { id: string }).id;
      const body = record(request.body);
      fields(body, [
        'requestKey',
        'text',
        'editor',
        'selection',
        'retryOf',
        'resume',
        'outline',
        'references',
        'images',
        'files',
        'confirmations',
        'declinedConfirmations',
      ]);
      const references =
        body.references === undefined ? undefined : parseHelperReferencePointers(body.references);
      if (body.resume !== undefined && body.resume !== true)
        throw new HttpError(400, 'Invalid helper resume');
      if (
        body.confirmations !== undefined &&
        (!Array.isArray(body.confirmations) || body.confirmations.length > 16)
      )
        throw new HttpError(400, 'Invalid helper confirmations');
      const confirmations =
        body.confirmations === undefined
          ? undefined
          : (body.confirmations as unknown[]).map((id) => text(id, 'confirmation ID', 64));
      if (
        body.declinedConfirmations !== undefined &&
        (!Array.isArray(body.declinedConfirmations) ||
          body.declinedConfirmations.length > HELPER_DECLINED_CALLS_LIMIT)
      )
        throw new HttpError(400, 'Invalid declined helper confirmations');
      const declinedConfirmations =
        body.declinedConfirmations === undefined
          ? undefined
          : (body.declinedConfirmations as unknown[]).map((id) => text(id, 'confirmation ID', 64));
      let outline: OutlineTarget | undefined;
      if (body.outline !== undefined) {
        const selected = record(body.outline);
        fields(selected, ['nodeId', 'expectedRevision', 'purpose']);
        if (selected.purpose !== 'compose' && selected.purpose !== 'review')
          throw new HttpError(400, 'Invalid outline purpose');
        outline = {
          nodeId: selected.nodeId === null ? null : text(selected.nodeId, 'outline ID', 100),
          expectedRevision:
            selected.expectedRevision === null
              ? null
              : number(selected.expectedRevision, 'outline revision'),
          purpose: selected.purpose,
        };
      }
      let editor: HelperEditor | undefined;
      if (body.editor !== undefined) {
        const input = record(body.editor);
        fields(input, [
          'targetId',
          'revision',
          'title',
          'kind',
          'model',
          'source',
          'location',
          'focus',
        ]);
        const location = input.location === undefined ? undefined : record(input.location);
        if (location) {
          fields(location, ['path', 'label']);
          if (typeof location.path !== 'string' || !/^(\/|$)/u.test(location.path))
            throw new HttpError(400, 'Invalid editor location');
        }
        if (!['content', 'prompt-preset', 'prompt-workspace'].includes(input.kind))
          throw new HttpError(400, 'Invalid editor kind');
        if (input.source !== undefined && !['saved', 'unsaved'].includes(input.source))
          throw new HttpError(400, 'Invalid editor source');
        if (input.source === 'saved' && input.model !== undefined)
          throw new HttpError(400, 'A saved editor is sent by ID and revision, without a model');
        if (input.source === 'unsaved' && input.model === undefined)
          throw new HttpError(400, 'An unsaved editor needs its model');
        editor = {
          targetId: input.targetId === null ? null : text(input.targetId, 'resource ID', 100),
          revision: input.revision === null ? null : number(input.revision, 'revision'),
          title: text(input.title, 'editor title', 200, true),
          kind: input.kind,
          ...(input.source ? { source: input.source } : {}),
          ...(location
            ? {
                location: {
                  path: text(location.path, 'editor location', 1024, true),
                  ...(location.label === undefined
                    ? {}
                    : { label: text(location.label, 'editor location label', 200, true) }),
                },
              }
            : {}),
          ...(input.focus === undefined ? {} : { focus: editorFocus(input.focus) }),
          ...(input.model === undefined
            ? {}
            : {
                model: record(
                  input.model
                ) as import('../../core/resource-editing.js').ResourceModel,
              }),
        };
      }
      return publicTask(
        await runtime.enqueueWithAttachments(
          conversationId,
          text(body.requestKey, 'request key', 100),
          text(body.text, 'helper message', REQUEST_TEXT_MAX_CHARS, true),
          editor,
          body.selection === undefined
            ? undefined
            : (() => {
                const selection = record(body.selection);
                fields(selection, ['sourceId', 'sourceHash', 'text']);
                return {
                  sourceId: text(selection.sourceId, 'source ID', 100),
                  sourceHash: text(selection.sourceHash, 'source hash', 64),
                  text: text(selection.text, 'selected text', REQUEST_TEXT_MAX_CHARS),
                };
              })(),
          body.retryOf === undefined ? undefined : text(body.retryOf, 'retry task ID', 100),
          outline,
          { images: requestImageUploads(body.images), files: requestFileUploads(body.files) },
          true,
          {
            confirmations,
            declinedConfirmations,
            references,
            resume: body.resume === true,
          }
        )
      );
    }
  );
  registerRawRoute(
    app,
    { method: 'GET', url: '/api/helper/tasks/:id', cache: 'no-store-refusals', input: idParam },
    ({ id }) => store.taskSummary(id)
  );
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/helper/tasks/:id/activity',
      cache: 'no-store-refusals',
      input: idParam,
    },
    ({ id }) => readHelperActivity(runtime.store, id)
  );
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/helper/tasks/:id/results',
      cache: 'no-store-refusals',
      input: idParam,
    },
    ({ id }) => readHelperTaskResults(runtime.store, id)
  );
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/helper/tasks/:id/cancel',
      cache: 'no-store-refusals',
      admission: 'always',
      input: idParam,
    },
    ({ id }) => publicTask(runtime.cancel(id))
  );
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/helper/conversations/:id/events',
      cache: 'no-store-refusals',
      input: z.strictObject({
        id: nonBlank(100),
        after: queryInt(z.int().min(0)).optional(),
      }),
    },
    ({ id, after = 0 }) => store.events(id, after, 'updates')
  );
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/helper/artifacts/:id',
      cache: 'no-store-refusals',
      input: z.strictObject({
        id: nonBlank(100),
        revision: queryInt(z.int().min(1)).optional(),
      }),
    },
    ({ id, revision }) => publicArtifact(store.artifact(id, revision))
  );
}
