import type { FastifyInstance } from 'fastify';
import { acpEndpoints } from '#contracts';
import { acpOperations, nonBlank } from '#contracts/operations';
import { z } from 'zod/v4';
import { AppError } from '../app-errors.js';
import { registerEndpoint, registerRawRoute } from '../endpoint.js';
import type { AcpRuntime } from './acp-runtime.js';

export const ACP_SESSION_STREAM_ROUTE = '/api/acp/sessions/:id/stream';

export function acpRoutes(
  app: FastifyInstance,
  runtime: AcpRuntime,
  authenticated?: (cookie?: string) => boolean
): void {
  registerEndpoint(app, acpEndpoints.readStatus, acpOperations.readStatus, () => runtime.status());
  registerEndpoint(app, acpEndpoints.reconnect, acpOperations.reconnect, () => runtime.reconnect());
  registerEndpoint(
    app,
    acpEndpoints.updateInstructions,
    acpOperations.updateInstructions,
    ({ instructions }) => runtime.saveCustomInstructions(instructions)
  );
  registerEndpoint(app, acpEndpoints.listSessions, acpOperations.listSessions, (input) =>
    runtime.listSessions(input)
  );
  registerEndpoint(app, acpEndpoints.createSession, acpOperations.createSession, (input) =>
    runtime.createSession(input)
  );
  registerEndpoint(app, acpEndpoints.readSession, acpOperations.readSession, ({ id }) =>
    runtime.readSession(id)
  );
  registerEndpoint(app, acpEndpoints.updateSession, acpOperations.updateSession, (input) =>
    runtime.updateSession(input)
  );
  registerEndpoint(app, acpEndpoints.deleteSession, acpOperations.deleteSession, ({ id }) =>
    runtime.deleteSession(id)
  );
  registerEndpoint(app, acpEndpoints.sendMessage, acpOperations.sendMessage, (input) =>
    runtime.sendMessage(input)
  );
  registerEndpoint(app, acpEndpoints.cancelTurn, acpOperations.cancelTurn, ({ id }) =>
    runtime.cancelTurn(id)
  );
  registerEndpoint(app, acpEndpoints.respondPermission, acpOperations.respondPermission, (input) =>
    runtime.respondPermission(input)
  );

  registerRawRoute(
    app,
    {
      method: 'GET',
      url: ACP_SESSION_STREAM_ROUTE,
      cache: 'no-store-refusals',
      input: z.strictObject({ id: nonBlank(120) }),
    },
    ({ id }, request, reply) => {
      const exists = runtime.store.db.prepare('SELECT 1 FROM acp_sessions WHERE id=?').get(id);
      if (!exists) throw new AppError(404, 'ACP_SESSION_NOT_FOUND');
      reply.hijack();
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'X-Content-Type-Options': 'nosniff',
        'X-Accel-Buffering': 'no',
      });
      const isAuthorized = () => (authenticated ? authenticated(request.headers.cookie) : true);
      const write = (chunk: string) => {
        if (reply.raw.destroyed || reply.raw.writableEnded) return;
        if (!isAuthorized()) {
          reply.raw.end();
          return;
        }
        reply.raw.write(chunk);
      };
      let unsubscribe: (() => void) | undefined;
      try {
        unsubscribe = runtime.subscribe(id, (event) => {
          write(`event: acp\ndata: ${JSON.stringify(event)}\n\n`);
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'ACP_SESSION_NOT_FOUND';
        write(`event: acp\ndata: ${JSON.stringify({ type: 'turn.failed', error: message })}\n\n`);
        reply.raw.end();
        return;
      }
      const heartbeat = setInterval(() => {
        write('event: keepalive\ndata: 0\n\n');
      }, 15_000);
      heartbeat.unref();
      reply.raw.on('close', () => {
        clearInterval(heartbeat);
        unsubscribe?.();
      });
    }
  );
}
