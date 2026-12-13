import { MAINTENANCE_CLOSED, type MaintenanceStatus, selfHostEndpoints } from '#contracts';
import { selfHostOperations } from '#contracts/operations';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError } from '../app-errors.js';
import { registerEndpoint } from '../endpoint.js';
import { HttpError } from '../request-validation.js';
import type { Store } from '../store.js';

export type MaintenanceState = Omit<MaintenanceStatus, 'forcedClosed'>;
type Row = Record<string, unknown> & { status: MaintenanceState['status'] };
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function initMaintenance(store: Store) {
  if (!store.db.prepare('SELECT 1 FROM maintenance WHERE id=1').get())
    store.db
      .prepare('INSERT INTO maintenance VALUES(1,0,?,NULL,?)')
      .run('open', new Date().toISOString());
}

export function maintenanceState(store: Store): MaintenanceState {
  const row = store.db.prepare('SELECT * FROM maintenance WHERE id=1').get() as Row;
  return {
    status: row.status,
    epoch: Number(row.epoch),
    ...(typeof row.reason === 'string' && row.reason ? { reason: row.reason } : {}),
    updatedAt: String(row.updated_at),
  };
}

export function setMaintenance(
  store: Store,
  next: { closed: boolean; reason?: string }
): MaintenanceState {
  return store.transaction(() => {
    const current = maintenanceState(store);
    if (next.closed === (current.status === 'closed')) return current;
    const epoch = next.closed ? current.epoch + 1 : current.epoch;
    store.db
      .prepare('UPDATE maintenance SET epoch=?,status=?,reason=?,updated_at=? WHERE id=1')
      .run(
        epoch,
        next.closed ? 'closed' : 'open',
        next.closed ? (next.reason ?? null) : null,
        new Date().toISOString()
      );
    return maintenanceState(store);
  });
}

export function maintenanceStatus(store: Store, forcedClosed: boolean): MaintenanceStatus {
  const current = maintenanceState(store);
  return {
    ...(forcedClosed && current.status === 'open'
      ? { ...current, status: 'closed' as const, reason: 'MAINTENANCE_BOOT' }
      : current),
    forcedClosed,
  };
}

export const admissionOpen = (store: Store, forcedClosed: boolean): boolean =>
  !forcedClosed && maintenanceState(store).status === 'open';

export function maintenanceRoutes(
  app: FastifyInstance,
  store: Store,
  options: { forcedClosed: boolean; activeWork: () => number; onOpen?: () => void }
) {
  const state = () => maintenanceStatus(store, options.forcedClosed);
  type WritePhase = 'parsing' | 'handler' | 'sending';
  const writes = new Map<FastifyRequest, { phase: WritePhase; detach: () => void }>();
  const activeWork = () => options.activeWork() + writes.size;
  const release = (request: FastifyRequest) => {
    const entry = writes.get(request);
    if (!entry) return;
    writes.delete(request);
    entry.detach();
  };
  app.addHook('onRequest', async (request, reply) => {
    if (!MUTATING.has(request.method) || request.routeOptions.config.admission === 'always') return;
    if (!admissionOpen(store, options.forcedClosed)) throw new AppError(503, MAINTENANCE_CLOSED);
    if (request.raw.aborted || (request.raw.destroyed && !request.raw.complete)) return;
    const entry = { phase: 'parsing' as WritePhase, detach: () => {} };
    const onClose = () => {
      if (entry.phase === 'sending') {
        release(request);
      } else if (entry.phase === 'parsing' && (request.raw.aborted || !request.raw.complete)) {
        release(request);
      }
    };
    request.raw.once('aborted', onClose);
    request.raw.once('close', onClose);
    reply.raw.once('close', onClose);
    entry.detach = () => {
      request.raw.off('aborted', onClose);
      request.raw.off('close', onClose);
      reply.raw.off('close', onClose);
    };
    writes.set(request, entry);
  });
  app.addHook('preHandler', async (request) => {
    const entry = writes.get(request);
    if (entry) entry.phase = 'handler';
  });
  app.addHook('onSend', async (request, reply, payload) => {
    // Fastify skips onResponse when reply.raw closed before finish; wait for onSend so in-flight handlers finish first.
    const entry = writes.get(request);
    if (entry) {
      entry.phase = 'sending';
      if (reply.raw.destroyed || reply.raw.closed || reply.raw.writableEnded) {
        release(request);
      }
    }
    return payload;
  });
  app.addHook('onResponse', async (request) => {
    release(request);
  });
  app.addHook('onError', async (request) => {
    release(request);
  });
  registerEndpoint(
    app,
    selfHostEndpoints.readMaintenance,
    selfHostOperations.readMaintenance,
    () => ({ ...state(), activeWork: activeWork() })
  );
  registerEndpoint(
    app,
    selfHostEndpoints.setMaintenance,
    selfHostOperations.setMaintenance,
    (input) => {
      const { status, reason } = input;
      if (status === 'open' && options.forcedClosed) throw new HttpError(409, 'MAINTENANCE_BOOT');
      const wasClosed = state().status === 'closed';
      const next = setMaintenance(store, {
        closed: status === 'closed',
        ...(reason === undefined ? {} : { reason }),
      });
      if (wasClosed && next.status === 'open') options.onOpen?.();
      return { ...state(), ...next, activeWork: activeWork() };
    }
  );
}
