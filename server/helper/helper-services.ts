import { SOURCE_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import type { RunSnapshot } from '../../core/types.js';
import type { ChatTitleService } from '../chat/chat-title.js';
import type { TaskQueuePort } from '../execution/task-runtime.js';
import { cancelIllustration, retryIllustration } from '../illustration/illustrations.js';
import type { ConnectionTestRunner } from '../providers/provider-connection-test.js';
import { HttpError, number, record, text } from '../request-validation.js';
import { prepareNativeRisuReadOnly } from '../risu/risu-native-readonly.js';
import type { Store } from '../store.js';
import { prepareInputContext } from '../story/context-compaction.js';
import { contextFailureCode } from '../story/context-failure.js';
import type { HelperServices } from './agent-action-types.js';
import { helperWritingSnapshot } from './helper-request-builder.js';
import type { HelperRuntime } from './helper-runtime.js';
import { recordHelperTaskResult } from './helper-task-results.js';
import {
  cancelHelperTask,
  inspectHelperTask,
  listHelperTasks,
  retryHelperTask,
} from './helper-task-tools.js';

export type HelperServicesOptions = {
  store: Store;
  queue: TaskQueuePort;
  getHelper: () => HelperRuntime;
  connectionTests: ConnectionTestRunner;
  titles: Pick<ChatTitleService, 'enroll'>;
  publish: (chatId: string) => void;
  onChatDeleted: (chatId: string) => void;
  requireModel: (target: unknown, role: string) => void;
  requireRequestModel: (snapshot: RunSnapshot) => void;
  requireJobModel: (id: string) => void;
};

export function createHelperServices({
  store,
  queue,
  getHelper,
  connectionTests,
  titles,
  publish,
  onChatDeleted,
  requireModel,
  requireRequestModel,
  requireJobModel,
}: HelperServicesOptions): HelperServices {
  return {
    connectionTests,
    sceneUpdated: (sourceId) => queue.onSceneUpdated(sourceId),
    chatChanged: publish,
    chatCreated: (chatId, autoTitle) => {
      if (autoTitle) titles.enroll(chatId);
      publish(chatId);
    },
    chatDeleted: onChatDeleted,
    story: {
      requireRunModel: requireRequestModel,
      requireTranslationModel: requireJobModel,
      started: (work) => {
        if ('run' in work) {
          publish(work.run.chatId);
          queue.startRun(work.run.id);
        } else {
          publish(work.job.chatId);
          queue.pumpJobs();
        }
      },
    },
    illustrationsUpdated: (chatId, queued) => {
      publish(chatId);
      if (queued) queue.pumpIllustrations();
    },
    task: (task, action, args, operationId) => {
      const helper = getHelper();
      if (action === 'list') {
        return listHelperTasks(store, args, {
          taskId: task.id,
          chatId: task.snapshot.scope.kind === 'chat' ? task.snapshot.scope.chatId : null,
        });
      }
      if (action === 'inspect') {
        return inspectHelperTask(store, args, { taskId: task.id, chatId: null });
      }
      const afterCommit: (() => void)[] = [];
      const actions = {
        cancelRun: (id: string) => {
          const run = store.finishRun(id, 'cancelled', 'Run cancelled');
          afterCommit.push(() => {
            queue.abortRun(id, 'Run cancelled');
            publish(run.chatId);
          });
        },
        retryRun: (id: string, key: string) => {
          const result = store.retryRun(id, key, (snapshot) =>
            requireModel(snapshot.profile?.models.main, 'main')
          );
          if (result.created) {
            afterCommit.push(() => {
              publish(result.run.chatId);
              queue.startRun(result.run.id);
            });
          }
          return { id: result.run.id };
        },
        cancelJob: (id: string) => {
          const job = store.cancelJob(id);
          afterCommit.push(() => {
            queue.abortJob(id, 'Job cancelled');
            publish(job.chatId);
          });
        },
        retryJob: (id: string) => {
          const job = store.retryJob(id, requireJobModel);
          afterCommit.push(() => {
            publish(job.chatId);
            queue.pumpJobs();
          });
          return { id: job.id };
        },
        cancelIllustration: (id: string) => {
          const job = cancelIllustration(store, id);
          afterCommit.push(() => {
            queue.abortIllustration(id, 'Illustration cancelled');
            publish(job.chatId);
          });
        },
        retryIllustration: (id: string) => {
          const job = retryIllustration(store, id);
          afterCommit.push(() => {
            publish(job.chatId);
            queue.pumpIllustrations();
          });
        },
        cancelHelper: (id: string) => {
          helper.workspace.cancel(id);
          afterCommit.push(() => {
            helper.cancel(id);
          });
        },
        retryHelper: (id: string, key: string) => {
          const previous = helper.workspace.task(id);
          const retried = helper.enqueue(
            previous.conversationId,
            key,
            previous.request,
            previous.snapshot.editor,
            previous.snapshot.selection,
            previous.id,
            previous.snapshot.outlineTarget,
            false
          );
          afterCommit.push(() => {
            queue.pumpHelper();
          });
          return { id: retried.id };
        },
      };
      const result = helper.workspace.operation(
        task.id,
        `${task.id}:${operationId}`,
        { name: 'task_control', action, args },
        () =>
          action === 'cancel'
            ? cancelHelperTask(store, task, args, actions)
            : retryHelperTask(store, task, args, operationId, actions)
      );
      for (const effect of afterCommit) effect();
      return result;
    },
    context: async (task, action, args, hooks, operationId) => {
      const helper = getHelper();
      const scope = task.snapshot.scope;
      if (scope.kind !== 'chat') throw new HttpError(403, 'CHAT_SCOPE_REQUIRED');
      const key = `helper:${task.id}:${operationId}`;
      const base = {
        expectedHeadRevision: task.snapshot.writing!.parentRevision,
        idempotencyKey: key,
      };
      if (action === 'notes_write') {
        const receiptId = `${task.id}:${operationId}`;
        return helper.workspace.operation(
          task.id,
          receiptId,
          { name: 'context_notes', action, args },
          () => {
            const noteBody = args.body !== undefined ? record(args.body) : record(args);
            const saved = store.story.notes.write(scope.chatId, {
              ...noteBody,
              ...base,
              author: '사용자 도우미 요청',
            });
            recordHelperTaskResult(helper.workspace, task, {
              receiptId,
              operation: 'notes.write',
              requestedTargets: 1,
              targets: [
                {
                  kind: 'notes',
                  id: scope.chatId,
                  chatId: scope.chatId,
                  title: store.chat(scope.chatId).title,
                  revision: saved.revision,
                },
              ],
            });
            return saved;
          }
        );
      }
      const snapshot = await prepareNativeRisuReadOnly(
        helperWritingSnapshot(store, scope.chatId),
        'context'
      );
      hooks.signal.throwIfAborted();
      if (action === 'summary_edit') {
        return helper.workspace.operation(
          task.id,
          `${task.id}:${operationId}`,
          { name: 'context_notes', action, args },
          () =>
            store.context.edit(
              scope.chatId,
              {
                ...base,
                expectedRevision: number(args.expectedRevision, 'context revision', 0),
                summary: text(args.summary, 'summary', SOURCE_TEXT_MAX_CHARS),
              },
              snapshot
            )
        );
      }
      const job = store.context.schedule(
        scope.chatId,
        { ...base, expectedRevision: number(args.expectedRevision, 'context revision', 0) },
        snapshot
      );
      if (job.status !== 'queued') return job;
      if (!job.snapshot) throw new HttpError(409, 'CONTEXT_INPUT_MISSING');
      const input = job.snapshot;
      if (!store.context.start(job.id)) return store.context.job(job.id);
      try {
        const remaining =
          task.snapshot.limits.totalCalls - helper.workspace.taskState(task.id).usage.modelCalls;
        const prepared = await prepareInputContext(
          {
            ...input,
            settings: {
              ...input.settings,
              maxCalls: Math.min(input.settings.maxCalls, remaining),
            },
          },
          {
            ...hooks,
            reason: 'manual',
            reserveCalls: 1,
            onResponseProgress: undefined,
            onProgress: () => {},
            onAttemptStart: async (wire) => {
              const attempt = await hooks.onAttemptStart(wire);
              store.db.prepare('INSERT INTO context_job_attempts VALUES(?,?)').run(job.id, attempt);
              return attempt;
            },
          },
          store.context.previous(input)
        );
        hooks.signal.throwIfAborted();
        return helper.workspace.operation(
          task.id,
          `${task.id}:${operationId}`,
          { name: 'context_notes', action, args },
          () => {
            const saved = store.context.finish(job.id, prepared.snapshot);
            if (saved.status !== 'completed') throw new HttpError(409, 'CONTEXT_JOB_NOT_RUNNING');
            return saved;
          }
        );
      } catch (error) {
        if (hooks.signal.aborted) store.context.cancel(scope.chatId, job.id);
        else store.context.fail(job.id, contextFailureCode(error));
        throw error;
      }
    },
  };
}
