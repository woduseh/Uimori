import type { FastifyInstance } from 'fastify';
import type { Store } from './store.js';
import { personalWorkspaceEndpoints, type MaintenanceStatus } from '#contracts';
import { personalWorkspaceOperations } from '#contracts/operations';
import { registerEndpoint } from './endpoint.js';
import { HttpError } from './request-validation.js';
import { AppError } from './app-errors.js';
import { AccessSessions, AccessSessionRateLimitError } from './access-session.js';
import { ACP_INTERNAL_MCP_ROUTE, isLoopbackAddress, MCP_ROUTE } from './network-policy.js';
import { authorizeInternalMcpBearer } from './acp/internal-mcp.js';

export function registerAuthRoutes(
  app: FastifyInstance,
  store: Store,
  options: {
    accessToken?: string;
    mcpToken?: string;
    internalMcpToken?: string;
    publicOrigin?: string;
    onAuthChanged?: () => void;
    maintenance?: () => MaintenanceStatus;
  }
) {
  const sessions = new AccessSessions(store.db, options);
  const authenticated = (cookie?: string) => sessions.authenticated(cookie);
  app.addHook('onRequest', async (request, reply) => {
    // Fastify resolves percent-encoded paths before hooks, while request.url stays raw.
    // Authenticate the matched route so /%61pi/export cannot skip API protection.
    const rawPath = request.url.split('?')[0],
      routePath = request.routeOptions.url ?? rawPath;
    if (routePath === ACP_INTERNAL_MCP_ROUTE || rawPath === ACP_INTERNAL_MCP_ROUTE) {
      const remote = request.socket.remoteAddress;
      if (remote !== undefined && !isLoopbackAddress(remote)) {
        throw new HttpError(403, 'Internal MCP loopback required');
      }
      if (
        !options.internalMcpToken ||
        !authorizeInternalMcpBearer(request.headers.authorization, options.internalMcpToken)
      ) {
        reply.header('WWW-Authenticate', 'Bearer');
        throw new HttpError(401, 'Internal MCP authentication required');
      }
      return;
    }
    if (request.routeOptions.url === MCP_ROUTE) {
      try {
        sessions.authorizeMcp(request.headers.authorization);
      } catch (error) {
        if (error instanceof AccessSessionRateLimitError)
          reply.header('Retry-After', String(error.retryAfterSeconds));
        else reply.header('WWW-Authenticate', 'Bearer');
        throw error;
      }
      return;
    }
    if (
      (routePath.startsWith('/api/') || rawPath.startsWith('/api/')) &&
      routePath !== '/api/session' &&
      !authenticated(request.headers.cookie)
    )
      throw new HttpError(401, 'Authentication required');
  });
  registerEndpoint(
    app,
    personalWorkspaceEndpoints.readSession,
    personalWorkspaceOperations.readSession,
    (_input, request, reply) => {
      const renewal = sessions.renew(request.headers.cookie);
      if (renewal) reply.header('Set-Cookie', renewal);
      return {
        required: sessions.required,
        authenticated: authenticated(request.headers.cookie),
        ...(options.maintenance ? { maintenance: options.maintenance() } : {}),
      };
    }
  );
  registerEndpoint(
    app,
    personalWorkspaceEndpoints.loginSession,
    personalWorkspaceOperations.loginSession,
    ({ token }, request, reply) => {
      try {
        sessions.checkLoginAllowed();
        const trimmed = token.trim();
        if (!trimmed) throw new AppError(400, 'INVALID_REQUEST');
        const session = sessions.login(trimmed, request.headers.cookie);
        reply.header('Set-Cookie', session.cookie);
        return {
          required: sessions.required,
          authenticated: true,
          ...(options.maintenance ? { maintenance: options.maintenance() } : {}),
        };
      } catch (error) {
        if (error instanceof AccessSessionRateLimitError)
          reply.header('Retry-After', String(error.retryAfterSeconds));
        throw error;
      }
    }
  );
  registerEndpoint(
    app,
    personalWorkspaceEndpoints.logoutSession,
    personalWorkspaceOperations.logoutSession,
    (_input, request, reply) => {
      const cookie = sessions.logout(request.headers.cookie);
      options.onAuthChanged?.();
      reply.header('Set-Cookie', cookie);
      return { required: sessions.required, authenticated: !sessions.required };
    }
  );
  return {
    authenticated,
    sessionHash: (cookie?: string) => sessions.sessionHash(cookie),
    pruneExpired: () => sessions.pruneExpired(),
  };
}
