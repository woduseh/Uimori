import { defineEndpoint } from '../../endpoint.js';
import type { transferOperations as operations } from './operations.js';
import { CHAT_TRANSCRIPT_IMPORT_MAX_BYTES } from './transfer-limits.js';

export const transferEndpoints = {
  prepareArchive: defineEndpoint<typeof operations.prepareArchive>()({
    operation: 'transfer.prepareArchive',
    method: 'POST',
    path: '/native-transfers/prepare-archive',
  }),
  applyArchive: defineEndpoint<typeof operations.applyArchive>()({
    operation: 'transfer.applyArchive',
    method: 'POST',
    path: '/native-transfers/apply-archive',
    invalidates: ['library'],
  }),
  prepareChatArchive: defineEndpoint<typeof operations.prepareChatArchive>()({
    operation: 'transfer.prepareChatArchive',
    method: 'POST',
    path: '/chats/prepare-backup-archive',
  }),
  importChatArchive: defineEndpoint<typeof operations.importChatArchive>()({
    operation: 'transfer.importChatArchive',
    method: 'POST',
    path: '/chats/import-backup-archive',
    invalidates: ['library'],
  }),
  importTranscript: defineEndpoint<typeof operations.importTranscript>()({
    operation: 'transfer.importTranscript',
    method: 'POST',
    path: '/chats/import-transcript',
    bodyLimit: CHAT_TRANSCRIPT_IMPORT_MAX_BYTES,
  }),
  readManuscript: defineEndpoint<typeof operations.readManuscript>()({
    operation: 'transfer.readManuscript',
    method: 'GET',
    path: '/chats/:id/manuscript',
  }),
};
