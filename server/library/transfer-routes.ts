import type { FastifyInstance } from 'fastify';
import { z } from 'zod/v4';
import { transferEndpoints as endpoints } from '#contracts';
import { transferOperations as operations, transferRawInputs } from '#contracts/operations';
import type { ChatBackupImport } from '../../core/chat-backup.js';
import {
  exportChatBackupArchive,
  importChatBackup,
  importChatBackupArchiveRequest,
} from '../chat/chat-backup.js';
import { importChatTranscript } from '../chat/chat-transcript.js';
import { databaseBackupStream } from '../db/database-backup.js';
import { registerEndpoint, registerRawRoute } from '../endpoint.js';
import {
  exportManuscript,
  exportManuscriptFileAsync,
  manuscriptExportMetadata,
} from '../chat/manuscript-export.js';
import {
  applyNativeArchive,
  exportNativeArchive,
  prepareNativeArchiveRequest,
} from './native-transfer-archive.js';
import {
  captureResourceBundle,
  importNormalizedResourceBundle,
  inspectBundle,
} from './resource-bundle.js';
import type { Store } from '../store.js';

export function transferRoutes(
  app: FastifyInstance,
  store: Store,
  publish: (chatId: string) => void
): void {
  const published = <T extends { created: boolean; chat: { id: string } }>(result: T) => {
    if (result.created) publish(result.chat.id);
    return result;
  };
  registerEndpoint(app, endpoints.prepareFile, operations.prepareFile, (input) =>
    inspectBundle(input.file)
  );
  registerEndpoint(app, endpoints.applyFile, operations.applyFile, (input) =>
    importNormalizedResourceBundle(store, input)
  );
  registerEndpoint(app, endpoints.prepareArchive, operations.prepareArchive, (input, _, reply) =>
    prepareNativeArchiveRequest(store, input.uploadId, reply, 'resources')
  );
  registerEndpoint(app, endpoints.applyArchive, operations.applyArchive, (input) =>
    applyNativeArchive(store, input)
  );
  registerEndpoint(
    app,
    endpoints.prepareChatArchive,
    operations.prepareChatArchive,
    (input, _, reply) => prepareNativeArchiveRequest(store, input.uploadId, reply, 'chat')
  );
  registerEndpoint(app, endpoints.importChatArchive, operations.importChatArchive, (input) =>
    published<ChatBackupImport>(importChatBackupArchiveRequest(store, input))
  );
  registerEndpoint(app, endpoints.importChatBackup, operations.importChatBackup, async (input) =>
    published(await importChatBackup(store, input))
  );
  registerEndpoint(app, endpoints.importTranscript, operations.importTranscript, (input) =>
    published(importChatTranscript(store, input, 'library'))
  );
  registerEndpoint(app, endpoints.readManuscript, operations.readManuscript, ({ id }) =>
    manuscriptExportMetadata(store, id)
  );
  registerEndpoint(
    app,
    endpoints.exportManuscript,
    operations.exportManuscript,
    ({ id, ...rest }) => exportManuscript(store, id, rest)
  );

  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/chats/:id/manuscript-export/download',
      cache: 'no-store',
      input: z.strictObject({
        id: z.string().min(1).max(100),
        format: z.enum(['markdown', 'html', 'epub']),
        mode: z.enum(['source', 'translation']),
        missingTranslation: z.enum(['error', 'fallback-source', 'skip']).optional(),
        includeIllustrations: z.boolean().optional(),
        fromScene: z.int().nonnegative().optional(),
        toScene: z.int().nonnegative().optional(),
        expectedHeadRevision: z.string().nullable().optional(),
      }),
    },
    async ({ id, ...rest }, _request, reply) => {
      const exported = await exportManuscriptFileAsync(store, id, rest);
      const asciiFallback = exported.filename.replace(/[^\x20-\x7e]/gu, '_') || 'manuscript';
      return reply
        .type(exported.contentType)
        .header(
          'Content-Disposition',
          `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(exported.filename)}`
        )
        .header('X-Export-Filename', encodeURIComponent(exported.filename))
        .send(exported.body);
    }
  );

  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/native-transfers/export-archive',
      cache: 'no-store',
      input: transferRawInputs.exportArchive,
    },
    (input, _request, reply) =>
      reply
        .type('application/zip')
        .header('Content-Disposition', 'attachment; filename="resources.uimori"')
        .send(exportNativeArchive(store, captureResourceBundle(store, input.items, 'library')))
  );
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/chats/:id/backup-archive',
      cache: 'no-store',
      input: transferRawInputs.chatDownload,
    },
    ({ id }, _request, reply) =>
      reply
        .type('application/zip')
        .header('Content-Disposition', 'attachment; filename="chat-backup.uimori"')
        .send(exportChatBackupArchive(store, id))
  );
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/backup',
      cache: 'no-store',
      input: z.strictObject({}),
    },
    async (_input, _request, reply) =>
      reply
        .header('Content-Disposition', 'attachment; filename="uimori-backup.sqlite"')
        .type('application/vnd.sqlite3')
        .send(await databaseBackupStream(store))
  );
}
