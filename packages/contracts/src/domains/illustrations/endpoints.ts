import { defineEndpoint } from '../../endpoint.js';
import type { illustrationOperations as operations } from './operations.js';

export const illustrationEndpoints = {
  readSettings: defineEndpoint<typeof operations.readSettings>()({
    operation: 'illustrations.readSettings',
    method: 'GET',
    path: '/illustration-settings',
    cache: 'no-store',
  }),
  testNovelAi: defineEndpoint<typeof operations.testNovelAi>()({
    operation: 'illustrations.testNovelAi',
    method: 'POST',
    path: '/illustration-settings/novelai/test',
    cache: 'no-store',
  }),
  testComfyUi: defineEndpoint<typeof operations.testComfyUi>()({
    operation: 'illustrations.testComfyUi',
    method: 'POST',
    path: '/illustration-settings/comfyui/test',
    cache: 'no-store',
  }),
  listChatIllustrations: defineEndpoint<typeof operations.listChatIllustrations>()({
    operation: 'illustrations.listChatIllustrations',
    method: 'GET',
    path: '/chats/:id/illustrations',
  }),
  listGallery: defineEndpoint<typeof operations.listGallery>()({
    operation: 'illustrations.listGallery',
    method: 'GET',
    path: '/illustrations/gallery',
  }),
  readSourceUsage: defineEndpoint<typeof operations.readSourceUsage>()({
    operation: 'illustrations.readSourceUsage',
    method: 'GET',
    path: '/sources/:id/illustration-usage',
  }),
  requestPlacement: defineEndpoint<typeof operations.requestPlacement>()({
    operation: 'illustrations.requestPlacement',
    method: 'POST',
    path: '/sources/:id/illustration-placement',
  }),
  readIllustration: defineEndpoint<typeof operations.readIllustration>()({
    operation: 'illustrations.readIllustration',
    method: 'GET',
    path: '/illustrations/:id',
  }),
  retryIllustration: defineEndpoint<typeof operations.retryIllustration>()({
    operation: 'illustrations.retryIllustration',
    method: 'POST',
    path: '/illustrations/:id/retry',
  }),
  reconcileIllustration: defineEndpoint<typeof operations.reconcileIllustration>()({
    operation: 'illustrations.reconcileIllustration',
    method: 'POST',
    path: '/illustrations/:id/reconcile',
  }),
  cancelIllustration: defineEndpoint<typeof operations.cancelIllustration>()({
    operation: 'illustrations.cancelIllustration',
    method: 'POST',
    path: '/illustrations/:id/cancel',
    admission: 'always',
  }),
  deleteIllustration: defineEndpoint<typeof operations.deleteIllustration>()({
    operation: 'illustrations.deleteIllustration',
    method: 'DELETE',
    path: '/illustrations/:id',
  }),
  promoteReference: defineEndpoint<typeof operations.promoteReference>()({
    operation: 'illustrations.promoteReference',
    method: 'POST',
    path: '/illustrations/:id/promote-reference',
  }),
};
