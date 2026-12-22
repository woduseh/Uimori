import type { LiveFrame } from './live-stream.js';

const activityKind = /^(?:run|job|illustration)\.[a-z]+$/u;

export const acpSessionsFrame = (frame: LiveFrame) =>
  frame.event === 'invalidate' && frame.name === 'acp-sessions';

export type ResourceFrameScope =
  | 'all'
  | 'content'
  | 'prompt-preset'
  | 'prompt-combination'
  | 'organization'
  | 'archive';

export type SettingsFrameScope =
  | 'all'
  | 'defaults'
  | 'bot-defaults'
  | 'chat-generation-defaults'
  | 'auto-translation-defaults'
  | 'lore-context-defaults'
  | 'acp'
  | 'agent-cli-updates'
  | 'cli-runtime';

const RESOURCE_SCOPES = new Set<Exclude<ResourceFrameScope, 'all'>>([
  'content',
  'prompt-preset',
  'prompt-combination',
  'organization',
  'archive',
]);

const SETTINGS_SCOPES = new Set<Exclude<SettingsFrameScope, 'all'>>([
  'defaults',
  'bot-defaults',
  'chat-generation-defaults',
  'auto-translation-defaults',
  'lore-context-defaults',
  'acp',
  'agent-cli-updates',
  'cli-runtime',
]);

export const resourceFrameScope = (frame: LiveFrame): ResourceFrameScope | null => {
  if (frame.event !== 'invalidate') return null;
  if (frame.name === 'resources') return 'all';
  if (!frame.name.startsWith('resources:')) return null;
  const scope = frame.name.slice('resources:'.length);
  return RESOURCE_SCOPES.has(scope as Exclude<ResourceFrameScope, 'all'>)
    ? (scope as Exclude<ResourceFrameScope, 'all'>)
    : 'all';
};

export const resourceFrame = (frame: LiveFrame) => resourceFrameScope(frame) !== null;

export const chatListFrame = (frame: LiveFrame) =>
  frame.event === 'invalidate' && frame.name === 'chats';

export const presentationFrame =
  (catalog: 'themes' | 'illustration-presets' | 'fonts') => (frame: LiveFrame) =>
    frame.event === 'invalidate' && frame.name === catalog;

export const agentPermissionsFrame = (frame: LiveFrame) =>
  frame.event === 'invalidate' && frame.name === 'agent-permissions';

export const settingsFrameScope = (frame: LiveFrame): SettingsFrameScope | null => {
  if (frame.event !== 'invalidate') return null;
  if (frame.name === 'settings') return 'all';
  if (!frame.name.startsWith('settings:')) return null;
  const scope = frame.name.slice('settings:'.length);
  return SETTINGS_SCOPES.has(scope as Exclude<SettingsFrameScope, 'all'>)
    ? (scope as Exclude<SettingsFrameScope, 'all'>)
    : 'all';
};

export const settingsFrame = (frame: LiveFrame) => settingsFrameScope(frame) !== null;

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
