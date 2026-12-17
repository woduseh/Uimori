import type { FastifyInstance } from 'fastify';
import { narrativeEndpoints as endpoints } from '#contracts';
import { narrativeOperations as operations } from '#contracts/operations';
import { registerEndpoint } from '../endpoint.js';
import type { Store } from '../store.js';
import { enrichTurnFrameWithPerspectives, inspectNarrativeEyes } from './narrative-context.js';
import type { NarrativeLedgerExtractorRunner } from './narrative-ledger-extractor-runner.js';
import { undoWriterWriteback } from './writer-writeback.js';

export function narrativeLedgerRoutes(
  app: FastifyInstance,
  store: Store,
  publish: (chatId: string) => void,
  extractor?: Pick<NarrativeLedgerExtractorRunner, 'extractNow'>
): void {
  registerEndpoint(app, endpoints.readLedger, operations.readLedger, ({ chatId, headRevision }) =>
    store.narrativeLedger.readReplayedState(chatId, headRevision)
  );
  registerEndpoint(
    app,
    endpoints.listSourceEvents,
    operations.listSourceEvents,
    ({ chatId, sourceId }) => ({
      chatId,
      sourceId,
      events: store.narrativeLedger.listSourceEvents(chatId, sourceId),
    })
  );
  registerEndpoint(
    app,
    endpoints.appendLedgerEvent,
    operations.appendLedgerEvent,
    ({ chatId, ...input }) => {
      const event = store.narrativeLedger.appendEvent(chatId, { ...input, origin: 'author' });
      publish(chatId);
      return { event };
    }
  );
  registerEndpoint(
    app,
    endpoints.updateLedgerEvent,
    operations.updateLedgerEvent,
    ({ chatId, eventId, ...patch }) => {
      const event = store.narrativeLedger.updateEvent(chatId, eventId, patch);
      publish(chatId);
      return { event };
    }
  );
  registerEndpoint(
    app,
    endpoints.deleteLedgerEvent,
    operations.deleteLedgerEvent,
    ({ chatId, eventId, onlyIfProposed }, request) => {
      const query = request.query as Record<string, unknown> | undefined;
      const queryOnlyProposed =
        query?.onlyProposed === '1' ||
        query?.onlyProposed === 'true' ||
        query?.onlyIfProposed === '1' ||
        query?.onlyIfProposed === 'true';
      const result = store.narrativeLedger.deleteEvent(chatId, eventId, {
        onlyIfProposed: Boolean(onlyIfProposed || queryOnlyProposed),
      });
      publish(chatId);
      return result;
    }
  );
  registerEndpoint(app, endpoints.readTurnFrame, operations.readTurnFrame, ({ chatId }) =>
    enrichTurnFrameWithPerspectives(store, store.narrativeLedger.readFrame(chatId))
  );
  registerEndpoint(
    app,
    endpoints.updateTurnFrame,
    operations.updateTurnFrame,
    ({ chatId, ...patch }) => {
      const frame = store.narrativeLedger.updateFrame(chatId, patch);
      publish(chatId);
      return enrichTurnFrameWithPerspectives(store, frame);
    }
  );
  registerEndpoint(
    app,
    endpoints.readNarrativeEyes,
    operations.readNarrativeEyes,
    ({ chatId, entityId, anchorSourceId }) =>
      inspectNarrativeEyes(store, {
        chatId,
        entityId,
        ...(anchorSourceId !== undefined ? { anchorSourceId } : {}),
      })
  );
  registerEndpoint(
    app,
    endpoints.undoWriterWriteback,
    operations.undoWriterWriteback,
    ({ chatId, sourceId }) => {
      const result = undoWriterWriteback(store, chatId, {
        ...(sourceId !== undefined ? { sourceId } : {}),
      });
      if (result.undone) publish(chatId);
      return result;
    }
  );
  if (extractor) {
    registerEndpoint(
      app,
      endpoints.extractLedgerEvents,
      operations.extractLedgerEvents,
      async ({ chatId, sourceId }, _request, reply) => {
        const disconnected = new AbortController();
        const onClose = () => {
          if (!reply.raw.writableEnded) disconnected.abort();
        };
        reply.raw.on('close', onClose);
        try {
          return await extractor.extractNow(chatId, {
            ...(sourceId !== undefined ? { sourceId } : {}),
            signal: disconnected.signal,
          });
        } finally {
          reply.raw.off('close', onClose);
        }
      }
    );
  }
}
