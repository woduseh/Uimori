import type { FastifyInstance } from 'fastify';
import { z } from 'zod/v4';
import { nonBlank } from '#contracts/operations';
import type { RunSnapshot } from '../../core/types.js';
import type { ContextJob } from './context-store.js';
import { registerRawRoute } from '../endpoint.js';
import { HttpError, record } from '../request-validation.js';
import type { Store } from '../store.js';
import type { TaskQueuePort } from '../execution/task-runtime.js';

export type ContextRouteHooks = {
  queue: Pick<TaskQueuePort, 'startContextJob' | 'abortContextJob'>;
  snapshot: (chatId: string) => RunSnapshot | Promise<RunSnapshot>;
};

const chatIdParam = z.strictObject({ id: nonBlank(100) });
const contextJobParam = z.strictObject({ id: nonBlank(100), jobId: nonBlank(100) });

export function contextRoutes(app: FastifyInstance, store: Store, hooks: ContextRouteHooks) {
  const publicJob = ({ snapshot: _snapshot, ...job }: ContextJob) => job;
  const detail = (chatId: string) => store.context.detail(chatId);
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/chats/:id/context',
      cache: 'no-store-refusals',
      input: chatIdParam,
    },
    ({ id }) => detail(id)
  );
  registerRawRoute(
    app,
    {
      method: 'PUT',
      url: '/api/chats/:id/context/summary',
      cache: 'no-store-refusals',
      bodyLimit: 16 * 1024 * 1024,
    },
    async (_input, request) => {
      const chatId = (request.params as { id: string }).id;
      const body = record(request.body),
        snapshot = await hooks.snapshot(chatId);
      return store.context.edit(chatId, body, snapshot);
    }
  );
  registerRawRoute(
    app,
    { method: 'POST', url: '/api/chats/:id/context/compact', cache: 'no-store-refusals' },
    async (_input, request) => {
      const chatId = (request.params as { id: string }).id;
      const body = record(request.body),
        job = store.context.schedule(chatId, body, await hooks.snapshot(chatId));
      if (job.status === 'queued') hooks.queue.startContextJob(job.id);
      return publicJob(job);
    }
  );
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/chats/:id/context/jobs/:jobId',
      cache: 'no-store-refusals',
      input: contextJobParam,
    },
    ({ id, jobId }) => {
      const job = store.context.job(jobId, false);
      if (job.chatId !== id) throw new HttpError(404, 'Context job not found');
      return publicJob(job);
    }
  );
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/chats/:id/context/jobs/:jobId/cancel',
      cache: 'no-store-refusals',
      admission: 'always',
      input: contextJobParam,
    },
    ({ id, jobId }) => {
      const job = store.context.cancel(id, jobId);
      hooks.queue.abortContextJob(job.id, 'Context job cancelled');
      return publicJob(job);
    }
  );
  registerRawRoute(
    app,
    { method: 'POST', url: '/api/chats/:id/notes', cache: 'no-store-refusals' },
    (_input, request) =>
      store.story.notes.write((request.params as { id: string }).id, request.body)
  );
}
