import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod/v4';
import { bgmEndpoints } from '#contracts';
import { bgmOperations } from '#contracts/operations';
import { AppError } from '../app-errors.js';
import { registerEndpoint, registerRawRoute } from '../endpoint.js';
import type { CredentialStore } from '../providers/credentials.js';
import type { Store } from '../store.js';
import { isSafeJamendoStreamUrl, resolveJamendoStreamUrl, type BgmFetch } from './bgm-providers.js';
import type { ChatBgmService } from './bgm-service.js';
import {
  BGM_CREDENTIAL_IDS,
  bgmSettingsView,
  blockBgmTrack,
  readChatBgmState,
  saveBgmCredential,
  saveBgmSettings,
  unblockBgmTrack,
} from './bgm-settings.js';

export function bgmRoutes(
  app: FastifyInstance,
  store: Store,
  options: {
    credentials: CredentialStore;
    service: ChatBgmService;
    fetchImpl?: BgmFetch;
  }
): void {
  const { credentials, service, fetchImpl = fetch } = options;

  registerEndpoint(app, bgmEndpoints.readSettings, bgmOperations.readSettings, () =>
    bgmSettingsView(store, credentials)
  );

  registerEndpoint(app, bgmEndpoints.updateSettings, bgmOperations.updateSettings, (input) =>
    saveBgmSettings(store, credentials, input)
  );

  registerEndpoint(app, bgmEndpoints.saveCredential, bgmOperations.saveCredential, (input) =>
    saveBgmCredential(store, credentials, input)
  );

  registerEndpoint(app, bgmEndpoints.blockTrack, bgmOperations.blockTrack, (input) =>
    blockBgmTrack(store, credentials, input)
  );

  registerEndpoint(app, bgmEndpoints.unblockTrack, bgmOperations.unblockTrack, (input) =>
    unblockBgmTrack(store, credentials, input.provider, input.trackId)
  );

  registerEndpoint(app, bgmEndpoints.readChatState, bgmOperations.readChatState, ({ chatId }) => {
    store.chat(chatId);
    return readChatBgmState(store.db, chatId);
  });

  registerEndpoint(
    app,
    bgmEndpoints.updateChatState,
    bgmOperations.updateChatState,
    ({ chatId, ...patch }) => service.updateChatState(chatId, patch)
  );

  registerEndpoint(
    app,
    bgmEndpoints.selectChatBgm,
    bgmOperations.selectChatBgm,
    ({ chatId, ...input }) => service.selectForChat(chatId, input)
  );

  registerEndpoint(
    app,
    bgmEndpoints.advanceChatBgm,
    bgmOperations.advanceChatBgm,
    ({ chatId, ...input }) => service.advanceCandidate(chatId, input)
  );

  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/bgm/stream/jamendo/:trackId',
      cache: 'no-store-refusals',
      input: z.strictObject({
        trackId: z.string().regex(/^\d{1,16}$/u),
      }),
    },
    async ({ trackId }, request, reply) => {
      const clientId = credentials.get(BGM_CREDENTIAL_IDS.jamendo);
      if (!clientId) throw new AppError(404, 'BGM_JAMENDO_KEY_MISSING');

      const streamUrl = await resolveJamendoStreamUrl(clientId, trackId, { fetchImpl });
      if (!streamUrl || !isSafeJamendoStreamUrl(streamUrl)) {
        throw new AppError(404, 'BGM_TRACK_NOT_FOUND');
      }

      const upstreamHeaders: Record<string, string> = {};
      if (typeof request.headers.range === 'string' && request.headers.range.trim()) {
        upstreamHeaders.Range = request.headers.range.trim();
      }

      const upstream = await fetchImpl(streamUrl, {
        method: 'GET',
        headers: upstreamHeaders,
      });
      if (!upstream.ok && upstream.status !== 206) {
        throw new AppError(502, 'BGM_STREAM_UNAVAILABLE');
      }

      reply.status(upstream.status);
      const contentType = upstream.headers.get('content-type') || 'audio/mpeg';
      reply.header('Content-Type', contentType);
      reply.header('Cache-Control', 'private, max-age=3600');
      const contentLength = upstream.headers.get('content-length');
      if (contentLength) reply.header('Content-Length', contentLength);
      const contentRange = upstream.headers.get('content-range');
      if (contentRange) reply.header('Content-Range', contentRange);
      const acceptRanges = upstream.headers.get('accept-ranges') || 'bytes';
      reply.header('Accept-Ranges', acceptRanges);

      if (!upstream.body) {
        return reply.send(Buffer.alloc(0));
      }
      return reply.send(Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]));
    }
  );
}
