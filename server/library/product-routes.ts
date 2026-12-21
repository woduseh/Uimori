import { nativeRisuDraftPreview, nativeRisuPreview } from '../risu/risu-native-preview.js';
import { HttpError, record, text } from '../request-validation.js';
import { AppError } from '../app-errors.js';
import { chatDeletionRoutes } from '../chat/chat-deletion.js';
import { chatAssetRoutes } from '../chat/chat-asset-routes.js';
import { chatProfileRoutes } from '../chat/chat-profile-routes.js';
import {
  catalogEntryMetadata,
  googleGeminiModelEntry,
  vertexPublisherModelEntry,
} from '../../core/provider-catalog.js';
import { providerFetch, readProviderBody } from '../../core/provider-fetch.js';
import {
  libraryEndpoints,
  type MaintenanceStatus,
  personalWorkspaceEndpoints,
  promptEndpoints,
  providerEndpoints,
} from '#contracts';
import {
  libraryOperations,
  personalWorkspaceOperations,
  promptOperations,
  providerOperations,
} from '#contracts/operations';
import { registerEndpoint } from '../endpoint.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { isIP } from 'node:net';
import type { Store } from '../store.js';
import { AccessSessions, AccessSessionRateLimitError } from '../access-session.js';
import { chatForkRoutes } from '../chat/chat-fork.js';
import { sceneTreeRoutes } from '../chat/scene-tree.js';
import { workControlsRoutes } from '../chat/work-controls.js';
import { ACP_INTERNAL_MCP_ROUTE, isLoopbackAddress, MCP_ROUTE } from '../network-policy.js';
import { authorizeInternalMcpBearer } from '../acp/internal-mcp.js';
import { transferRoutes } from './transfer-routes.js';
import { validateVertexEndpoint, type Connection } from '../../core/product.js';
import { parseCatalog, validateConnection } from '../../core/transport.js';
import { promptRoutes } from './prompt-routes.js';
import { chatOrganizationRoutes } from '../chat/chat-organization.js';
import { libraryOrganizationRoutes } from './library-organization.js';
import {
  packagePresentationRoutes,
  type PackagePresentationRuntime,
} from './package-presentation-routes.js';
import {
  inspectVertexAccount,
  type VertexCredentialStore,
} from '../providers/vertex-credentials.js';
import type { CodexRuntimeService } from '../providers/codex-runtime.js';
import { libraryDeletionRoutes } from './library-deletion.js';

function normalizeIp(address: string): string {
  return address.startsWith('::ffff:') ? address.slice(7) : address;
}

function requestClientKey(request: FastifyRequest, trustProxy = false): string {
  if (trustProxy) {
    const forwarded = request.headers['x-forwarded-for'];
    const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    const candidate = raw?.split(',')[0]?.trim();
    if (candidate && isIP(candidate) !== 0) return normalizeIp(candidate);
  }
  const address = request.socket.remoteAddress ?? request.ip;
  return address ? normalizeIp(address) : 'unknown';
}

export function productRoutes(
  app: FastifyInstance,
  store: Store,
  options: {
    credentials?: VertexCredentialStore;
    codex?: CodexRuntimeService;
    accessToken?: string;
    mcpToken?: string;
    internalMcpToken?: string;
    publicOrigin?: string;
    trustProxy?: boolean;

    publish: (chatId: string) => void;
    onAuthChanged?: () => void;
    onChatDeleted?: (chatId: string) => void;
    maintenance?: () => MaintenanceStatus;
    presentationRuntime?: PackagePresentationRuntime;
  }
) {
  const product = store.product;
  libraryDeletionRoutes(app, store);
  promptRoutes(app, store);
  chatDeletionRoutes(app, store, options.onChatDeleted);
  chatAssetRoutes(app, store, options.publish);
  chatProfileRoutes(app, store, options.publish);
  workControlsRoutes(app, store, options.publish);
  chatForkRoutes(app, store, options.publish);
  sceneTreeRoutes(app, store, options.publish);
  chatOrganizationRoutes(app, store, options.publish);
  libraryOrganizationRoutes(app, store);
  packagePresentationRoutes(app, store, options.presentationRuntime);
  transferRoutes(app, store, options.publish);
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
        sessions.authorizeMcp(
          request.headers.authorization,
          requestClientKey(request, options.trustProxy)
        );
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
        const clientKey = requestClientKey(request, options.trustProxy);
        sessions.checkLoginAllowed(clientKey);
        const trimmed = token.trim();
        if (!trimmed) throw new AppError(400, 'INVALID_REQUEST');
        const session = sessions.login(trimmed, request.headers.cookie, clientKey);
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
  registerEndpoint(app, libraryEndpoints.readLibrary, libraryOperations.readLibrary, ({ view }) =>
    product.library(view === 'summary')
  );
  registerEndpoint(
    app,
    providerEndpoints.validateVertexCredential,
    providerOperations.validateVertexCredential,
    ({ serviceAccount }) => inspectVertexAccount(serviceAccount)
  );
  registerEndpoint(app, libraryEndpoints.readContent, libraryOperations.readContent, ({ id }) =>
    product.available('content', id)
  );
  registerEndpoint(
    app,
    libraryEndpoints.previewContent,
    libraryOperations.previewContent,
    ({ id, ...query }) => {
      product.assertAvailable('content', id);
      return nativeRisuPreview(store, id, query);
    }
  );
  registerEndpoint(
    app,
    libraryEndpoints.previewContentDraft,
    libraryOperations.previewContentDraft,
    ({ id, ...body }, _request, reply) => {
      product.assertAvailable('content', id);
      const disconnected = new AbortController();
      reply.raw.on('close', () => {
        if (!reply.raw.writableEnded) disconnected.abort();
      });
      return nativeRisuDraftPreview(store, id, body, disconnected.signal);
    }
  );
  registerEndpoint(app, promptEndpoints.readPreset, promptOperations.readPreset, ({ id }) =>
    product.available('prompt-preset', id)
  );
  registerEndpoint(app, libraryEndpoints.createContent, libraryOperations.createContent, (body) =>
    product.content(body)
  );
  registerEndpoint(
    app,
    libraryEndpoints.updateContent,
    libraryOperations.updateContent,
    ({ id, ...body }) => product.content(body, id)
  );
  registerEndpoint(
    app,
    promptEndpoints.createCombination,
    promptOperations.createCombination,
    (body) => product.promptCombination(body)
  );
  registerEndpoint(app, promptEndpoints.createPreset, promptOperations.createPreset, (body) =>
    product.promptPreset(body)
  );
  registerEndpoint(
    app,
    promptEndpoints.updatePreset,
    promptOperations.updatePreset,
    ({ id, ...body }) => product.promptPreset(body, id)
  );
  registerEndpoint(
    app,
    providerEndpoints.readConnection,
    providerOperations.readConnection,
    ({ id }) => product.available('connection', id)
  );
  registerEndpoint(app, providerEndpoints.readModel, providerOperations.readModel, ({ id }) =>
    product.available('model', id)
  );
  registerEndpoint(
    app,
    providerEndpoints.createConnection,
    providerOperations.createConnection,
    (body) => product.connection(body)
  );
  registerEndpoint(
    app,
    providerEndpoints.updateConnection,
    providerOperations.updateConnection,
    ({ id, ...body }) => product.connection(body, id)
  );
  registerEndpoint(
    app,
    providerEndpoints.moveModel,
    providerOperations.moveModel,
    ({ id, ...body }) => product.moveModel(id, body)
  );
  registerEndpoint(
    app,
    providerEndpoints.moveConnection,
    providerOperations.moveConnection,
    ({ id, ...body }) => product.moveConnection(id, body)
  );
  registerEndpoint(app, providerEndpoints.createModel, providerOperations.createModel, (body) =>
    product.model(body)
  );
  registerEndpoint(
    app,
    providerEndpoints.updateModel,
    providerOperations.updateModel,
    ({ id, ...body }) => product.model(body, id)
  );
  registerEndpoint(
    app,
    libraryEndpoints.readRevision,
    libraryOperations.readRevision,
    ({ kind, id, revision }) => {
      if (kind !== 'content' && kind !== 'prompt-preset')
        throw new HttpError(404, 'Revision kind not found');
      product.assertAvailable(kind, id);
      return product.stored(kind, id, revision);
    }
  );
  registerEndpoint(
    app,
    providerEndpoints.readConnectionCatalog,
    providerOperations.readConnectionCatalog,
    ({ id }) => ({ catalog: product.available('connection', id).catalog })
  );
  registerEndpoint(
    app,
    providerEndpoints.refreshConnectionCatalog,
    providerOperations.refreshConnectionCatalog,
    async ({ id }) => {
      const previous = product.available('connection', id);
      let error: string | null = null;
      let catalog = previous.catalog;
      try {
        if (previous.protocol === 'codex-app-server-v1') {
          product.authorize(previous);
          if (!options.codex) throw new Error('Codex unavailable');
          catalog = await options.codex.catalog();
          product.authorize(previous);
        } else if (previous.protocol === 'vertex-gemini-v1') {
          validateVertexEndpoint(previous.endpoint);
          product.authorize(previous);
          if (!options.credentials) throw new Error('Vertex credential service unavailable');
          const signal = AbortSignal.timeout(5000);
          const token = await options.credentials.accessToken(previous, signal);
          const collected: Connection['catalog'] = [];
          const ids = new Set<string>();
          let pageToken: string | undefined;
          for (let page = 0; page < 5; page++) {
            product.authorize(previous);
            const url = new URL(
              'https://aiplatform.googleapis.com/v1beta1/publishers/google/models'
            );
            url.searchParams.set('pageSize', '300');
            if (pageToken) url.searchParams.set('pageToken', pageToken);
            const response = await providerFetch(url, {
              method: 'GET',
              signal,
              redirect: 'error',
              headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
            });
            if (!response.ok) throw new Error('Catalog unavailable');
            const raw = await response.text();
            if (raw.length > 1_000_000) throw new Error('Catalog too large');
            const payload = record(JSON.parse(raw));
            if (
              !Array.isArray(payload.publisherModels) ||
              collected.length + payload.publisherModels.length > 5000
            )
              throw new Error('Invalid model catalog');
            for (const item of payload.publisherModels) {
              const entry = vertexPublisherModelEntry(record(item));
              if (!entry) continue;
              if (ids.has(entry.id)) continue;
              ids.add(entry.id);
              collected.push(entry);
            }
            if (payload.nextPageToken === undefined || payload.nextPageToken === '') break;
            if (page === 4) throw new Error('Incomplete model catalog');
            pageToken = text(payload.nextPageToken, 'model cursor', 2000);
          }
          product.authorize(previous);
          catalog = collected;
        } else {
          product.authorize(previous);
          const c = validateConnection({
            id: previous.id,
            protocol: previous.protocol,
            endpoint: previous.endpoint,
            ...(previous.credentialRef ? { credentialRef: previous.credentialRef } : {}),
          });
          const credential = c.credentialRef ? store.credentials.get(c.credentialRef) : undefined;
          if (
            (c.credentialRef ||
              ['openai-responses-v1', 'anthropic-messages-v1', 'google-gemini-v1'].includes(
                c.protocol
              )) &&
            (!credential || /[\r\n]/.test(credential))
          )
            throw new Error('Credential unavailable');
          const headers: Record<string, string> = { Accept: 'application/json' };
          if (c.protocol === 'anthropic-messages-v1') {
            headers['anthropic-version'] = '2023-06-01';
            headers['x-api-key'] = credential!;
          } else if (c.protocol === 'google-gemini-v1') {
            headers['x-goog-api-key'] = credential!;
          } else if (credential) headers.Authorization = 'Bearer ' + credential;
          const url =
            c.protocol === 'fixture-sse-v1'
              ? new URL('models', c.endpoint)
              : new URL(c.endpoint.replace(/\/$/u, '') + '/models');
          if (c.protocol === 'anthropic-messages-v1') url.searchParams.set('limit', '1000');
          if (c.protocol === 'google-gemini-v1') url.searchParams.set('pageSize', '1000');
          const signal = AbortSignal.timeout(5000);
          const collected: Connection['catalog'] = [];
          const ids = new Set<string>();
          let totalSize = 0;
          let totalModels = 0;
          for (let page = 0; page < 5; page++) {
            product.authorize(previous);
            const response = await providerFetch(url, {
              method: 'GET',
              signal,
              redirect: 'error',
              headers,
            });
            if (!response.ok || !response.body) throw new Error('Catalog unavailable');
            const bytes = await readProviderBody(response, signal, 1_000_000 - totalSize);
            totalSize += bytes.length;
            const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
            if (c.protocol === 'fixture-sse-v1') {
              collected.push(
                ...parseCatalog(body).map((m) => ({
                  id: m.id,
                  name: m.label,
                  capabilities: m.capabilities,
                  priceRevision: m.pricing.revision,
                }))
              );
              break;
            }
            const payload = record(body);
            if (c.protocol === 'google-gemini-v1') {
              if (!Array.isArray(payload.models)) throw new Error('Invalid model catalog');
              totalModels += payload.models.length;
              if (totalModels > 5000) throw new Error('Catalog too large');
              for (const item of payload.models) {
                const entry = googleGeminiModelEntry(record(item));
                if (!entry || ids.has(entry.id)) continue;
                ids.add(entry.id);
                collected.push(entry);
              }
              if (payload.nextPageToken === undefined || payload.nextPageToken === '') break;
              if (page === 4) throw new Error('Incomplete model catalog');
              url.searchParams.set('pageToken', text(payload.nextPageToken, 'model cursor', 2000));
              continue;
            }
            if (!Array.isArray(payload.data) || collected.length + payload.data.length > 5000)
              throw new Error('Invalid model catalog');
            for (const item of payload.data) {
              const model = record(item);
              const id = text(model.id, 'model ID', 300);
              const name = text(model.display_name ?? model.name ?? id, 'model name', 400);
              if (ids.has(id)) throw new Error('Duplicate model ID');
              ids.add(id);
              collected.push({
                id,
                name,
                priceRevision: null,
                ...catalogEntryMetadata(c.protocol, model),
              });
            }
            if (
              c.protocol !== 'anthropic-messages-v1' ||
              payload.has_more === false ||
              payload.has_more === undefined
            )
              break;
            if (payload.has_more !== true || payload.data.length === 0 || page === 4)
              throw new Error('Incomplete model catalog');
            const cursor = text(payload.last_id, 'model cursor', 300);
            if (cursor !== payload.data.at(-1).id) throw new Error('Invalid model cursor');
            url.searchParams.set('after_id', cursor);
          }
          catalog = collected;
        }
      } catch {
        error = 'CATALOG_UNAVAILABLE';
      }
      if (previous.protocol === 'google-gemini-v1') product.authorize(previous);
      return product.save(
        'connection',
        {
          ...previous,
          catalog,
          catalogError: error,
          catalogUpdatedAt: error ? (previous.catalogUpdatedAt ?? null) : new Date().toISOString(),
        },
        previous.id,
        previous.revision
      );
    }
  );
  return {
    authenticated,
    sessionHash: (cookie?: string) => sessions.sessionHash(cookie),
    pruneExpired: () => sessions.pruneExpired(),
  };
}
