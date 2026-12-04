import type { FastifyInstance } from 'fastify';
import type { HelperEditor, HelperScope } from '../../core/helper.js';
import type { HelperRuntime } from './helper-runtime.js';
import { readHelperActivity } from './helper-activity.js';
import { readHelperContextState } from './helper-context.js';
import { parseHelperReferencePointers, searchHelperReferences } from './helper-references.js';
import { readHelperTaskResults } from './helper-task-results.js';
import { markHelperConversationRead } from './helper-read-state.js';
import { HttpError, record } from '../request-validation.js';
import { helperEndpoints } from '#contracts';
import { helperOperations } from '#contracts/operations';
import { registerEndpoint } from '../endpoint.js';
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
  registerEndpoint(
    app,
    helperEndpoints.readConversationView,
    helperOperations.readConversationView,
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
  registerEndpoint(
    app,
    helperEndpoints.searchReferences,
    helperOperations.searchReferences,
    ({ id, q }) => {
      const conversation = store.conversation(id);
      const query = q ? q.slice(0, 120) : '';
      return searchHelperReferences(runtime.store, conversation.scope, query);
    }
  );
  registerEndpoint(
    app,
    helperEndpoints.listMessages,
    helperOperations.listMessages,
    ({ id, before }) => store.messages(id, before)
  );
  registerEndpoint(app, helperEndpoints.listTasks, helperOperations.listTasks, ({ id, before }) =>
    store.taskSummaries(id, before)
  );
  registerEndpoint(
    app,
    helperEndpoints.sendMessage,
    helperOperations.sendMessage,
    async (input) => {
      const references =
        input.references === undefined ? undefined : parseHelperReferencePointers(input.references);
      let editor: HelperEditor | undefined;
      if (input.editor !== undefined) {
        const raw = input.editor;
        editor = {
          targetId: raw.targetId,
          revision: raw.revision,
          title: raw.title,
          kind: raw.kind,
          ...(raw.source ? { source: raw.source } : {}),
          ...(raw.location
            ? {
                location: {
                  path: raw.location.path,
                  ...(raw.location.label === undefined ? {} : { label: raw.location.label }),
                },
              }
            : {}),
          ...(raw.focus === undefined ? {} : { focus: editorFocus(raw.focus) }),
          ...(raw.model === undefined
            ? {}
            : {
                model: record(raw.model) as import('../../core/resource-editing.js').ResourceModel,
              }),
        };
      }
      return publicTask(
        await runtime.enqueueWithAttachments(
          input.id,
          input.requestKey,
          input.text,
          editor,
          input.selection,
          input.retryOf,
          input.outline,
          { images: requestImageUploads(input.images), files: requestFileUploads(input.files) },
          true,
          {
            confirmations: input.confirmations,
            declinedConfirmations: input.declinedConfirmations,
            references,
            resume: input.resume === true,
          }
        )
      );
    }
  );
  registerEndpoint(app, helperEndpoints.readTask, helperOperations.readTask, ({ id }) =>
    store.taskSummary(id)
  );
  registerEndpoint(
    app,
    helperEndpoints.readTaskActivity,
    helperOperations.readTaskActivity,
    ({ id }) => readHelperActivity(runtime.store, id)
  );
  registerEndpoint(
    app,
    helperEndpoints.readTaskResults,
    helperOperations.readTaskResults,
    ({ id }) => readHelperTaskResults(runtime.store, id)
  );
  registerEndpoint(app, helperEndpoints.cancelTask, helperOperations.cancelTask, ({ id }) =>
    publicTask(runtime.cancel(id))
  );
  registerEndpoint(
    app,
    helperEndpoints.listConversationEvents,
    helperOperations.listConversationEvents,
    ({ id, after = 0 }) => store.events(id, after, 'updates')
  );
}
