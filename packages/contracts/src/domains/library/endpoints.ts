import { defineEndpoint } from '../../endpoint.js';
import { PACKAGE_IMAGE_UPLOAD_MAX_BYTES } from '../../image-limits.js';
import { CONTENT_HTTP_BODY_MAX_BYTES } from '../limits.js';
import type { libraryOperations as operations } from './operations.js';

export const libraryEndpoints = {
  readOrganization: defineEndpoint<typeof operations.readOrganization>()({
    operation: 'library.readOrganization',
    method: 'GET',
    path: '/library/organization',
  }),
  createFolder: defineEndpoint<typeof operations.createFolder>()({
    operation: 'library.createFolder',
    method: 'POST',
    path: '/library/folders',
    invalidates: ['library'],
  }),
  updateFolder: defineEndpoint<typeof operations.updateFolder>()({
    operation: 'library.updateFolder',
    method: 'PATCH',
    path: '/library/folders/:id',
    invalidates: ['library'],
  }),
  deleteFolder: defineEndpoint<typeof operations.deleteFolder>()({
    operation: 'library.deleteFolder',
    method: 'DELETE',
    path: '/library/folders/:id',
    invalidates: ['library'],
  }),
  moveItems: defineEndpoint<typeof operations.moveItems>()({
    operation: 'library.moveItems',
    method: 'POST',
    path: '/library/organization/move',
    invalidates: ['library'],
  }),
  uploadPackageImage: defineEndpoint<typeof operations.uploadPackageImage>()({
    operation: 'library.uploadPackageImage',
    method: 'POST',
    path: '/package-image-blobs',
    bodyLimit: PACKAGE_IMAGE_UPLOAD_MAX_BYTES,
  }),
  uploadPackageMedia: defineEndpoint<typeof operations.uploadPackageMedia>()({
    operation: 'library.uploadPackageMedia',
    method: 'POST',
    path: '/package-media-blobs',
    bodyLimit: 72 * 1024 * 1024,
  }),
  readLibrary: defineEndpoint<typeof operations.readLibrary>()({
    operation: 'library.readLibrary',
    method: 'GET',
    path: '/library',
    cache: 'revalidate',
  }),
  readContent: defineEndpoint<typeof operations.readContent>()({
    operation: 'library.readContent',
    method: 'GET',
    path: '/content/:id',
    cache: 'revalidate',
  }),
  createContent: defineEndpoint<typeof operations.createContent>()({
    operation: 'library.createContent',
    method: 'POST',
    path: '/content',
    bodyLimit: CONTENT_HTTP_BODY_MAX_BYTES,
    invalidates: ['library'],
  }),
  updateContent: defineEndpoint<typeof operations.updateContent>()({
    operation: 'library.updateContent',
    method: 'PUT',
    path: '/content/:id',
    bodyLimit: CONTENT_HTTP_BODY_MAX_BYTES,
    invalidates: ['library'],
  }),
  readRevision: defineEndpoint<typeof operations.readRevision>()({
    operation: 'library.readRevision',
    method: 'GET',
    path: '/revisions/:kind/:id/:revision',
  }),
  previewRisuContent: defineEndpoint<typeof operations.previewRisuContent>()({
    operation: 'library.previewRisuContent',
    method: 'GET',
    path: '/content/:id/risu-preview',
    cache: 'no-store',
  }),
  previewRisuContentDraft: defineEndpoint<typeof operations.previewRisuContentDraft>()({
    operation: 'library.previewRisuContentDraft',
    method: 'POST',
    path: '/content/:id/risu-preview',
    bodyLimit: CONTENT_HTTP_BODY_MAX_BYTES,
    cache: 'no-store',
  }),
  resolvePackages: defineEndpoint<typeof operations.resolvePackages>()({
    operation: 'library.resolvePackages',
    method: 'POST',
    path: '/packages/resolve',
  }),
  readPackagePresentation: defineEndpoint<typeof operations.readPackagePresentation>()({
    operation: 'library.readPackagePresentation',
    method: 'GET',
    path: '/chats/:id/sources/:sourceId/presentation',
  }),
  readPackagePresentations: defineEndpoint<typeof operations.readPackagePresentations>()({
    operation: 'library.readPackagePresentations',
    method: 'POST',
    path: '/chats/:id/presentations/batch',
  }),
  listStarterWorks: defineEndpoint<typeof operations.listStarterWorks>()({
    operation: 'library.listStarterWorks',
    method: 'GET',
    path: '/starter-works',
  }),
  installStarterWork: defineEndpoint<typeof operations.installStarterWork>()({
    operation: 'library.installStarterWork',
    method: 'POST',
    path: '/starter-works/:id/install',
    invalidates: ['library'],
  }),
};
