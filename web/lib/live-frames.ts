import type { LiveFrame } from './live-stream.js';

const activityKind = /^(?:run|job|illustration)\.[a-z]+$/u;

export const acpSessionsFrame = (frame: LiveFrame) =>
  frame.event === 'invalidate' && frame.name === 'acp-sessions';

export const acpStatusFrame = (frame: LiveFrame) =>
  frame.event === 'invalidate' && frame.name === 'acp-status';

export const cliRuntimeFrame = (frame: LiveFrame) =>
  frame.event === 'invalidate' && frame.name === 'cli-runtime';

export const resourceFrame = (frame: LiveFrame) =>
  frame.event === 'invalidate' && frame.name === 'resources';

export const chatListFrame = (frame: LiveFrame) =>
  frame.event === 'invalidate' && frame.name === 'chats';

export const presentationFrame =
  (catalog: 'themes' | 'illustration-presets' | 'fonts') => (frame: LiveFrame) =>
    frame.event === 'invalidate' && frame.name === catalog;

export const agentPermissionsFrame = (frame: LiveFrame) =>
  frame.event === 'invalidate' && frame.name === 'agent-permissions';

export const settingsFrame = (frame: LiveFrame) =>
  frame.event === 'invalidate' && frame.name === 'settings';

export const usageFrame = (frame: LiveFrame) =>
  frame.event === 'invalidate' && frame.name === 'usage';

export const illustrationSettingsFrame = (frame: LiveFrame) =>
  frame.event === 'invalidate' && frame.name === 'illustration-settings';

export const modelsFrame = (frame: LiveFrame) =>
  frame.event === 'invalidate' && frame.name === 'models';

export const mcpAuditFrame = (frame: LiveFrame) =>
  frame.event === 'invalidate' && frame.name === 'mcp-audit';

export const promptWorkspaceFrame = (frame: LiveFrame) =>
  frame.event === 'chats' && frame.kind === 'prompt-workspace.updated';

export const activityFrame = (frame: LiveFrame) =>
  frame.event === 'chats' ? activityKind.test(frame.kind) : frame.name === 'activity';

export const promptWorkspaceChange: LiveFrame = {
  event: 'chats',
  seq: 0,
  chatId: null,
  kind: 'prompt-workspace.updated',
  entityId: null,
};
