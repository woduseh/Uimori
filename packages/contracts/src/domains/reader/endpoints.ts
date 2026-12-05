import { defineEndpoint } from '../../endpoint.js';
import { PROMPT_HTTP_BODY_MAX_BYTES } from '../limits.js';
import type { readerOperations as operations } from './operations.js';

export const readerEndpoints = {
  readSceneDetail: defineEndpoint<typeof operations.readSceneDetail>()({
    operation: 'reader.readSceneDetail',
    method: 'GET',
    path: '/attempts/:attemptId/scene-detail',
  }),
  readLastSceneLore: defineEndpoint<typeof operations.readLastSceneLore>()({
    operation: 'reader.readLastSceneLore',
    method: 'GET',
    path: '/chats/:chatId/last-scene-lore',
  }),
  listChatAttempts: defineEndpoint<typeof operations.listChatAttempts>()({
    operation: 'reader.listChatAttempts',
    method: 'GET',
    path: '/chats/:chatId/attempts',
  }),
  readAttempt: defineEndpoint<typeof operations.readAttempt>()({
    operation: 'reader.readAttempt',
    method: 'GET',
    path: '/attempts/:attemptId',
  }),
  listChatJobs: defineEndpoint<typeof operations.listChatJobs>()({
    operation: 'reader.listChatJobs',
    method: 'GET',
    path: '/chats/:chatId/jobs',
  }),
  readJob: defineEndpoint<typeof operations.readJob>()({
    operation: 'reader.readJob',
    method: 'GET',
    path: '/jobs/:jobId',
  }),
  readSceneDeletionImpact: defineEndpoint<typeof operations.readSceneDeletionImpact>()({
    operation: 'reader.readSceneDeletionImpact',
    method: 'GET',
    path: '/chats/:chatId/sources/:sourceId/deletion-impact',
  }),
  deleteScenes: defineEndpoint<typeof operations.deleteScenes>()({
    operation: 'reader.deleteScenes',
    method: 'DELETE',
    path: '/chats/:chatId/sources/:sourceId',
  }),
  reviseSelection: defineEndpoint<typeof operations.reviseSelection>()({
    operation: 'reader.reviseSelection',
    method: 'POST',
    path: '/sources/:sourceId/selection-revision',
    bodyLimit: 32 * 1024 * 1024,
    cache: 'no-store',
  }),
  translateInput: defineEndpoint<typeof operations.translateInput>()({
    operation: 'reader.translateInput',
    method: 'POST',
    path: '/chats/:chatId/input-translation',
    bodyLimit: 16 * 1024 * 1024,
    cache: 'no-store',
  }),
  preflightChatContent: defineEndpoint<typeof operations.preflightChatContent>()({
    operation: 'reader.preflightChatContent',
    method: 'POST',
    path: '/chats/:chatId/codex-content-preflight',
    bodyLimit: 32 * 1024 * 1024,
    cache: 'no-store',
  }),
  preflightSourceContent: defineEndpoint<typeof operations.preflightSourceContent>()({
    operation: 'reader.preflightSourceContent',
    method: 'POST',
    path: '/sources/:sourceId/codex-content-preflight',
    cache: 'no-store',
  }),
  previewPrompt: defineEndpoint<typeof operations.previewPrompt>()({
    operation: 'reader.previewPrompt',
    method: 'POST',
    path: '/chats/:chatId/prompt-preview',
    bodyLimit: PROMPT_HTTP_BODY_MAX_BYTES,
  }),
  previewRequest: defineEndpoint<typeof operations.previewRequest>()({
    operation: 'reader.previewRequest',
    method: 'POST',
    path: '/chats/:chatId/request-preview',
    bodyLimit: PROMPT_HTTP_BODY_MAX_BYTES,
  }),
  readResponseStream: defineEndpoint<typeof operations.readResponseStream>()({
    operation: 'reader.readResponseStream',
    method: 'GET',
    path: '/response-streams/:taskKind/:taskId',
  }),
  requestImages: defineEndpoint<typeof operations.requestImages>()({
    operation: 'reader.requestImages',
    method: 'POST',
    path: '/sources/:sourceId/images',
  }),
  saveSourceMemo: defineEndpoint<typeof operations.saveSourceMemo>()({
    operation: 'reader.saveSourceMemo',
    method: 'PATCH',
    path: '/sources/:sourceId/memo',
  }),
  updateSceneTitle: defineEndpoint<typeof operations.updateSceneTitle>()({
    operation: 'reader.updateSceneTitle',
    method: 'PATCH',
    path: '/sources/:sourceId/title',
  }),
  suggestSceneTitle: defineEndpoint<typeof operations.suggestSceneTitle>()({
    operation: 'reader.suggestSceneTitle',
    method: 'POST',
    path: '/sources/:sourceId/title-suggestion',
    cache: 'no-store',
  }),
  createChatRun: defineEndpoint<typeof operations.createChatRun>()({
    operation: 'reader.createChatRun',
    method: 'POST',
    path: '/chats/:chatId/runs',
    bodyLimit: 16 * 1024 * 1024,
    preferMinimal: true,
  }),
  retryRun: defineEndpoint<typeof operations.retryRun>()({
    operation: 'reader.retryRun',
    method: 'POST',
    path: '/runs/:runId/retry',
    bodyLimit: 16 * 1024 * 1024,
    preferMinimal: true,
  }),
  rejudgeRun: defineEndpoint<typeof operations.rejudgeRun>()({
    operation: 'reader.rejudgeRun',
    method: 'POST',
    path: '/runs/:runId/rejudge',
    preferMinimal: true,
  }),
  acceptPartialRun: defineEndpoint<typeof operations.acceptPartialRun>()({
    operation: 'reader.acceptPartialRun',
    method: 'POST',
    path: '/runs/:runId/accept-partial',
    preferMinimal: true,
  }),
  cancelRun: defineEndpoint<typeof operations.cancelRun>()({
    operation: 'reader.cancelRun',
    method: 'POST',
    path: '/runs/:runId/cancel',
    admission: 'always',
    preferMinimal: true,
  }),
  dismissReaderRun: defineEndpoint<typeof operations.dismissReaderRun>()({
    operation: 'reader.dismissReaderRun',
    method: 'POST',
    path: '/runs/:runId/dismiss-reader',
  }),
  requestSourceTranslation: defineEndpoint<typeof operations.requestSourceTranslation>()({
    operation: 'reader.requestSourceTranslation',
    method: 'POST',
    path: '/sources/:sourceId/translation',
  }),
  retranslateSource: defineEndpoint<typeof operations.retranslateSource>()({
    operation: 'reader.retranslateSource',
    method: 'POST',
    path: '/sources/:sourceId/retranslate',
  }),
  retryJob: defineEndpoint<typeof operations.retryJob>()({
    operation: 'reader.retryJob',
    method: 'POST',
    path: '/jobs/:jobId/retry',
  }),
  cancelJob: defineEndpoint<typeof operations.cancelJob>()({
    operation: 'reader.cancelJob',
    method: 'POST',
    path: '/jobs/:jobId/cancel',
    admission: 'always',
  }),
  rejudgeJob: defineEndpoint<typeof operations.rejudgeJob>()({
    operation: 'reader.rejudgeJob',
    method: 'POST',
    path: '/jobs/:jobId/rejudge',
  }),
  continueJob: defineEndpoint<typeof operations.continueJob>()({
    operation: 'reader.continueJob',
    method: 'POST',
    path: '/jobs/:jobId/continue',
  }),
  readChatStory: defineEndpoint<typeof operations.readChatStory>()({
    operation: 'reader.readChatStory',
    method: 'GET',
    path: '/chats/:chatId/story',
  }),
  generateTranslationGuide: defineEndpoint<typeof operations.generateTranslationGuide>()({
    operation: 'reader.generateTranslationGuide',
    method: 'POST',
    path: '/translation-guide/generate',
    bodyLimit: 4 * 1024 * 1024,
  }),
  applyRisuAction: defineEndpoint<typeof operations.applyRisuAction>()({
    operation: 'reader.applyRisuAction',
    method: 'POST',
    path: '/chats/:chatId/sources/:sourceId/risu-action',
  }),
  applyPackageStart: defineEndpoint<typeof operations.applyPackageStart>()({
    operation: 'reader.applyPackageStart',
    method: 'POST',
    path: '/chats/:chatId/package-start',
  }),
  readReader: defineEndpoint<typeof operations.readReader>()({
    operation: 'reader.readReader',
    method: 'GET',
    path: '/chats/:chatId/reader',
    cache: 'revalidate',
  }),
  listReaderRuns: defineEndpoint<typeof operations.listReaderRuns>()({
    operation: 'reader.listReaderRuns',
    method: 'GET',
    path: '/chats/:chatId/reader-runs',
  }),
  listChatActivities: defineEndpoint<typeof operations.listChatActivities>()({
    operation: 'reader.listChatActivities',
    method: 'GET',
    path: '/chats/:chatId/activities',
  }),
  previewStoryUi: defineEndpoint<typeof operations.previewStoryUi>()({
    operation: 'reader.previewStoryUi',
    method: 'POST',
    path: '/story-ui/preview',
    bodyLimit: 2 * 1024 * 1024,
  }),
  readRun: defineEndpoint<typeof operations.readRun>()({
    operation: 'reader.readRun',
    method: 'GET',
    path: '/runs/:runId',
  }),
  updateSceneContext: defineEndpoint<typeof operations.updateSceneContext>()({
    operation: 'reader.updateSceneContext',
    method: 'PATCH',
    path: '/sources/:sourceId/scene-context',
  }),
  readSourceVersions: defineEndpoint<typeof operations.readSourceVersions>()({
    operation: 'reader.readSourceVersions',
    method: 'GET',
    path: '/sources/:sourceId/versions',
  }),
  readTranslationVersions: defineEndpoint<typeof operations.readTranslationVersions>()({
    operation: 'reader.readTranslationVersions',
    method: 'GET',
    path: '/sources/:sourceId/translation/versions',
  }),
  editSourceText: defineEndpoint<typeof operations.editSourceText>()({
    operation: 'reader.editSourceText',
    method: 'PUT',
    path: '/sources/:sourceId/text',
    bodyLimit: 8 * 1024 * 1024,
  }),
  editSourceTranslation: defineEndpoint<typeof operations.editSourceTranslation>()({
    operation: 'reader.editSourceTranslation',
    method: 'PUT',
    path: '/sources/:sourceId/translation',
    bodyLimit: 8 * 1024 * 1024,
  }),
};
