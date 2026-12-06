import { defineEndpoint } from '../../endpoint.js';
import { PACKAGE_IMAGE_UPLOAD_MAX_BYTES } from '../../image-limits.js';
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
  listPresets: defineEndpoint<typeof operations.listPresets>()({
    operation: 'illustrations.listPresets',
    method: 'GET',
    path: '/illustration-presets',
    cache: 'no-store',
  }),
  selectPreset: defineEndpoint<typeof operations.selectPreset>()({
    operation: 'illustrations.selectPreset',
    method: 'POST',
    path: '/illustration-presets/selection',
  }),
  organizePresets: defineEndpoint<typeof operations.organizePresets>()({
    operation: 'illustrations.organizePresets',
    method: 'POST',
    path: '/illustration-presets/organization',
  }),
  exportPreset: defineEndpoint<typeof operations.exportPreset>()({
    operation: 'illustrations.exportPreset',
    method: 'GET',
    path: '/illustration-presets/:id/export',
  }),
  deletePreset: defineEndpoint<typeof operations.deletePreset>()({
    operation: 'illustrations.deletePreset',
    method: 'DELETE',
    path: '/illustration-presets/:id',
  }),
  extractProfiles: defineEndpoint<typeof operations.extractProfiles>()({
    operation: 'illustrations.extractProfiles',
    method: 'POST',
    path: '/chats/:chatId/illustration-profiles/extract',
  }),
  updateSettings: defineEndpoint<typeof operations.updateSettings>()({
    operation: 'illustrations.updateSettings',
    method: 'PUT',
    path: '/illustration-settings',
    cache: 'no-store',
    bodyLimit: 32 * 1024 * 1024,
  }),
  readReferences: defineEndpoint<typeof operations.readReferences>()({
    operation: 'illustrations.readReferences',
    method: 'GET',
    path: '/chats/:id/illustration-references',
    cache: 'no-store',
  }),
  updateReferences: defineEndpoint<typeof operations.updateReferences>()({
    operation: 'illustrations.updateReferences',
    method: 'PUT',
    path: '/chats/:id/illustration-references',
    bodyLimit: 8 * 1024 * 1024,
  }),
  createSourceIllustrations: defineEndpoint<typeof operations.createSourceIllustrations>()({
    operation: 'illustrations.createSourceIllustrations',
    method: 'POST',
    path: '/sources/:id/illustrations',
  }),
  updateSourcePresentation: defineEndpoint<typeof operations.updateSourcePresentation>()({
    operation: 'illustrations.updateSourcePresentation',
    method: 'PATCH',
    path: '/sources/:id/illustration-presentation',
  }),
  regenerateIllustration: defineEndpoint<typeof operations.regenerateIllustration>()({
    operation: 'illustrations.regenerateIllustration',
    method: 'POST',
    path: '/illustrations/:id/regenerate',
  }),
  inspectMetadata: defineEndpoint<typeof operations.inspectMetadata>()({
    operation: 'illustrations.inspectMetadata',
    method: 'POST',
    path: '/illustration-metadata/inspect',
    cache: 'no-store',
    bodyLimit: PACKAGE_IMAGE_UPLOAD_MAX_BYTES,
  }),
};
