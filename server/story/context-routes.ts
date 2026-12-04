import type { FastifyInstance } from 'fastify';
import { storyEndpoints } from '#contracts';
import { storyOperations } from '#contracts/operations';
import type { RunSnapshot } from '../../core/types.js';
import type { ContextJob } from './context-store.js';
import { registerEndpoint } from '../endpoint.js';
import { HttpError } from '../request-validation.js';
import type { Store } from '../store.js';
import type { TaskQueuePort } from '../execution/task-runtime.js';

export type ContextRouteHooks = {
  queue: Pick<TaskQueuePort, 'startContextJob' | 'abortContextJob'>;
  snapshot: (chatId: string) => RunSnapshot | Promise<RunSnapshot>;
};

export function contextRoutes(app: FastifyInstance, store: Store, hooks: ContextRouteHooks) {
  const publicJob = ({ snapshot: _snapshot, ...job }: ContextJob) => job;
  const detail = (chatId: string) => store.context.detail(chatId);
  registerEndpoint(app, storyEndpoints.readContext, storyOperations.readContext, ({ chatId }) =>
    detail(chatId)
  );
  registerEndpoint(
    app,
    storyEndpoints.editContextSummary,
    storyOperations.editContextSummary,
    async ({ chatId, ...body }) => store.context.edit(chatId, body, await hooks.snapshot(chatId))
  );
  registerEndpoint(
    app,
    storyEndpoints.compactContext,
    storyOperations.compactContext,
    async ({ chatId, ...body }) => {
      const job = store.context.schedule(chatId, body, await hooks.snapshot(chatId));
      if (job.status === 'queued') hooks.queue.startContextJob(job.id);
      return publicJob(job);
    }
  );
  registerEndpoint(
    app,
    storyEndpoints.readContextJob,
    storyOperations.readContextJob,
    ({ chatId, jobId }) => {
      const job = store.context.job(jobId, false);
      if (job.chatId !== chatId) throw new HttpError(404, 'Context job not found');
      return publicJob(job);
    }
  );
  registerEndpoint(
    app,
    storyEndpoints.cancelContextJob,
    storyOperations.cancelContextJob,
    ({ chatId, jobId }) => {
      const job = store.context.cancel(chatId, jobId);
      hooks.queue.abortContextJob(job.id, 'Context job cancelled');
      return publicJob(job);
    }
  );
  registerEndpoint(
    app,
    storyEndpoints.writeNote,
    storyOperations.writeNote,
    ({ chatId, ...body }) => store.story.notes.write(chatId, body)
  );
}
