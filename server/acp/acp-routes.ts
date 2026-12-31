import type { FastifyInstance } from 'fastify';
import { acpEndpoints } from '#contracts';
import { acpOperations, nonBlank } from '#contracts/operations';
import { z } from 'zod/v4';
import { acpScopeFromWire } from '../../core/acp.js';
import { AppError } from '../app-errors.js';
import { registerEndpoint, registerRawRoute } from '../endpoint.js';
import { HttpError } from '../request-validation.js';
import { readAcpSessionImage } from './acp-image-airlock.js';
import type { AcpRuntime } from './acp-runtime.js';

export const ACP_SESSION_IMAGE_ROUTE = '/api/acp/sessions/:id/images/:name';

export function acpRoutes(
  app: FastifyInstance,
  runtime: AcpRuntime,
  authenticated?: (cookie?: string) => boolean
): void {
  registerEndpoint(app, acpEndpoints.readStatus, acpOperations.readStatus, ({ quota }) =>
    runtime.status({ includeQuota: quota === '1' })
  );
  registerEndpoint(app, acpEndpoints.refreshQuota, acpOperations.refreshQuota, () =>
    runtime.refreshQuota()
  );
  registerEndpoint(app, acpEndpoints.reconnect, acpOperations.reconnect, () => runtime.reconnect());
  registerEndpoint(app, acpEndpoints.startLogin, acpOperations.startLogin, () =>
    runtime.startLogin()
  );
  registerEndpoint(app, acpEndpoints.completeLogin, acpOperations.completeLogin, ({ code }) =>
    runtime.completeLogin(code)
  );
  registerEndpoint(app, acpEndpoints.cancelLogin, acpOperations.cancelLogin, () =>
    runtime.cancelLogin()
  );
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
    runtime.createSession({ ...input, scope: acpScopeFromWire(input.scope) })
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
      url: ACP_SESSION_IMAGE_ROUTE,
      cache: 'no-store-refusals',
      input: z.strictObject({ id: nonBlank(120), name: nonBlank(200) }),
    },
    ({ id, name }, request, reply) => {
      if (authenticated && !authenticated(request.headers.cookie)) {
        throw new HttpError(401, 'Authentication required');
      }
      const exists = runtime.store.db.prepare('SELECT 1 FROM acp_sessions WHERE id=?').get(id);
      if (!exists) throw new AppError(404, 'ACP_SESSION_NOT_FOUND');
      const image = readAcpSessionImage(runtime.paths, id, name);
      return reply
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'private, max-age=3600')
        .type(image.mime)
        .send(image.bytes);
    }
  );
}
