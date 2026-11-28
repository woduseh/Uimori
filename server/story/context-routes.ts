import type { FastifyInstance } from 'fastify';
import type { RunSnapshot } from '../../core/types.js';
import type { ContextJob } from './context-store.js';
import { HttpError, record } from '../request-validation.js';
import type { Store } from '../store.js';
import type { TaskQueuePort } from '../execution/task-runtime.js';

export type ContextRouteHooks = {
  queue: Pick<TaskQueuePort, 'startContextJob' | 'abortContextJob'>;
  snapshot: (chatId: string) => RunSnapshot | Promise<RunSnapshot>;
};

export function contextRoutes(app: FastifyInstance, store: Store, hooks: ContextRouteHooks) {
  const publicJob = ({ snapshot: _snapshot, ...job }: ContextJob) => job;
  const detail = (chatId: string) => store.context.detail(chatId);
  app.get<{ Params: { id: string } }>('/api/chats/:id/context', async (request) =>
    detail(request.params.id)
  );
  app.put<{ Params: { id: string } }>(
    '/api/chats/:id/context/summary',
    { bodyLimit: 16 * 1024 * 1024 },
    async (request) => {
      const body = record(request.body),
        snapshot = await hooks.snapshot(request.params.id);
      return store.context.edit(request.params.id, body, snapshot);
    }
  );
  app.post<{ Params: { id: string } }>('/api/chats/:id/context/compact', async (request) => {
    const body = record(request.body),
      job = store.context.schedule(
        request.params.id,
        body,
        await hooks.snapshot(request.params.id)
      );
    if (job.status === 'queued') hooks.queue.startContextJob(job.id);
    return publicJob(job);
  });
  app.get<{ Params: { id: string; jobId: string } }>(
    '/api/chats/:id/context/jobs/:jobId',
    async (request) => {
      const job = store.context.job(request.params.jobId, false);
      if (job.chatId !== request.params.id) throw new HttpError(404, 'Context job not found');
      return publicJob(job);
    }
  );
  app.post<{ Params: { id: string; jobId: string } }>(
    '/api/chats/:id/context/jobs/:jobId/cancel',
    async (request) => {
      const job = store.context.cancel(request.params.id, request.params.jobId);
      hooks.queue.abortContextJob(job.id, 'Context job cancelled');
      return publicJob(job);
    }
  );
  app.post<{ Params: { id: string } }>('/api/chats/:id/notes', async (request) =>
    store.story.notes.write(request.params.id, request.body)
  );
}
