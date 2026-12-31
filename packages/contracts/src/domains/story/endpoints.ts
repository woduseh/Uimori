import { defineEndpoint } from '../../endpoint.js';
import type { storyOperations as operations } from './operations.js';

export const storyEndpoints = {
  readUserNotes: defineEndpoint<typeof operations.readUserNotes>()({
    operation: 'story.readUserNotes',
    method: 'GET',
    path: '/chats/:chatId/story',
  }),
  writeNote: defineEndpoint<typeof operations.writeNote>()({
    operation: 'story.writeNote',
    method: 'POST',
    path: '/chats/:chatId/notes',
  }),
  readStoryUiPins: defineEndpoint<typeof operations.readStoryUiPins>()({
    operation: 'story.readStoryUiPins',
    method: 'GET',
    path: '/chats/:chatId/story-ui/pins',
  }),
  runStoryUiAction: defineEndpoint<typeof operations.runStoryUiAction>()({
    operation: 'story.runStoryUiAction',
    method: 'POST',
    path: '/chats/:chatId/story-ui/actions',
    bodyLimit: 32 * 1024,
    preferMinimal: true,
  }),
  readWorkState: defineEndpoint<typeof operations.readWorkState>()({
    operation: 'story.readWorkState',
    method: 'GET',
    path: '/chats/:chatId/work-state',
  }),
  applyWorkStateAction: defineEndpoint<typeof operations.applyWorkStateAction>()({
    operation: 'story.applyWorkStateAction',
    method: 'POST',
    path: '/chats/:chatId/work-state-actions',
    bodyLimit: 2 * 1024 * 1024,
  }),
  runWorkScriptAction: defineEndpoint<typeof operations.runWorkScriptAction>()({
    operation: 'story.runWorkScriptAction',
    method: 'POST',
    path: '/chats/:chatId/work-script-actions',
    bodyLimit: 2 * 1024 * 1024,
  }),
  validateWorkScripts: defineEndpoint<typeof operations.validateWorkScripts>()({
    operation: 'story.validateWorkScripts',
    method: 'POST',
    path: '/work-scripts/validate',
    bodyLimit: 8 * 1024 * 1024,
    cache: 'no-store',
  }),
};
